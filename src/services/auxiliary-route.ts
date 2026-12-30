/**
 * DSH 0.4.x 辅助模型（AuxiliaryModel.bindSlot）与默认模型路由公共模块：
 * - 供 `session-weave-summary` 与 `session-weave-cleanup` 等后台任务共用
 * - 严守公开 API 契约（不读取私有字段），并向后兼容 DSH 0.3.x `agentDefaultModel` 回退
 */

export interface DshLlmModelSelection {
  provider?: string;
  model?: string;
}

export interface DshDefaultModelServiceLike {
  currentSelection?(): DshLlmModelSelection | undefined;
}

export interface DshLlmModelInfoLike {
  provider?: string;
  id?: string;
  name?: string;
  reasoning?: {
    efforts?: ReadonlyArray<{ id: string; [key: string]: unknown }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export type DshLlmConfigureCall = (
  controls: Readonly<Record<string, unknown>>,
  model: Readonly<DshLlmModelInfoLike>,
) => Record<string, unknown>;

export interface DshAuxiliarySlotDescriptorLike {
  readonly rowId?: string;
  readonly settingsNs: string;
  readonly notice?: "history" | "fullAccess" | "sessionLog";
  readonly id: string;
  readonly label: Record<string, string>;
  readonly defaultModel: "primary" | "auxiliary";
  readonly defaultEffort: "lowest" | "inherit";
}

export interface DshAuxiliaryTaskPreferenceLike {
  model?: { provider: string; model: string } | "auxiliary" | "primary" | undefined;
  reasoningEffort?: string | undefined;
}

export interface DshAuxiliarySelectionLike {
  readonly route: { provider: string; model: string };
  readonly requestedEffort?: string;
  readonly configure?: DshLlmConfigureCall;
}

export interface DshAuxiliarySlotLike {
  resolve(
    primary?:
      | { provider: string; model: string }
      | (() => Promise<{ provider: string; model: string } | undefined>),
    signal?: AbortSignal,
  ): Promise<DshAuxiliarySelectionLike>;
}

/**
 * DSH 0.4.0 `@deepseek-ai/dsh-auxiliary-model` 公开实例契约：
 * - `list()` / `previewAutomatic(catalog)` / `registerPreference(task, read)`
 * - 静态方法 `AuxiliaryModel.bindSlot(ctx, task, page?)` 返回 `AuxiliarySlot`
 */
export interface DshAuxiliaryModelServiceLike {
  list?(): readonly DshAuxiliarySlotDescriptorLike[];
  previewAutomatic?(
    catalog: ReadonlyMap<string, readonly { id: string }[] | null>,
  ): { provider: string; model: string } | "primary" | null;
  registerPreference?(
    task: string,
    read: () => DshAuxiliaryTaskPreferenceLike,
  ): () => void;
}

export interface DshAuxiliaryModelConstructorLike {
  bindSlot?<TCtx>(
    ctx: TCtx,
    task: Omit<DshAuxiliarySlotDescriptorLike, "settingsNs" | "rowId">,
    page?: "bundle" | "builtin",
  ): DshAuxiliarySlotLike;
}

export interface DshLlmStreamChunk {
  type: string;
  text?: string;
  block?: { type?: string; text?: string };
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    reasoningTokens?: number;
  };
  reason?: { kind?: string; message?: string; error?: unknown };
  error?: unknown;
}

export interface DshPreparedLlmCall {
  config: {
    provider: string;
    model: string;
    [key: string]: unknown;
  };
  stream(options: {
    provider: string;
    model: string;
    system?: string;
    messages: Array<{
      role: "user";
      content: Array<{ type: "text"; text: string }>;
    }>;
    signal?: AbortSignal;
    [key: string]: unknown;
  }): AsyncIterable<DshLlmStreamChunk>;
}

export interface DshLlmServiceLike {
  listProviders?(): ReadonlyArray<{ id: string; name?: string }>;
  listModels?(provider: string): Promise<ReadonlyArray<{ id: string; name?: string }>>;
  isModelInCatalog?(provider: string, model: string): Promise<boolean>;
  prepareCall?(
    config: { provider: string; model: string; [key: string]: unknown },
    signal?: AbortSignal,
    configure?: DshLlmConfigureCall,
  ): Promise<DshPreparedLlmCall>;
}

export interface ResolvedModelSelection {
  route: { provider: string; model: string };
  requestedEffort?: string;
  configure?: DshLlmConfigureCall;
}

export function normalizeModelRoute(
  sel: DshLlmModelSelection | null | undefined,
): { provider: string; model: string } | null {
  const provider = typeof sel?.provider === "string" ? sel.provider.trim() : "";
  const model = typeof sel?.model === "string" ? sel.model.trim() : "";
  return provider && model ? { provider, model } : null;
}

export function createReasoningEffortConfigure(requestedEffort?: string): DshLlmConfigureCall {
  const effort =
    typeof requestedEffort === "string" && requestedEffort.trim()
      ? requestedEffort.trim()
      : undefined;
  return (controls, info) => {
    const levels = info?.reasoning?.efforts;
    if (effort !== undefined) {
      if (Array.isArray(levels)) {
        const supported = levels.find((item) => item?.id === effort);
        if (supported) return { ...controls, reasoningEffort: supported.id };
      } else {
        return { ...controls, reasoningEffort: effort };
      }
    }
    const lowest = Array.isArray(levels) ? levels[0] : undefined;
    return lowest?.id ? { ...controls, reasoningEffort: lowest.id } : { ...controls };
  };
}

export function hasAuxiliaryProvider(deps: {
  getAuxiliarySlot?: () => DshAuxiliarySlotLike | undefined;
  getAuxiliaryModel?: () => DshAuxiliaryModelServiceLike | undefined;
}): boolean {
  try {
    const slot = deps.getAuxiliarySlot?.();
    if (slot && typeof slot.resolve === "function") return true;
    const aux = deps.getAuxiliaryModel?.();
    if (aux && typeof aux.previewAutomatic === "function") return true;
  } catch {
    // Ignore provider read errors
  }
  return false;
}

export function readDefaultModelSelection(
  getDefaultModel: () => DshDefaultModelServiceLike | undefined,
): { provider: string; model: string } | null {
  try {
    const sel = getDefaultModel()?.currentSelection?.();
    return normalizeModelRoute(sel);
  } catch {
    return null;
  }
}

export async function resolvePrimaryModelSelection(
  llm: DshLlmServiceLike,
  getDefaultModel: () => DshDefaultModelServiceLike | undefined,
): Promise<{ provider: string; model: string } | undefined> {
  const def = readDefaultModelSelection(getDefaultModel);
  if (def) return def;

  if (typeof llm.listProviders === "function" && typeof llm.listModels === "function") {
    try {
      const providers = llm.listProviders();
      for (const p of providers) {
        const models = await llm.listModels(p.id);
        if (models.length > 0 && models[0]?.id) {
          return { provider: p.id, model: models[0].id };
        }
      }
    } catch {
      // Ignore catalog errors
    }
  }
  return undefined;
}

export async function resolveAuxiliaryOrPrimarySelection(
  llm: DshLlmServiceLike,
  deps: {
    getDefaultModel: () => DshDefaultModelServiceLike | undefined;
    getAuxiliarySlot?: () => DshAuxiliarySlotLike | undefined;
    getAuxiliaryModel?: () => DshAuxiliaryModelServiceLike | undefined;
  },
  signal?: AbortSignal,
): Promise<ResolvedModelSelection | null> {
  // 1. 优先通过官方 AuxiliaryModel.bindSlot(ctx, task) 绑定的 AuxiliarySlot.resolve(primary, signal)
  try {
    const slot = deps.getAuxiliarySlot?.();
    if (slot && typeof slot.resolve === "function") {
      const resolved = await slot.resolve(
        () => resolvePrimaryModelSelection(llm, deps.getDefaultModel),
        signal,
      );
      const route = normalizeModelRoute(resolved?.route);
      if (route) {
        const configure =
          typeof resolved.configure === "function"
            ? resolved.configure
            : resolved.requestedEffort !== undefined
              ? createReasoningEffortConfigure(resolved.requestedEffort)
              : undefined;
        return {
          route,
          ...(resolved.requestedEffort !== undefined
            ? { requestedEffort: resolved.requestedEffort }
            : {}),
          ...(configure ? { configure } : {}),
        };
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    // Fallback to public previewAutomatic / primary route below
  }

  // 2. 若未绑定 slot 但宿主存在 auxiliaryModel，仅通过公开 API previewAutomatic(catalog) 预览自动候选
  try {
    const aux = deps.getAuxiliaryModel?.();
    if (
      aux &&
      typeof aux.previewAutomatic === "function" &&
      typeof llm.listProviders === "function" &&
      typeof llm.listModels === "function"
    ) {
      const providers = llm.listProviders();
      if (providers.length > 0) {
        const catalog = new Map<string, readonly { id: string }[] | null>();
        for (const p of providers) {
          if (!p?.id) continue;
          if (signal?.aborted) break;
          try {
            catalog.set(p.id, await llm.listModels(p.id));
          } catch {
            catalog.set(p.id, null);
          }
        }
        const preview = aux.previewAutomatic(catalog);
        if (preview && preview !== "primary") {
          const route = normalizeModelRoute(preview);
          if (route) {
            return {
              route,
              configure: createReasoningEffortConfigure(),
            };
          }
        }
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    // Fallback to primary selection below
  }

  // 3. 回退到主模型（DSH 0.3.x 兼容）
  const primary = await resolvePrimaryModelSelection(llm, deps.getDefaultModel);
  if (primary) {
    return { route: primary };
  }
  return null;
}

/**
 * 通过公开静态 API `AuxiliaryModel.bindSlot(scope, task, page)` 绑定辅助模型槽位。
 * 宿主无 `auxiliaryModel` 时安全返回 undefined。
 */
export function bindAuxiliaryModelSlot<
  TScope extends { auxiliaryModel?: DshAuxiliaryModelServiceLike; get?(name: string): unknown },
>(
  scope: TScope,
  task: Omit<DshAuxiliarySlotDescriptorLike, "settingsNs" | "rowId">,
  page: "bundle" | "builtin" = "builtin",
): DshAuxiliarySlotLike | undefined {
  const aux =
    scope.auxiliaryModel ??
    (typeof scope.get === "function"
      ? (scope.get("auxiliaryModel") as DshAuxiliaryModelServiceLike | undefined)
      : undefined);
  const ctor = aux?.constructor as DshAuxiliaryModelConstructorLike | undefined;
  if (!ctor || typeof ctor.bindSlot !== "function") return undefined;
  return ctor.bindSlot(scope, task, page);
}

/**
 * 检测 DSH 流式 chunk 是否携带终态错误/中止信号，避免把模型失败伪装成空答案。
 */
export function extractStreamTerminalError(chunk: DshLlmStreamChunk): Error | null {
  if (!chunk || typeof chunk !== "object") return null;
  if (chunk.type === "error") {
    const msg =
      chunk.error instanceof Error
        ? chunk.error.message
        : typeof chunk.error === "string"
          ? chunk.error
          : JSON.stringify(chunk.error ?? "stream error");
    return new Error(msg);
  }
  if (chunk.type === "finish" && chunk.reason) {
    const kind = chunk.reason.kind;
    if (kind === "error" || kind === "aborted") {
      const msg =
        typeof chunk.reason.message === "string" && chunk.reason.message.trim()
          ? chunk.reason.message.trim()
          : kind === "aborted"
            ? "模型调用被中止"
            : "模型调用返回错误终态";
      return new Error(msg);
    }
  }
  return null;
}
