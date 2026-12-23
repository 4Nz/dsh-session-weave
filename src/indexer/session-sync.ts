import type { EntityRecord, GraphEdge, SessionOrigin } from "../store/graph-store.js";
import type { SqliteGraphStore } from "../store/sqlite-store.js";
import type { WeaveSettingsStore } from "../services/settings-store.js";
import { deterministicEntityId, normalizeAlias } from "./entity-resolver.js";
import { extractRuleEntities } from "./rule-extractor.js";
import { EntityResolver } from "./entity-resolver.js";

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
  searchSessions?(query: string, opts?: { limit?: number }): Promise<Array<Record<string, unknown>>>;
}

export interface DshRegisteredWorkspaceLike {
  id?: string;
  title?: string;
  path?: string;
  sessionIds?: readonly string[];
}

export interface DshWorkspaceRegistryLike {
  archivedSessionIds?: readonly string[];
  list?(): readonly DshRegisteredWorkspaceLike[];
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
  if (
    norm.startsWith("/var/folders/") ||
    norm.startsWith("/private/var/folders/") ||
    norm === "/tmp" ||
    norm.startsWith("/tmp/") ||
    norm === "/private/tmp" ||
    norm.startsWith("/private/tmp/")
  ) {
    return true;
  }
  if (
    norm.includes("/.openmausbot/") ||
    norm.endsWith("/.dsh/bili-duty") ||
    norm.includes("/.dsh/bili-duty/") ||
    norm.endsWith("/.dsh/im") ||
    norm.includes("/.dsh/im/") ||
    norm.includes("/agent-relay/conversations/targeted-validation-")
  ) {
    return true;
  }
  return false;
}

function isInternalBackgroundSession(
  sessionId: string,
  title: string,
  workspaceId = "",
): boolean {
  if (sessionId.startsWith("mnemon-review-") || sessionId.startsWith("cron-exec-")) return true;
  if (title.startsWith("Mnemon · ") || title.startsWith("[dsh-mnemon:")) return true;
  if (workspaceId && isEphemeralWorkspacePath(workspaceId)) return true;
  return false;
}

export function redactSensitiveTokens(text: string): string {
  return text
    .replace(/\b(?:sk|pk|ghp|gho|xoxb|xoxp)-[A-Za-z0-9_-]{16,}\b/g, "[已脱敏密钥]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi, "Bearer [已脱敏]")
    .replace(/\b[0-9a-f]{24,}\b/gi, "[已脱敏凭证]");
}

function cleanUserTextChunk(raw: string): string {
  let s = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ").trim();
  if (!s) return "";
  if (s.startsWith("The user changed the approval policy")) return "";
  if (s.startsWith("## Referenced sessions")) return "";
  // 若为 Conch 外部通知 JSON 信封，仅提取摘要/主题文本，不把指令模板当成会话正文
  if (s.startsWith("{") && (s.includes('"instructions"') || s.includes('"notification"'))) {
    try {
      const obj = JSON.parse(s) as Record<string, unknown>;
      const parts: string[] = [];
      for (const key of ["topic", "summary", "title", "external_session_title", "message"]) {
        if (typeof obj[key] === "string" && obj[key].trim()) parts.push(obj[key].trim());
      }
      if (obj.notification && typeof obj.notification === "object") {
        const n = obj.notification as Record<string, unknown>;
        for (const key of ["topic", "summary", "title"]) {
          if (typeof n[key] === "string" && n[key].trim()) parts.push(n[key].trim());
        }
      }
      return redactSensitiveTokens(parts.join(" · ").trim());
    } catch {
      return "";
    }
  }
  return redactSensitiveTokens(s);
}

function extractTextFromEventData(
  eventType: string,
  data: Record<string, unknown> | undefined,
): string[] {
  if (!data) return [];
  // DSH 真实事件结构：user/message 直接在 data，assistant/message 嵌套在 data.message
  const msg = (
    eventType === "assistant/message" && data.message && typeof data.message === "object"
      ? data.message
      : data.message && typeof data.message === "object" && !data.content && !data.text
        ? data.message
        : data
  ) as Record<string, unknown>;
  const source = msg.source as Record<string, unknown> | undefined;
  if (eventType === "user/message" && source && typeof source.kind === "string" && source.kind !== "user") {
    return [];
  }
  const out: string[] = [];
  if (typeof msg.text === "string" && msg.text.trim()) {
    const clean = cleanUserTextChunk(msg.text);
    if (clean) out.push(clean);
  }
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block && typeof block === "object") {
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          const clean = cleanUserTextChunk(b.text);
          if (clean) out.push(clean);
        }
      }
    }
  }
  return out;
}

interface ConchToolRelayHit {
  agent: string;
  externalSessionId: string;
  messageId?: string;
  requestId?: string;
}

function extractConchRelayFromEvent(event: DshSessionEventLike): ConchToolRelayHit | null {
  const data = event.data;
  if (!data) return null;
  const toolName = String(data.toolName ?? data.name ?? data.tool ?? "").toLowerCase();
  const isRelayTool =
    toolName.includes("relay") ||
    toolName.includes("conch") ||
    toolName.includes("notify") ||
    event.type.includes("tool");
  if (!isRelayTool) return null;

  const args = (data.arguments ?? data.input ?? data.args ?? data) as Record<string, unknown>;
  const result = (data.result ?? data.output ?? {}) as Record<string, unknown>;

  const agent = typeof args.agent === "string" ? args.agent.trim().toLowerCase() : "";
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
  const args = (data.arguments ?? data.input ?? data.args ?? data) as Record<string, unknown>;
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

  async syncAllSessions(): Promise<BackfillResult> {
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
          // 标题批量读取失败时回退 sessionId，不阻断索引
        }
      }

      const archivedSet = new Set<string>(this.workspaceRegistry?.archivedSessionIds ?? []);
      const liveIds = new Set<string>(ids);

      let indexed = 0;
      let skippedOptOut = 0;

      for (const rec of sessions) {
        const sid = rec.header?.id;
        if (!sid) continue;
        const workspaceId = (rec.header.workspaceId || rec.header.cwd || "default").trim();
        const title = titles.get(sid) ?? sid;
        if (isInternalBackgroundSession(sid, title, workspaceId)) {
          liveIds.delete(sid);
          continue;
        }
        if (this.settingsStore.isOptOut(workspaceId)) {
          skippedOptOut++;
          continue;
        }
        const isArchived = archivedSet.has(sid);
        await this.indexSingleSession({
          header: rec.header,
          title,
          archived: isArchived,
          updatedAt: rec.updatedAt ?? rec.header.updatedAt ?? rec.header.createdAt ?? Date.now(),
        });
        indexed++;
      }

      this.store.syncArchivedSessions(archivedSet);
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
      this.store.setSyncState("dsh_sessions", {}, false, detail);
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
  }): Promise<void> {
    const sid = params.header.id;
    const workspaceId = (params.header.workspaceId || params.header.cwd || "default").trim();
    if (isInternalBackgroundSession(sid, params.title, workspaceId)) return;
    const settings = this.settingsStore.get();

    if (this.settingsStore.isOptOut(workspaceId)) {
      this.store.purgeWorkspaceData(workspaceId);
      return;
    }

    const existingSummary = this.store.getSessionSummaries([sid])[sid];
    const forkSeq = params.header.forkSeq ?? 0;
    const minSeq = Math.max(existingSummary?.capturedThroughSeq ?? 0, forkSeq);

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

    const incrementalTexts: string[] = [];
    const touchedFiles: string[] = [...(existingSummary?.files ?? [])];
    const conchRelayHits: ConchToolRelayHit[] = [];
    let maxSeq = minSeq;

    for (const ev of events ?? []) {
      const seq = ev.seq ?? 0;
      if (seq > maxSeq) maxSeq = seq;
      if (seq > 0 && seq <= minSeq) continue;

      if (ev.type === "user/message" || ev.type === "assistant/message" || ev.type === "message") {
        incrementalTexts.push(...extractTextFromEventData(ev.type, ev.data));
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

    // 3. 从发起会话工具调用提取精确 Conch relayed_to 边（confidence=1.0）
    if (conchRelayHits.length > 0) {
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
          metadata: { agent: hit.agent, externalSessionId: hit.externalSessionId },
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

    // 4. 规则实体提取（subagent/side 只保留标题与谱系边，不膨胀实体计数）
    const tagNames: string[] = [];
    let finalFiles = [...new Set(touchedFiles)].slice(0, 10);

    if (!isSubOrSide) {
      const { candidates, files } = extractRuleEntities(
        {
          sessionId: sid,
          workspaceId,
          title: params.title,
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

      if (entities.length > 0 || aliases.length > 0) {
        await this.store.applyMutations({ entities, aliases });
      }
      await this.store.replaceSessionEdges(sid, "rule", edges);
    }

    // 5. 写入私有摘要与 trigram FTS 语料
    const latestSnippet =
      incrementalTexts
        .slice(-3)
        .map((t) => t.replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .join(" · ")
        .slice(0, 180) ||
      existingSummary?.summary ||
      params.title;

    this.store.upsertSessionSummary({
      sessionId: sid,
      workspaceId,
      title: params.title,
      summary: latestSnippet,
      decision: existingSummary?.decision || latestSnippet.slice(0, 120),
      tagsText: tagNames.join(" ") || existingSummary?.tagsText || "",
      files: finalFiles,
      capturedThroughSeq: maxSeq,
      updatedAt: params.updatedAt,
    });
  }

  scheduleSessionRefresh(sessionHeader: DshSessionHeaderLike, titleHint?: string, delayMs = 1500): void {
    const sid = sessionHeader.id;
    if (!sid) return;
    const prev = this.pendingTimers.get(sid);
    if (prev) clearTimeout(prev);

    const timer = setTimeout(() => {
      this.pendingTimers.delete(sid);
      void (async () => {
        let title = titleHint || sid;
        if (!titleHint && this.sessionQuery?.readTitleSnapshots) {
          try {
            const obs = await this.sessionQuery.readTitleSnapshots([sid]);
            const hit = obs.find((o) => o.sessionId === sid && o.status === "fulfilled");
            if (hit?.value?.title?.title) title = hit.value.title.title;
          } catch {
            // Fallback to existing title or id
          }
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
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
  }
}
