import { statSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerWeaveApi, type WeaveDispatcherLike } from "./api.js";
import type {
  HostContextLike,
  WeaveHostRuntime,
  WeavePluginConfig,
} from "./host-runtime.js";
import type { WeaveEndpoint, WeaveResult } from "./services/weave-service.js";

export const name = "@nz_in_dva/dsh-session-weave";
export const inject = ["connection", "sessionQuery", "workspaceRegistry"];

export type { HostContextLike, WeaveHostRuntime, WeavePluginConfig } from "./host-runtime.js";

interface HostRuntimeModule {
  createWeaveHostRuntime: (
    ctx: HostContextLike,
    config?: WeavePluginConfig,
  ) => WeaveHostRuntime;
}

function getFileFingerprint(filePath: string): string | null {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.ino}:${st.size}`;
  } catch {
    return null;
  }
}

/**
 * 轻量稳定 Cordis 代理壳：
 * - 一次性向 DSH connection.fetch 注册 /api/session-weave/* 路由
 * - 通过动态带版本查询串 import("./host-runtime.js?v=...") 加载单文件 ESM 运行时
 * - 可选热更新：默认关闭；config.hotReload === true 或 DSH_WEAVE_DEV_RELOAD=1 时监听文件并挂出 dev_reload
 */
export function apply(ctx: HostContextLike, config: WeavePluginConfig = {}): void {
  const runtimePath =
    config.runtimeModulePath ?? fileURLToPath(new URL("./host-runtime.js", import.meta.url));
  const hotReloadEnabled =
    config.hotReload === true ||
    (config.hotReload !== false && process.env.DSH_WEAVE_DEV_RELOAD === "1");

  let disposed = false;
  let activeRuntime: WeaveHostRuntime | null = null;
  let lastFingerprint: string | null = null;
  let generation = 0;
  let swapChain: Promise<void> = Promise.resolve();
  let watcher: FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const swapRuntime = (reason: "startup" | "watch" | "manual"): Promise<boolean> => {
    let swapped = false;
    const task = swapChain.then(async () => {
      if (disposed) return;
      const fp = getFileFingerprint(runtimePath);
      if (reason === "watch" && fp && fp === lastFingerprint) {
        return;
      }

      const nextGen = generation + 1;
      const specifier = `${pathToFileURL(runtimePath).href}?v=${nextGen}-${Date.now()}`;
      let mod: HostRuntimeModule;
      try {
        mod = (await import(specifier)) as HostRuntimeModule;
        if (typeof mod.createWeaveHostRuntime !== "function") {
          throw new Error("host-runtime module missing createWeaveHostRuntime export");
        }
      } catch (err) {
        ctx.logger?.warn?.(
          "[session-weave] hot-reload import failed (%s), keeping previous runtime: %s",
          reason,
          String(err),
        );
        return;
      }

      if (disposed) return;

      // 先释放旧运行时的 SQLite 句柄、定时器与事件监听，再创建新运行时
      const prev = activeRuntime;
      activeRuntime = null;
      if (prev) {
        try {
          await prev.dispose();
        } catch (err) {
          ctx.logger?.warn?.("[session-weave] previous runtime dispose error: %s", String(err));
        }
      }

      if (disposed) return;
      activeRuntime = mod.createWeaveHostRuntime(ctx, config);
      generation = nextGen;
      lastFingerprint = fp;
      swapped = true;

      if (reason !== "startup") {
        ctx.logger?.info?.(
          "[session-weave] hot-reloaded host runtime (gen=%d, reason=%s)",
          generation,
          reason,
        );
      }
    });

    swapChain = task.catch((err) => {
      ctx.logger?.warn?.("[session-weave] runtime swap failed: %s", String(err));
    });

    // 从已 catch 的 swapChain 派生返回值，避免 createWeaveHostRuntime 抛错时触发 Node 24 UnhandledPromiseRejection
    return swapChain.then(() => swapped);
  };

  const dispatcher: WeaveDispatcherLike & {
    reload(): Promise<{ ok: boolean; generation: number }>;
  } = {
    async call(endpoint: WeaveEndpoint, payload: unknown): Promise<WeaveResult> {
      await swapChain;
      if (disposed || !activeRuntime) {
        return {
          ok: false,
          error: { code: "RUNTIME_UNAVAILABLE", message: "Session Weave runtime is not active" },
        };
      }
      return activeRuntime.call(endpoint, payload);
    },
    async reload() {
      const ok = await swapRuntime("manual");
      return { ok, generation };
    },
  };

  ctx.provide?.("sessionWeaveService", dispatcher);

  const extraHandlers = hotReloadEnabled
    ? {
        dev_reload: async (): Promise<WeaveResult> => {
          const swapped = await swapRuntime("manual");
          return { ok: true, value: { swapped, generation } };
        },
      }
    : undefined;

  const unregisterApi = registerWeaveApi(ctx.connection, dispatcher, extraHandlers);

  // 启动初始运行时
  void swapRuntime("startup");

  // 监听目录以兼容 macOS kqueue 下原子 renameSync 覆盖文件
  if (hotReloadEnabled) {
    try {
      const targetDir = dirname(runtimePath);
      const targetFile = basename(runtimePath);
      watcher = watch(targetDir, { persistent: false }, (_eventType, filename) => {
        if (disposed) return;
        if (filename && basename(String(filename)) !== targetFile) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          if (!disposed) {
            void swapRuntime("watch");
          }
        }, 120);
        debounceTimer.unref?.();
      });
      watcher.on("error", (err) => {
        ctx.logger?.warn?.("[session-weave] hot-reload watcher error: %s", String(err));
      });
    } catch (err) {
      ctx.logger?.warn?.("[session-weave] hot-reload watcher disabled: %s", String(err));
    }
  }

  const cleanup = () => {
    disposed = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore watcher close error
      }
      watcher = null;
    }
    unregisterApi();
    swapChain = swapChain
      .then(async () => {
        const prev = activeRuntime;
        activeRuntime = null;
        if (prev) {
          await prev.dispose();
        }
      })
      .catch((err) => {
        ctx.logger?.warn?.("[session-weave] runtime cleanup error: %s", String(err));
      });
    return swapChain;
  };

  if (typeof ctx.effect === "function") {
    ctx.effect(() => cleanup);
  }
}

export * from "./version.js";
export * from "./store/index.js";
export * from "./indexer/entity-resolver.js";
export * from "./indexer/rule-extractor.js";
export * from "./indexer/conch-adapter.js";
export * from "./indexer/search.js";
export * from "./indexer/session-sync.js";
export * from "./services/auxiliary-route.js";
export * from "./services/mention.js";
export * from "./services/session-cleanup.js";
export * from "./services/settings-store.js";
export * from "./services/weave-service.js";
