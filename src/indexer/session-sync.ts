import type { EntityRecord, GraphEdge, SessionOrigin } from "../store/graph-store.js";
import type { SqliteGraphStore } from "../store/sqlite-store.js";
import type { WeaveSettingsStore } from "../services/settings-store.js";
import {
  canonicalizeAgentKey,
  extractSessionEventMessage,
  redactSensitiveTokens,
} from "../shared/event-text.js";
import { extractExistingMentionIds } from "../services/mention.js";
import { formalAgentDisplayName } from "./conch-adapter.js";
import { deterministicEntityId, normalizeAlias } from "./entity-resolver.js";
import { extractRuleEntities } from "./rule-extractor.js";
import { EntityResolver } from "./entity-resolver.js";

export { redactSensitiveTokens };

export interface DshSessionHeaderLike {
  id: string;
  cwd?: string;
  workspaceId?: string;
  parentSession?: string | null;
  origin?: string;
  forkSeq?: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface DshSessionRecordLike {
  header: DshSessionHeaderLike;
  updatedAt?: number;
}

export interface DshTitleObservationLike {
  sessionId: string;
  status: "fulfilled" | "rejected";
  value?: { title?: { title?: string } };
}

export interface DshSessionEventLike {
  seq?: number;
  type: string;
  data?: Record<string, unknown>;
}

export interface DshSessionQueryLike {
  listSessions?(): Promise<DshSessionRecordLike[]>;
  readTitleSnapshots?(ids: string[]): Promise<DshTitleObservationLike[]>;
  readSession?(id: string): Promise<{ events?: DshSessionEventLike[]; header?: DshSessionHeaderLike } | null>;
  readSurface?(id: string): Promise<{ events?: DshSessionEventLike[]; header?: DshSessionHeaderLike } | null>;
  searchSessions?(
    queryOrRequest: string | { query: string; limit?: number },
    opts?: { limit?: number },
  ): Promise<
    | { items?: ReadonlyArray<Record<string, unknown>>; hits?: ReadonlyArray<Record<string, unknown>> }
    | ReadonlyArray<Record<string, unknown>>
  >;
}

export interface DshWorkspaceEnvironmentResourceLike {
  kind?: string;
  path?: string;
}

export interface DshWorkspaceEnvironmentLike {
  id?: string;
  resources?: readonly DshWorkspaceEnvironmentResourceLike[];
}

export interface DshWorkspaceEnvironmentStoreLike {
  mainDirectory?(id: string): string;
  get?(id: string): DshWorkspaceEnvironmentLike | undefined;
}

export interface DshRegisteredWorkspaceLike {
  id?: string;
  title?: string;
  path?: string;
  defaultEnvironmentId?: string;
  sessionIds?: readonly string[];
}

export interface DshWorkspaceRegistryLike {
  archivedSessionIds?: readonly string[];
  pinnedSessionIds?: readonly string[];
  environments?: DshWorkspaceEnvironmentStoreLike;
  list?(): readonly DshRegisteredWorkspaceLike[];
  resolveBySession?(sessionId: string): DshRegisteredWorkspaceLike | undefined;
  archiveSession?(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>;
  unarchiveSession?(sessionId: string): Promise<void>;
}

/**
 * 解析注册工作区关联的目录列表：
 * - 兼容 DSH 0.3.x (v2): 直接读取 `reg.path`
 * - 兼容 DSH 0.4.x (v3): 通过 `registry.environments.mainDirectory(defaultEnvironmentId)`
 *   与 `registry.environments.get(defaultEnvironmentId).resources` 读取主目录与附加目录
 */
export function resolveRegisteredWorkspacePaths(
  reg: DshRegisteredWorkspaceLike,
  registry?: DshWorkspaceRegistryLike,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw?: string) => {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  push(reg.path);

  const envId = typeof reg.defaultEnvironmentId === "string" ? reg.defaultEnvironmentId.trim() : "";
  if (envId && registry?.environments) {
    if (typeof registry.environments.mainDirectory === "function") {
      try {
        push(registry.environments.mainDirectory(envId));
      } catch {
        // Ignore missing environment id
      }
    }
    if (typeof registry.environments.get === "function") {
      try {
        const env = registry.environments.get(envId);
        if (Array.isArray(env?.resources)) {
          for (const res of env.resources) {
            if (!res || (res.kind !== undefined && res.kind !== "dir")) continue;
            push(res.path);
          }
        }
      } catch {
        // Ignore environment lookup errors
      }
    }
  }

  return out;
}

export interface BackfillResult {
  ok: boolean;
  scanned: number;
  indexed: number;
  skippedOptOut: number;
  markedDeleted: number;
  detail: string;
}

export function mapOriginToLineageRelation(
  origin?: string,
): "forked_from" | "subagent_of" | "side_of" | "rewound_from" {
  if (origin === "subagent") return "subagent_of";
  if (origin === "side") return "side_of";
  if (origin === "rewind") return "rewound_from";
  return "forked_from";
}

export function normalizeSessionOrigin(origin?: string): SessionOrigin {
  if (origin === "fork" || origin === "subagent" || origin === "side" || origin === "rewind") {
    return origin;
  }
  return "root";
}

export function isEphemeralWorkspacePath(wsPath: string): boolean {
  const norm = wsPath.replace(/\\/g, "/").trim();
  if (!norm) return true;
  const lower = norm.toLowerCase();
  if (
    lower.startsWith("/var/folders/") ||
    lower.startsWith("/private/var/folders/") ||
    lower === "/tmp" ||
    lower.startsWith("/tmp/") ||
    lower === "/private/tmp" ||
    lower.startsWith("/private/tmp/") ||
    /^[a-z]:\/users\/[^/]+\/appdata\/local\/temp(?:\/|$)/.test(lower) ||
    /^[a-z]:\/windows\/temp(?:\/|$)/.test(lower) ||
    /^[a-z]:\/temp(?:\/|$)/.test(lower)
  ) {
    return true;
  }
  if (
    lower.includes("/.openmausbot/") ||
    lower.endsWith("/.dsh/bili-duty") ||
    lower.includes("/.dsh/bili-duty/") ||
    lower.endsWith("/.dsh/im") ||
    lower.includes("/.dsh/im/") ||
    lower.includes("/agent-relay/conversations/targeted-validation-")
  ) {
    return true;
  }
  return false;
}

export function isInternalBackgroundSession(
  sessionId: string,
  title: string,
  workspaceId = "",
): boolean {
  if (sessionId.startsWith("mnemon-review-") || sessionId.startsWith("cron-exec-")) return true;
  if (title.startsWith("Mnemon · ") || title.startsWith("[dsh-mnemon:")) return true;
  if (workspaceId && isEphemeralWorkspacePath(workspaceId)) return true;
  return false;
}

interface ConchToolRelayHit {
  agent: string;
  externalSessionId: string;
  messageId?: string;
  requestId?: string;
}

function parseArgsObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string" && raw.trim().startsWith("{") && raw.length <= 16_384) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      // Ignore malformed tool JSON
    }
  }
  return {};
}

function extractConchRelayFromEvent(event: DshSessionEventLike): ConchToolRelayHit | null {
  const data = event.data;
  if (!data) return null;
  const toolName = String(data.toolName ?? data.name ?? data.tool ?? "").toLowerCase();
  const rawArgs = data.arguments ?? data.input ?? data.args ?? data;
  const args = parseArgsObject(rawArgs);
  const hasExplicitRelayField =
    typeof args.external_session_id === "string" || typeof args.externalSessionId === "string";
  const isRelayTool =
    toolName.includes("relay") ||
    toolName.includes("conch") ||
    toolName.includes("notify") ||
    (event.type.includes("tool") && hasExplicitRelayField);
  if (!isRelayTool) return null;

  const result = parseArgsObject(data.result ?? data.output);

  const agentRaw = typeof args.agent === "string" ? args.agent : "";
  const agent = agentRaw ? canonicalizeAgentKey(agentRaw) : "";
  const extId =
    typeof args.external_session_id === "string"
      ? args.external_session_id.trim()
      : typeof args.externalSessionId === "string"
        ? args.externalSessionId.trim()
        : "";

  if (!agent || !extId) return null;

  const messageId =
    typeof result.message_id === "string"
      ? result.message_id
      : typeof result.id === "string"
        ? result.id
        : undefined;
  const requestId =
    typeof result.request_id === "string"
      ? result.request_id
      : typeof args.request_id === "string"
        ? args.request_id
        : undefined;

  return { agent, externalSessionId: extId, messageId, requestId };
}

function extractFilePathsFromEvent(event: DshSessionEventLike): string[] {
  const data = event.data;
  if (!data) return [];
  const args = parseArgsObject(data.arguments ?? data.input ?? data.args ?? data);
  const files: string[] = [];
  for (const key of ["path", "file_path", "filePath", "target_file", "TargetFile"]) {
    const v = args[key];
    if (typeof v === "string" && v.trim() && v.length <= 240) {
      files.push(v.trim());
    }
  }
  return files;
}

/**
 * DSH 宿主实时会话索引器：
 * - 首次/手动全量回填（基于真实 ctx.sessionQuery.listSessions + readTitleSnapshots）
 * - 自动提取原生谱系边（forked_from / subagent_of / side_of / rewound_from，不物化 same_cwd）
 * - 分叉点后增量提取 + subagent/side 零重开销策略
 * - 从发起会话工具调用事件提取精确 Conch relayed_to 边（confidence=1.0）
 * - 对账归档与已删除会话，严守敏感工作区 opt-out
 */
export class DshSessionIndexer {
  private readonly store: SqliteGraphStore;
  private readonly resolver: EntityResolver;
  private readonly settingsStore: WeaveSettingsStore;
  private readonly sessionQuery?: DshSessionQueryLike;
  private readonly workspaceRegistry?: DshWorkspaceRegistryLike;
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingTitleHints = new Map<string, string>();
  private syncingAll: Promise<BackfillResult> | null = null;
  private disposed = false;

  constructor(opts: {
    store: SqliteGraphStore;
    settingsStore: WeaveSettingsStore;
    sessionQuery?: DshSessionQueryLike;
    workspaceRegistry?: DshWorkspaceRegistryLike;
  }) {
    this.store = opts.store;
    this.resolver = new EntityResolver(opts.store);
    this.settingsStore = opts.settingsStore;
    this.sessionQuery = opts.sessionQuery;
    this.workspaceRegistry = opts.workspaceRegistry;
  }

  private isHeaderOptOut(header: DshSessionHeaderLike): boolean {
    const ws = (header.workspaceId || "").trim();
    const cwd = (header.cwd || "").trim();
    return Boolean(
      (ws && this.settingsStore.isOptOut(ws)) || (cwd && this.settingsStore.isOptOut(cwd)),
    );
  }

  async syncAllSessions(opts?: { forceFull?: boolean }): Promise<BackfillResult> {
    if (this.disposed) {
      return {
        ok: false,
        scanned: 0,
        indexed: 0,
        skippedOptOut: 0,
        markedDeleted: 0,
        detail: "indexer disposed",
      };
    }
    if (this.syncingAll) return this.syncingAll;
    const run = this.doSyncAllSessions(Boolean(opts?.forceFull));
    this.syncingAll = run;
    try {
      return await run;
    } finally {
      if (this.syncingAll === run) this.syncingAll = null;
    }
  }

  private async doSyncAllSessions(forceFull: boolean): Promise<BackfillResult> {
    if (!this.sessionQuery?.listSessions) {
      return {
        ok: true,
        scanned: 0,
        indexed: 0,
        skippedOptOut: 0,
        markedDeleted: 0,
        detail: "sessionQuery.listSessions unavailable",
      };
    }

    try {
      const sessions = await this.sessionQuery.listSessions();
      if (this.disposed) {
        return {
          ok: false,
          scanned: 0,
          indexed: 0,
          skippedOptOut: 0,
          markedDeleted: 0,
          detail: "indexer disposed",
        };
      }
      const ids = sessions.map((s) => s.header.id).filter(Boolean);
      const titles = new Map<string, string>();

      if (ids.length > 0 && this.sessionQuery.readTitleSnapshots) {
        try {
          const obs = await this.sessionQuery.readTitleSnapshots(ids);
          for (const item of obs) {
            if (item.status === "fulfilled" && item.value?.title?.title) {
              titles.set(item.sessionId, item.value.title.title);
            }
          }
        } catch {
          // 标题批量读取失败时回退已有标题或 sessionId，不阻断索引
        }
      }
      if (this.disposed) {
        return {
          ok: false,
          scanned: 0,
          indexed: 0,
          skippedOptOut: 0,
          markedDeleted: 0,
          detail: "indexer disposed",
        };
      }

      const existingSnapshots = this.store.getAllSessionSyncSnapshots();
      const archivedSet = new Set<string>(this.workspaceRegistry?.archivedSessionIds ?? []);
      const liveIds = new Set<string>(ids);
      const optOutWorkspacesToPurge = new Set<string>(this.settingsStore.get().optOutWorkspaces);

      let indexed = 0;
      let skippedOptOut = 0;

      await this.store.runBulkUpdate(async () => {
        for (const rec of sessions) {
          if (this.disposed) break;
          const sid = rec.header?.id;
          if (!sid) continue;
          const workspaceId = (rec.header.workspaceId || rec.header.cwd || "default").trim();
          const prev = existingSnapshots.get(sid);
          const rawTitle = titles.get(sid) || (prev?.title && prev.title !== sid ? prev.title : sid);
          const title = redactSensitiveTokens(rawTitle);
          if (isInternalBackgroundSession(sid, title, workspaceId)) {
            liveIds.delete(sid);
            continue;
          }
          if (this.isHeaderOptOut(rec.header)) {
            skippedOptOut++;
            liveIds.delete(sid);
            optOutWorkspacesToPurge.add(workspaceId);
            if (rec.header.cwd) optOutWorkspacesToPurge.add(rec.header.cwd);
            continue;
          }
          const isArchived = archivedSet.has(sid);
          const updatedAt =
            rec.updatedAt ?? rec.header.updatedAt ?? rec.header.createdAt ?? Date.now();

          // 增量短路：未发生任何变更的既有会话跳过磁盘 readSession 与重复写库，避免 5 分钟卡顿
          if (
            !forceFull &&
            prev &&
            !prev.deleted &&
            !prev.optOut &&
            prev.workspaceId === workspaceId &&
            prev.archived === isArchived &&
            prev.title === title &&
            updatedAt <= prev.updatedAt
          ) {
            continue;
          }

          await this.indexSingleSession({
            header: rec.header,
            title,
            archived: isArchived,
            updatedAt,
            forceReextract: forceFull,
          });
          indexed++;
        }

        if (!this.disposed) {
          for (const wsId of optOutWorkspacesToPurge) {
            this.store.purgeWorkspaceData(wsId);
          }
          this.store.syncArchivedSessions(archivedSet);
        }
      });

      if (this.disposed) {
        return {
          ok: false,
          scanned: sessions.length,
          indexed,
          skippedOptOut,
          markedDeleted: 0,
          detail: "indexer disposed",
        };
      }

      const markedDeleted = this.store.markMissingSessionsDeleted(liveIds);

      const detail = `Indexed ${indexed}/${sessions.length} sessions (optOut=${skippedOptOut}, deleted=${markedDeleted})`;
      this.store.setSyncState(
        "dsh_sessions",
        { extractorVersion: 5, scanned: sessions.length, indexed, markedDeleted },
        true,
        detail,
      );

      return {
        ok: true,
        scanned: sessions.length,
        indexed,
        skippedOptOut,
        markedDeleted,
        detail,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      // 保留已有 extractorVersion，防止一次偶发同步报错导致下次重启误触发全量清空重建
      try {
        const prevCursor = this.store.getSyncState("dsh_sessions")?.cursor ?? {};
        this.store.setSyncState("dsh_sessions", prevCursor, false, detail);
      } catch {
        // Ignore if store closed during teardown
      }
      return {
        ok: false,
        scanned: 0,
        indexed: 0,
        skippedOptOut: 0,
        markedDeleted: 0,
        detail,
      };
    }
  }

  async indexSingleSession(params: {
    header: DshSessionHeaderLike;
    title: string;
    archived?: boolean;
    updatedAt: number;
    events?: DshSessionEventLike[];
    forceReextract?: boolean;
  }): Promise<void> {
    if (this.disposed) return;
    const sid = params.header.id;
    const workspaceId = (params.header.workspaceId || params.header.cwd || "default").trim();
    const safeTitle = redactSensitiveTokens(params.title || sid);
    if (isInternalBackgroundSession(sid, safeTitle, workspaceId)) return;
    const settings = this.settingsStore.get();

    if (this.isHeaderOptOut(params.header)) {
      this.store.purgeWorkspaceData(workspaceId);
      if (params.header.cwd) this.store.purgeWorkspaceData(params.header.cwd);
      return;
    }

    const existingSummary = this.store.getSessionSummaries([sid])[sid];
    const resolvedTitle =
      safeTitle !== sid || !existingSummary?.title ? safeTitle : existingSummary.title;
    const forkSeq = params.header.forkSeq ?? 0;

    const origin = normalizeSessionOrigin(params.header.origin);
    const isSubOrSide = origin === "subagent" || origin === "side";

    let events = params.events;
    if (!events && !isSubOrSide && this.sessionQuery?.readSession) {
      try {
        const loaded = await this.sessionQuery.readSession(sid);
        events = loaded?.events ?? [];
      } catch {
        events = [];
      }
    }
    if (this.disposed) return;

    // 检测原地回溯（eventsMaxSeq < capturedThroughSeq）：若是则回退到 forkSeq 重抽
    const prevCapturedSeq = existingSummary?.capturedThroughSeq ?? 0;
    let eventsMaxSeq = 0;
    for (const ev of events ?? []) {
      const s = ev.seq ?? 0;
      if (s > eventsMaxSeq) eventsMaxSeq = s;
    }
    const rewoundInPlace = eventsMaxSeq > 0 && prevCapturedSeq > 0 && eventsMaxSeq < prevCapturedSeq;
    const isFreshExtraction = Boolean(params.forceReextract) || !existingSummary || rewoundInPlace;
    const minSeq = isFreshExtraction ? forkSeq : Math.max(prevCapturedSeq, forkSeq);

    const incrementalTexts: string[] = [];
    const incrementalUserTexts: string[] = [];
    const touchedFiles: string[] = [...(existingSummary?.files ?? [])];
    const conchRelayHits: ConchToolRelayHit[] = [];
    const referencedSessionIds = new Set<string>();
    let maxSeq = minSeq;
    let totalUserTurns = 0;
    let totalAssistantTurns = 0;
    const totalEventCount = Array.isArray(events) ? events.length : -1;

    for (let idx = 0; idx < (events ?? []).length; idx++) {
      const ev = events![idx];
      const parsedAll = extractSessionEventMessage(ev);
      if (parsedAll) {
        if (parsedAll.role === "user") {
          totalUserTurns++;
          for (const refId of extractExistingMentionIds(parsedAll.text)) {
            if (refId && refId !== sid) referencedSessionIds.add(refId);
          }
        } else if (parsedAll.role === "assistant") {
          totalAssistantTurns++;
        }
      }

      const seq = ev.seq ?? 0;
      if (seq > maxSeq) maxSeq = seq;
      if (seq > 0 && seq <= minSeq) continue;
      if (seq === 0 && minSeq > 0) continue;

      if (parsedAll) {
        incrementalTexts.push(...parsedAll.chunks);
        if (parsedAll.role === "user") {
          incrementalUserTexts.push(...parsedAll.chunks);
        }
      }
      const files = extractFilePathsFromEvent(ev);
      if (files.length > 0) touchedFiles.push(...files);

      const relayHit = extractConchRelayFromEvent(ev);
      if (relayHit) conchRelayHits.push(relayHit);
    }

    // 1. 节点拓扑（只存属性，不物化 same_cwd）
    await this.store.upsertSessions([
      {
        sessionId: sid,
        workspaceId,
        cwd: params.header.cwd ?? "",
        origin,
        archived: Boolean(params.archived),
        deleted: false,
        optOut: false,
        updatedAt: params.updatedAt,
      },
    ]);

    // 2. 原生谱系边（零成本、confidence=1.0）
    if (params.header.parentSession && params.header.parentSession !== sid) {
      const rel = mapOriginToLineageRelation(params.header.origin);
      await this.store.applyMutations({
        edges: [
          {
            id: `lineage:${sid}:${rel}:${params.header.parentSession}`,
            srcType: "session",
            srcId: sid,
            dstType: "session",
            dstId: params.header.parentSession,
            relation: rel,
            provenance: "native-lineage",
            confidence: 1.0,
            updatedAt: params.updatedAt,
          },
        ],
      });
    }

    // 2b. @session 显式引用边（用于会话清理第一层白名单保护被引用会话）
    if (referencedSessionIds.size > 0) {
      const refEdges: GraphEdge[] = [...referencedSessionIds].map((targetSid) => ({
        id: `ref:${sid}:${targetSid}`,
        srcType: "session",
        srcId: sid,
        dstType: "session",
        dstId: targetSid,
        relation: "references_session",
        provenance: "native-lineage",
        confidence: 1.0,
        updatedAt: params.updatedAt,
      }));
      await this.store.applyMutations({ edges: refEdges });
    }

    // 3. 从发起会话工具调用提取精确 Conch relayed_to 边（受 enableConchSync 开关控制）
    if (settings.enableConchSync && conchRelayHits.length > 0) {
      const relayEntities: EntityRecord[] = [];
      const relayEdges: GraphEdge[] = [];
      for (const hit of conchRelayHits) {
        const aliasNorm = normalizeAlias(`${hit.agent}:${hit.externalSessionId}`, "identifier");
        const entId = deterministicEntityId("", "identifier", aliasNorm);
        relayEntities.push({
          id: entId,
          kindFamily: "identifier",
          kind: "external_session",
          canonicalName: `${hit.agent}:${hit.externalSessionId.slice(0, 12)}`,
          scopeKey: "",
          provenance: "conch",
          confidence: 0.98,
          metadata: {
            agent: hit.agent,
            agentDisplayName: formalAgentDisplayName(hit.agent),
            externalSessionId: hit.externalSessionId,
            shortExternalId: hit.externalSessionId.slice(0, 8),
          },
          updatedAt: params.updatedAt,
        });
        relayEdges.push({
          id: `conch:tool:${sid}:${entId}`,
          srcType: "session",
          srcId: sid,
          dstType: "entity",
          dstId: entId,
          relation: "conch_relayed_from_log",
          provenance: "conch",
          confidence: 1.0,
          metadata: {
            ...(hit.messageId ? { messageId: hit.messageId } : {}),
            ...(hit.requestId ? { requestId: hit.requestId } : {}),
          },
          updatedAt: params.updatedAt,
        });
      }
      await this.store.applyMutations({ entities: relayEntities, edges: relayEdges });
    }

    // 4. 规则实体提取（严防增量同步覆盖清空历史正文实体：仅首次/回溯全量替换，后续增量轮次叠加合并）
    const tagNames: string[] = [];
    let finalFiles = [...new Set(touchedFiles)].slice(0, 10);
    const titleChanged = Boolean(existingSummary && existingSummary.title !== resolvedTitle);
    const shouldExtractRules =
      !isSubOrSide && (isFreshExtraction || incrementalTexts.length > 0 || titleChanged);

    if (shouldExtractRules) {
      const { candidates, files } = extractRuleEntities(
        {
          sessionId: sid,
          workspaceId,
          title: resolvedTitle,
          texts: incrementalTexts.slice(-12),
          files: finalFiles,
          origin,
        },
        {
          enableL2Identifiers: settings.enableL2Identifiers,
          customKeywords: settings.customKeywords,
        },
      );
      finalFiles = files;

      const entities: EntityRecord[] = [];
      const aliases = [];
      const edges: GraphEdge[] = [];
      for (const cand of candidates) {
        // 自然语言领域实体统一全局作用域（""），消除跨工作区同名重复实体；代码文件/表名仍按工作区隔离
        const scopeKey = cand.kindFamily === "identifier" ? workspaceId : "";
        const resolved = await this.resolver.resolveCandidate(scopeKey, cand, params.updatedAt);
        if (!resolved) continue;
        entities.push(resolved.entity);
        aliases.push(resolved.alias);
        if (resolved.entity.kindFamily === "natural") {
          tagNames.push(resolved.entity.canonicalName);
        }
        edges.push({
          id: `rule:${sid}:${resolved.entity.id}`,
          srcType: "session",
          srcId: sid,
          dstType: "entity",
          dstId: resolved.entity.id,
          relation: "has_entity",
          provenance: "rule",
          confidence: cand.confidence,
          updatedAt: params.updatedAt,
        });
      }

      if (isFreshExtraction) {
        if (entities.length > 0 || aliases.length > 0) {
          await this.store.applyMutations({ entities, aliases });
        }
        await this.store.replaceSessionEdges(sid, "rule", edges);
      } else if (entities.length > 0 || aliases.length > 0 || edges.length > 0) {
        await this.store.applyMutations({ entities, aliases, edges });
      }
    }

    // 5. 写入私有摘要与 trigram FTS 语料（无 AI 摘要时优先取用户意图片段并补省略号，避免半句原始助手碎碎念）
    const snippetPool = incrementalUserTexts.length > 0 ? incrementalUserTexts : incrementalTexts;
    const rawSnippet = snippetPool
      .slice(-2)
      .map((t) => t.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join(" · ");
    const latestSnippet =
      (rawSnippet.length > 140 ? `${rawSnippet.slice(0, 139)}…` : rawSnippet) ||
      existingSummary?.summary ||
      resolvedTitle;

    this.store.upsertSessionSummary({
      sessionId: sid,
      workspaceId,
      title: resolvedTitle,
      summary: latestSnippet,
      decision: existingSummary?.decision || "",
      tagsText: tagNames.join(" ") || existingSummary?.tagsText || "",
      files: finalFiles,
      capturedThroughSeq: maxSeq,
      ...(totalEventCount >= 0
        ? {
            userTurns: totalUserTurns,
            assistantTurns: totalAssistantTurns,
            eventCount: totalEventCount,
          }
        : {}),
      updatedAt: params.updatedAt,
    });

    // 增量叠加实体后按活跃边重刷 tags_text + FTS，避免只留本轮新词或滞留旧词
    if (shouldExtractRules && !isFreshExtraction) {
      this.store.syncSessionSummaryTags(sid);
    }
  }

  scheduleSessionRefresh(sessionHeader: DshSessionHeaderLike, titleHint?: string, delayMs = 1500): void {
    if (this.disposed) return;
    const sid = sessionHeader.id;
    if (!sid) return;
    if (titleHint?.trim()) {
      this.pendingTitleHints.set(sid, titleHint.trim());
    }
    const prev = this.pendingTimers.get(sid);
    if (prev) clearTimeout(prev);

    const timer = setTimeout(() => {
      this.pendingTimers.delete(sid);
      const savedHint = this.pendingTitleHints.get(sid);
      this.pendingTitleHints.delete(sid);
      if (this.disposed) return;
      void (async () => {
        let title = savedHint || "";
        if (!title && this.sessionQuery?.readTitleSnapshots) {
          try {
            const obs = await this.sessionQuery.readTitleSnapshots([sid]);
            const hit = obs.find((o) => o.sessionId === sid && o.status === "fulfilled");
            if (hit?.value?.title?.title) title = hit.value.title.title;
          } catch {
            // Fallback to existing title or id
          }
        }
        if (this.disposed) return;
        if (!title) {
          title = this.store.getSessionSummaries([sid])[sid]?.title || sid;
        }
        const archivedSet = new Set<string>(this.workspaceRegistry?.archivedSessionIds ?? []);
        await this.indexSingleSession({
          header: sessionHeader,
          title,
          archived: archivedSet.has(sid),
          updatedAt: Date.now(),
        });
      })().catch(() => {
        // 后台增量索引异常绝不影响宿主会话轮次
      });
    }, delayMs);

    timer.unref?.();
    this.pendingTimers.set(sid, timer);
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
    this.pendingTitleHints.clear();
  }
}
