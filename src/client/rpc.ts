import type {
  HoverMetaItemDto,
  StagedSessionRefDto,
  WeaveRpcResult,
} from "../shared/rpc-protocol.js";

/**
 * DSH 真实客户端 RPC 契约（参照 @nz_in_dva/dsh-conch 实测验证）：
 * `ctx.connection.rpc.call("/api", "session-weave/<endpoint>", payload)`
 */
export interface DshRpcClient {
  call?(channel: string, method: string, payload: unknown): Promise<unknown>;
}

export type HoverMetaItem = HoverMetaItemDto;
export type { WeaveRpcResult };

export interface InputActionsLike {
  captureInsertion?(): unknown;
  insertText?(text: string, span?: unknown): boolean | void;
  persistDraft?(): void;
  setDraft?(text: string): void;
}

export type StagedSessionRef = StagedSessionRefDto;

export interface ComposerRefsStore {
  subscribe(fn: () => void): () => void;
  getVersion(): number;
  get(sessionId?: string): StagedSessionRef[];
  hydrate(sessionId: string): void;
  add(sessionId: string, refs: StagedSessionRef[], maxRefs?: number): StagedSessionRef[];
  toggleMode(sessionId: string, refSessionId: string): void;
  remove(sessionId: string, refSessionId: string): void;
  clearLocal(sessionId: string): void;
}

function refStorageKey(sessionId: string): string {
  return `sw:stagedRefs:${sessionId}`;
}

export function createComposerRefsStore(rpc: DshRpcClient | undefined): ComposerRefsStore {
  const bySession = new Map<string, StagedSessionRef[]>();
  const editGen = new Map<string, number>();
  const hydrated = new Set<string>();
  const listeners = new Set<() => void>();
  let version = 0;

  const bumpGen = (sessionId: string): number => {
    const next = (editGen.get(sessionId) ?? 0) + 1;
    editGen.set(sessionId, next);
    return next;
  };

  const emit = () => {
    version++;
    for (const l of listeners) l();
  };

  const persistLocal = (sessionId: string, refs: StagedSessionRef[]) => {
    try {
      if (typeof window !== "undefined" && window.sessionStorage) {
        if (refs.length === 0) window.sessionStorage.removeItem(refStorageKey(sessionId));
        else window.sessionStorage.setItem(refStorageKey(sessionId), JSON.stringify(refs));
      }
    } catch {
      // Ignore storage errors
    }
  };

  const readLocal = (sessionId: string): StagedSessionRef[] => {
    try {
      if (typeof window !== "undefined" && window.sessionStorage) {
        const raw = window.sessionStorage.getItem(refStorageKey(sessionId));
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) return parsed as StagedSessionRef[];
        }
      }
    } catch {
      // Ignore parse errors
    }
    return [];
  };

  const syncHost = (
    sessionId: string,
    refs: StagedSessionRef[],
    prevRefs: StagedSessionRef[],
    expectedGen: number,
  ) => {
    void callWeaveRpc<{ refs?: StagedSessionRef[] }>(rpc, "curate", {
      op: "stage_refs",
      targetSessionId: sessionId,
      refs,
    }).then((res) => {
      if (editGen.get(sessionId) !== expectedGen) return;
      if (res.ok && Array.isArray(res.value?.refs)) {
        // 以宿主校验后的真实列表为准（例如自动过滤了 opt-out 会话）
        const serverRefs = res.value.refs;
        if (serverRefs.length === 0) bySession.delete(sessionId);
        else bySession.set(sessionId, serverRefs);
        persistLocal(sessionId, serverRefs);
        emit();
        return;
      }
      if (!res.ok) {
        // 宿主同步失败时回滚本地乐观状态，避免用户以为已挂引用但实际发送时丢失上下文
        if (prevRefs.length === 0) bySession.delete(sessionId);
        else bySession.set(sessionId, prevRefs);
        persistLocal(sessionId, prevRefs);
        emit();
      }
    });
  };

  return {
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getVersion: () => version,
    get(sessionId) {
      if (!sessionId) return [];
      return bySession.get(sessionId) ?? [];
    },
    hydrate(sessionId) {
      if (!sessionId || hydrated.has(sessionId)) return;
      hydrated.add(sessionId);
      const startGen = editGen.get(sessionId) ?? 0;
      const local = readLocal(sessionId);
      if (local.length > 0 && !(bySession.get(sessionId)?.length)) {
        const g = bumpGen(sessionId);
        bySession.set(sessionId, local);
        syncHost(sessionId, local, [], g);
        emit();
        return;
      }
      void callWeaveRpc<{ refs?: StagedSessionRef[] }>(rpc, "curate", {
        op: "get_staged_refs",
        targetSessionId: sessionId,
      }).then((res) => {
        // 防止慢返回的 hydrate 覆盖用户在加载期间已做的新编辑
        if ((editGen.get(sessionId) ?? 0) !== startGen) return;
        if (res.ok && Array.isArray(res.value?.refs) && res.value.refs.length > 0) {
          bySession.set(sessionId, res.value.refs);
          persistLocal(sessionId, res.value.refs);
          emit();
        }
      });
    },
    add(sessionId, incoming, maxRefs = 3) {
      if (!sessionId) return [];
      const cur = bySession.get(sessionId) ?? [];
      const seen = new Set(cur.map((r) => r.sessionId));
      const merged = [...cur];
      for (const r of incoming) {
        if (!r.sessionId || r.sessionId === sessionId || seen.has(r.sessionId)) continue;
        if (merged.length >= maxRefs) break;
        seen.add(r.sessionId);
        merged.push({
          sessionId: r.sessionId,
          label: r.label || r.sessionId,
          workspaceName: r.workspaceName,
          mode: r.mode === "full" ? "full" : "summary",
        });
      }
      const g = bumpGen(sessionId);
      bySession.set(sessionId, merged);
      persistLocal(sessionId, merged);
      syncHost(sessionId, merged, cur, g);
      emit();
      return merged;
    },
    toggleMode(sessionId, refSessionId) {
      if (!sessionId) return;
      const cur = bySession.get(sessionId) ?? [];
      let changed = false;
      const next = cur.map((r) => {
        if (r.sessionId !== refSessionId) return r;
        changed = true;
        return { ...r, mode: (r.mode === "full" ? "summary" : "full") as "summary" | "full" };
      });
      if (!changed) return;
      const g = bumpGen(sessionId);
      bySession.set(sessionId, next);
      persistLocal(sessionId, next);
      syncHost(sessionId, next, cur, g);
      emit();
    },
    remove(sessionId, refSessionId) {
      if (!sessionId) return;
      const cur = bySession.get(sessionId) ?? [];
      const next = cur.filter((r) => r.sessionId !== refSessionId);
      if (next.length === cur.length) return;
      const g = bumpGen(sessionId);
      if (next.length === 0) bySession.delete(sessionId);
      else bySession.set(sessionId, next);
      persistLocal(sessionId, next);
      syncHost(sessionId, next, cur, g);
      emit();
    },
    clearLocal(sessionId) {
      if (!sessionId || !bySession.has(sessionId)) return;
      bumpGen(sessionId);
      bySession.delete(sessionId);
      persistLocal(sessionId, []);
      emit();
    },
  };
}

export interface ActiveComposerRef {
  sessionId: string;
  workspaceId?: string;
  inputActions?: InputActionsLike;
  getDraft: () => string;
}

export interface ComposerBridge {
  register(sessionId: string, ref: ActiveComposerRef): () => void;
  get(sessionId?: string): ActiveComposerRef | undefined;
  getLatest(): ActiveComposerRef | undefined;
}

export function createComposerBridge(): ComposerBridge {
  const bySession = new Map<string, ActiveComposerRef>();
  let latestId: string | undefined;

  return {
    register(sessionId, ref) {
      bySession.set(sessionId, ref);
      latestId = sessionId;
      return () => {
        if (bySession.get(sessionId) === ref) {
          bySession.delete(sessionId);
          if (latestId === sessionId) {
            const keys = [...bySession.keys()];
            latestId = keys[keys.length - 1];
          }
        }
      };
    },
    get(sessionId) {
      if (sessionId && bySession.has(sessionId)) return bySession.get(sessionId);
      return latestId ? bySession.get(latestId) : undefined;
    },
    getLatest() {
      return latestId ? bySession.get(latestId) : undefined;
    },
  };
}

export async function callWeaveRpc<T>(
  rpc: DshRpcClient | undefined,
  endpoint: string,
  payload: Record<string, unknown> = {},
): Promise<WeaveRpcResult<T>> {
  const method = `session-weave/${endpoint}`;
  if (rpc && typeof rpc.call === "function") {
    try {
      const res = (await rpc.call("/api", method, payload)) as WeaveRpcResult<T>;
      return res ?? { ok: false, error: { code: "empty_response", message: "Empty RPC response" } };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "rpc_error",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  const rpcId = `sw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    const resp = await fetch(`/api/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "client-request",
        rpcId,
        method,
        payload,
      }),
    });
    if (!resp.ok) {
      return { ok: false, error: { code: `http_${resp.status}`, message: resp.statusText } };
    }
    const env = (await resp.json()) as { result?: WeaveRpcResult<T> };
    return env.result ?? { ok: false, error: { code: "empty_response", message: "Empty RPC response" } };
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "network_error",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * 轻量客户端摘要与标签缓存：
 * - 使用微任务合批（每批最多 40 条），侧栏一次渲染几十条会话也只发 1 次 RPC
 * - 支持单条/全量失效，点击「AI 概括」后立即同步刷新悬停卡与侧栏标签
 */
export function createHoverMetaCache(rpc: DshRpcClient | undefined) {
  const cache = new Map<string, HoverMetaItem | null>();
  const fetchedAt = new Map<string, number>();
  const inflight = new Set<string>();
  const pending = new Set<string>();
  const refetchAfter = new Set<string>();
  const itemGen = new Map<string, number>();
  const listeners = new Set<() => void>();
  let flushScheduled = false;
  let version = 0;
  let globalEpoch = 0;

  const MAX_CACHE_ENTRIES = 500;
  const setCacheEntry = (sid: string, value: HoverMetaItem | null, now: number) => {
    cache.delete(sid);
    cache.set(sid, value);
    fetchedAt.set(sid, now);
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (!oldest) break;
      cache.delete(oldest);
      fetchedAt.delete(oldest);
      itemGen.delete(oldest);
    }
  };

  const notify = () => {
    version++;
    for (const l of listeners) l();
  };

  const scheduleFlush = () => {
    if (!flushScheduled) {
      flushScheduled = true;
      void Promise.resolve().then(flush);
    }
  };

  const queueFetch = (sessionId: string) => {
    if (!sessionId) return;
    if (inflight.has(sessionId)) {
      refetchAfter.add(sessionId);
      return;
    }
    if (pending.has(sessionId)) return;
    pending.add(sessionId);
    scheduleFlush();
  };

  const flush = () => {
    flushScheduled = false;
    if (pending.size === 0) return;
    const allIds = [...pending];
    pending.clear();

    for (let i = 0; i < allIds.length; i += 40) {
      const batch = allIds.slice(i, i + 40);
      const batchEpoch = globalEpoch;
      const batchGens = new Map<string, number>();
      for (const sid of batch) {
        inflight.add(sid);
        batchGens.set(sid, itemGen.get(sid) ?? 0);
      }
      void callWeaveRpc<{ items: Record<string, HoverMetaItem> }>(rpc, "hover_meta", {
        sessionIds: batch,
      })
        .then((res) => {
          const items = res.ok ? res.value?.items ?? {} : {};
          const now = Date.now();
          let changed = false;
          for (const sid of batch) {
            // 若在请求在途期间发生过全量/单条失效，则丢弃过期响应，交由 refetchAfter 拉取最新值
            if (globalEpoch !== batchEpoch) continue;
            if ((itemGen.get(sid) ?? 0) !== batchGens.get(sid)) continue;
            setCacheEntry(sid, items[sid] ?? null, now);
            changed = true;
          }
          if (changed) notify();
        })
        .catch(() => {
          const now = Date.now();
          for (const sid of batch) {
            if (globalEpoch !== batchEpoch) continue;
            if ((itemGen.get(sid) ?? 0) !== batchGens.get(sid)) continue;
            if (!cache.has(sid)) setCacheEntry(sid, null, now);
            else fetchedAt.set(sid, now);
          }
        })
        .finally(() => {
          const toRefetch: string[] = [];
          for (const sid of batch) {
            inflight.delete(sid);
            if (refetchAfter.delete(sid)) {
              toRefetch.push(sid);
            }
          }
          if (toRefetch.length > 0) {
            for (const sid of toRefetch) pending.add(sid);
            scheduleFlush();
          }
        });
    }
  };

  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getVersion: () => version,
    get(sessionId: string): HoverMetaItem | null | undefined {
      return cache.get(sessionId);
    },
    ensure(sessionId: string): void {
      if (!sessionId || cache.has(sessionId) || inflight.has(sessionId) || pending.has(sessionId)) {
        return;
      }
      pending.add(sessionId);
      scheduleFlush();
    },
    /** 悬停懒复查：若缓存为空或仍为规则摘要且距上次拉取已过 maxAgeMs，静默复查是否已生成后台 AI 摘要 */
    refreshIfStale(sessionId: string, maxAgeMs = 30_000): void {
      if (!sessionId) return;
      if (!cache.has(sessionId)) {
        this.ensure(sessionId);
        return;
      }
      const cur = cache.get(sessionId);
      if (cur && cur.summary && cur.summarySource === "llm") return;
      const last = fetchedAt.get(sessionId) ?? 0;
      if (Date.now() - last < maxAgeMs) return;
      queueFetch(sessionId);
    },
    invalidate(sessionId: string): void {
      if (!sessionId) return;
      itemGen.set(sessionId, (itemGen.get(sessionId) ?? 0) + 1);
      // 保留旧缓存值直至新数据返回，避免侧栏行高 54px→32px→54px 闪烁，同时立刻触发后台刷新
      queueFetch(sessionId);
    },
    invalidateAll(): void {
      globalEpoch++;
      cache.clear();
      fetchedAt.clear();
      refetchAfter.clear();
      notify();
    },
  };
}
