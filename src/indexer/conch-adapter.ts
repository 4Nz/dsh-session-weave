import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { AliasRecord, EntityRecord, GraphEdge } from "../store/graph-store.js";
import type { SqliteGraphStore } from "../store/sqlite-store.js";
import type { WeaveSettingsStore } from "../services/settings-store.js";
import { canonicalizeAgentKey, redactSensitiveTokens } from "../shared/event-text.js";
import { deterministicEntityId, normalizeAlias } from "./entity-resolver.js";
import { isEphemeralWorkspacePath } from "./session-sync.js";

const MIN_SUPPORTED_USER_VERSION = 13;
const KNOWN_BREAKING_VERSIONS = new Set<number>([]);

const REQUIRED_COLUMNS: Record<string, string[]> = {
  relay_bridge: ["id", "agent", "external_session_id", "dsh_session_id", "muted"],
  relay_subscription: [
    "id",
    "agent",
    "external_session_id",
    "external_session_title",
    "external_cwd",
    "dsh_session_id",
    "status",
    "topic",
    "updated_at",
  ],
  relay_bridge_batch: ["id", "bridge_id", "dsh_session_id", "state", "created_at"],
  relay_targeted_notification: [
    "request_id",
    "agent",
    "external_session_id",
    "dsh_session_id",
    "state",
    "created_at",
  ],
};

export interface ConchSyncResult {
  ok: boolean;
  skipped?: boolean;
  userVersion?: number;
  syncedEntities: number;
  syncedEdges: number;
  markedSourceGone: number;
  detail: string;
}

/**
 * Conch 外部 SQLite 整表快照 Diff 适配器（v2.1 规范）：
 * - 强制 readOnly: true + busy_timeout=5000，禁 immutable=1（支持 WAL 最新读）
 * - 门禁：user_version >= 13 + 必需列检查 + 已知破坏性版本清单；不符时清晰返回降级原因
 * - 白名单：不读取 relay_message.content 与 relay_bridge_event.body
 * - 产出：external_session 结构中转实体（附 external_session_title/external_cwd）+ 时态 conch_route 边 + 历史 batch/targeted 边
 */
const FORMAL_AGENT_NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  agy: "Antigravity",
  antigravity: "Antigravity",
  hermes: "Hermes",
  doubao: "豆包",
  dsh: "DeepSeek Harness",
};

export function formalAgentDisplayName(agent: string): string {
  const key = agent.trim().toLowerCase();
  if (!key) return "External Agent";
  if (FORMAL_AGENT_NAMES[key]) return FORMAL_AGENT_NAMES[key];
  return key.charAt(0).toUpperCase() + key.slice(1);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONCH_DSH_TITLE_RE =
  /^(?:Claude|Codex|Antigravity|Hermes|豆包|大肥鱼|哈基米|OpenCode)-(.+?)(?:-(?:通知|订阅))?$/i;

function extractHumanTitleFromDshSessionTitle(dshTitle: string | undefined): string | null {
  if (!dshTitle) return null;
  const trimmed = dshTitle.trim();
  const m = trimmed.match(CONCH_DSH_TITLE_RE);
  if (!m?.[1]) return null;
  const candidate = m[1].trim();
  if (!candidate || UUID_RE.test(candidate)) return null;
  // 过滤截断 UUID 前缀（如 9906506d-412f...）
  if (/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(candidate)) return null;
  return candidate;
}

export class ConchSnapshotAdapter {
  private readonly conchDbPath: string;
  private readonly targetStore: SqliteGraphStore;
  private readonly settingsStore?: WeaveSettingsStore;
  private syncing: Promise<ConchSyncResult> | null = null;

  constructor(
    conchDbPath: string,
    targetStore: SqliteGraphStore,
    settingsStore?: WeaveSettingsStore,
  ) {
    this.conchDbPath = conchDbPath;
    this.targetStore = targetStore;
    this.settingsStore = settingsStore;
  }

  async syncOnce(opts?: { force?: boolean }): Promise<ConchSyncResult> {
    if (this.syncing) return this.syncing;
    const run = this.doSyncOnce(Boolean(opts?.force));
    this.syncing = run;
    try {
      return await run;
    } finally {
      if (this.syncing === run) this.syncing = null;
    }
  }

  private async doSyncOnce(force: boolean): Promise<ConchSyncResult> {
    if (!existsSync(this.conchDbPath)) {
      const detail = `Conch SQLite not found at ${this.conchDbPath}`;
      this.targetStore.setSyncState("conch_sqlite", {}, false, detail);
      return { ok: false, skipped: true, syncedEntities: 0, syncedEdges: 0, markedSourceGone: 0, detail };
    }

    let db: DatabaseSync | null = null;
    let inReadTx = false;
    try {
      db = new DatabaseSync(this.conchDbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 5000;");

      // 用短只读事务保证 WAL 下 6 张表读取来自同一个一致性快照
      db.exec("BEGIN DEFERRED");
      inReadTx = true;

      const uvRow = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
      const userVersion = uvRow?.user_version ?? 0;

      if (userVersion < MIN_SUPPORTED_USER_VERSION || KNOWN_BREAKING_VERSIONS.has(userVersion)) {
        const detail = `Unsupported Conch schema user_version=${userVersion} (expected >= ${MIN_SUPPORTED_USER_VERSION})`;
        this.targetStore.setSyncState("conch_sqlite", { userVersion }, false, detail);
        return { ok: false, userVersion, syncedEntities: 0, syncedEdges: 0, markedSourceGone: 0, detail };
      }

      // 必需列门禁检查
      const existingTables = new Set(
        (
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
            name: string;
          }>
        ).map((r) => r.name),
      );
      for (const [table, reqCols] of Object.entries(REQUIRED_COLUMNS)) {
        if (!existingTables.has(table)) {
          const detail = `Missing required Conch table: ${table}`;
          this.targetStore.setSyncState("conch_sqlite", { userVersion }, false, detail);
          return { ok: false, userVersion, syncedEntities: 0, syncedEdges: 0, markedSourceGone: 0, detail };
        }
        const actualCols = new Set(
          (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
            (c) => c.name,
          ),
        );
        const missing = reqCols.filter((c) => !actualCols.has(c));
        if (missing.length > 0) {
          const detail = `Conch table ${table} missing columns: ${missing.join(", ")}`;
          this.targetStore.setSyncState("conch_sqlite", { userVersion }, false, detail);
          return { ok: false, userVersion, syncedEntities: 0, syncedEdges: 0, markedSourceGone: 0, detail };
        }
      }

      // 轻量指纹短路：Conch 无任何变更时跳过写 graph.db（避免 60s 定时无谓写事务）
      const fpRow = db
        .prepare(`
          SELECT
            (SELECT COUNT(*) FROM relay_bridge) AS br_cnt,
            (SELECT COALESCE(GROUP_CONCAT(id || ':' || COALESCE(dsh_session_id, '') || ':' || muted), '')
             FROM (SELECT id, dsh_session_id, muted FROM relay_bridge ORDER BY id ASC)) AS br_sig,
            (SELECT COUNT(*) FROM relay_subscription) AS sub_cnt,
            (SELECT COALESCE(MAX(updated_at), 0) FROM relay_subscription) AS sub_max,
            (SELECT COUNT(*) FROM relay_bridge_batch) AS batch_cnt,
            (SELECT COALESCE(MAX(created_at), 0) FROM relay_bridge_batch) AS batch_max,
            (SELECT COUNT(*) FROM relay_targeted_notification) AS tn_cnt,
            (SELECT COALESCE(MAX(created_at), 0) FROM relay_targeted_notification) AS tn_max
        `)
        .get() as Record<string, unknown>;
      const maxSeqRow = existingTables.has("relay_bridge_event")
        ? (db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM relay_bridge_event").get() as { s: number })
        : { s: 0 };
      const optOutSig = (this.settingsStore?.get().optOutWorkspaces ?? []).join("|");
      const fingerprint = `${userVersion}|${maxSeqRow.s}|${fpRow.br_cnt}|${fpRow.br_sig}|${fpRow.sub_cnt}|${fpRow.sub_max}|${fpRow.batch_cnt}|${fpRow.batch_max}|${fpRow.tn_cnt}|${fpRow.tn_max}|${optOutSig}`;
      const prevSync = this.targetStore.getSyncState("conch_sqlite");
      if (!force && prevSync?.schemaOk && prevSync.cursor?.fingerprint === fingerprint) {
        db.exec("COMMIT");
        inReadTx = false;
        db.close();
        db = null;
        return {
          ok: true,
          skipped: true,
          userVersion,
          syncedEntities: 0,
          syncedEdges: 0,
          markedSourceGone: 0,
          detail: `Unchanged v${userVersion} (event seq=${maxSeqRow.s})`,
        };
      }

      // 短事务读取白名单列（不读 relay_message.content 与 relay_bridge_event.body），确定性排序防新旧互盖
      const bridges = db
        .prepare("SELECT id, agent, external_session_id, dsh_session_id, muted FROM relay_bridge ORDER BY id ASC")
        .all() as Array<{
        id: string;
        agent: string;
        external_session_id: string;
        dsh_session_id: string | null;
        muted: number;
      }>;

      const subscriptions = db
        .prepare(`
          SELECT id, agent, external_session_id, external_session_title, external_cwd,
                 dsh_session_id, status, topic, updated_at
          FROM relay_subscription
          ORDER BY updated_at ASC, CASE WHEN status = 'active' THEN 1 ELSE 0 END ASC, id ASC
        `)
        .all() as Array<{
        id: string;
        agent: string;
        external_session_id: string;
        external_session_title: string | null;
        external_cwd: string | null;
        dsh_session_id: string | null;
        status: string;
        topic: string | null;
        updated_at: number;
      }>;

      const batches = db
        .prepare(
          "SELECT id, bridge_id, dsh_session_id, state, created_at FROM relay_bridge_batch ORDER BY created_at ASC, id ASC",
        )
        .all() as Array<{
        id: string;
        bridge_id: string;
        dsh_session_id: string | null;
        state: string;
        created_at: number;
      }>;

      const targeted = db
        .prepare(`
          SELECT request_id, agent, external_session_id, dsh_session_id, state, created_at
          FROM relay_targeted_notification
          ORDER BY created_at ASC, request_id ASC
        `)
        .all() as Array<{
        request_id: string;
        agent: string;
        external_session_id: string;
        dsh_session_id: string | null;
        state: string;
        created_at: number;
      }>;

      const doubaoTitles = new Map<string, string>();
      if (existingTables.has("relay_doubao_session")) {
        try {
          const dRows = db
            .prepare("SELECT conversation_id, title FROM relay_doubao_session WHERE title IS NOT NULL")
            .all() as Array<{ conversation_id: string; title: string }>;
          for (const dr of dRows) {
            if (dr.conversation_id && dr.title?.trim()) {
              doubaoTitles.set(dr.conversation_id, redactSensitiveTokens(dr.title.trim()));
            }
          }
        } catch {
          // Optional table
        }
      }

      // 立即结束只读事务并释放连接，绝不长时间占用 WAL checkpoint
      db.exec("COMMIT");
      inReadTx = false;
      db.close();
      db = null;

      // 严守隐私排除名单：排除 opt_out / deleted 的 DSH 会话以及被排除/临时的 external_cwd
      const excludedDshIds = this.targetStore.getExcludedSessionIds();
      const isExcludedCwd = (cwd?: string | null): boolean => {
        if (!cwd?.trim()) return false;
        if (isEphemeralWorkspacePath(cwd)) return true;
        return Boolean(this.settingsStore?.isOptOut(cwd));
      };
      const isExcludedDshSession = (dshSid?: string | null): boolean => {
        if (!dshSid) return false;
        return excludedDshIds.has(dshSid);
      };

      const linkedDshIds = [
        ...new Set([
          ...bridges
            .map((b) => b.dsh_session_id)
            .filter((x): x is string => typeof x === "string" && x.length > 0 && !excludedDshIds.has(x)),
          ...subscriptions
            .map((s) => s.dsh_session_id)
            .filter((x): x is string => typeof x === "string" && x.length > 0 && !excludedDshIds.has(x)),
          ...targeted
            .map((t) => t.dsh_session_id)
            .filter((x): x is string => typeof x === "string" && x.length > 0 && !excludedDshIds.has(x)),
        ]),
      ];
      const dshSummaryMap = this.targetStore.getSessionSummaries(linkedDshIds);
      const inferredTitleByExt = new Map<string, string>();
      for (const br of bridges) {
        if (!br.dsh_session_id || isExcludedDshSession(br.dsh_session_id)) continue;
        const sum = dshSummaryMap[br.dsh_session_id];
        const parsed = extractHumanTitleFromDshSessionTitle(sum?.title);
        if (parsed) {
          const agentKey = canonicalizeAgentKey(br.agent);
          inferredTitleByExt.set(`${agentKey}:${br.external_session_id}`, redactSensitiveTokens(parsed));
        }
      }

      // 在内存中整理 external_session 实体、别名与有向边
      const now = Date.now();
      const entitiesMap = new Map<string, EntityRecord>();
      const aliasesMap = new Map<string, AliasRecord>();
      const edgesMap = new Map<string, GraphEdge>();
      const bridgeById = new Map(bridges.map((b) => [b.id, b]));
      const blockedExtKeys = new Set<string>();
      for (const sub of subscriptions) {
        if (isExcludedCwd(sub.external_cwd)) {
          blockedExtKeys.add(`${canonicalizeAgentKey(sub.agent)}:${sub.external_session_id}`);
        }
      }

      const ensureExternalEntity = (
        agent: string,
        extId: string,
        extra?: { title?: string | null; cwd?: string | null; topic?: string | null },
      ): string | null => {
        const agentNorm = canonicalizeAgentKey(agent);
        if (blockedExtKeys.has(`${agentNorm}:${extId}`) || isExcludedCwd(extra?.cwd)) return null;
        const agentDisplayName = formalAgentDisplayName(agentNorm);
        const aliasNorm = normalizeAlias(`${agentNorm}:${extId}`, "identifier");
        const entId = deterministicEntityId("", "identifier", aliasNorm);
        const existing = entitiesMap.get(entId);
        const rawSubTitle = extra?.title?.trim() ? redactSensitiveTokens(extra.title.trim()) : undefined;
        const validSubTitle =
          rawSubTitle && !UUID_RE.test(rawSubTitle) && !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(rawSubTitle)
            ? rawSubTitle
            : undefined;
        const doubaoTitle = agentNorm === "doubao" ? doubaoTitles.get(extId) : undefined;
        const inferredFromDsh = inferredTitleByExt.get(`${agentNorm}:${extId}`);
        const fallbackTitle = `会话 ${extId.slice(0, 8)}`;
        const hasNamedExisting =
          existing?.canonicalName && !existing.canonicalName.startsWith("会话 ");
        const title =
          validSubTitle ||
          doubaoTitle ||
          inferredFromDsh ||
          (hasNamedExisting ? existing!.canonicalName : undefined) ||
          fallbackTitle;
        const cleanTopic = extra?.topic?.trim() ? redactSensitiveTokens(extra.topic.trim()) : undefined;
        const meta: Record<string, unknown> = {
          ...(existing?.metadata ?? {}),
          agent: agentNorm,
          agentDisplayName,
          externalSessionId: extId,
          shortExternalId: extId.slice(0, 8),
        };
        if (validSubTitle || doubaoTitle || inferredFromDsh) {
          meta.externalSessionTitle = validSubTitle || doubaoTitle || inferredFromDsh;
        }
        if (extra?.cwd) meta.externalCwd = extra.cwd;
        if (cleanTopic) meta.topic = cleanTopic;

        entitiesMap.set(entId, {
          id: entId,
          kindFamily: "identifier",
          kind: "external_session",
          canonicalName: title,
          scopeKey: "",
          provenance: "conch",
          confidence: 0.95,
          metadata: meta,
          updatedAt: now,
        });
        aliasesMap.set(`id:${aliasNorm}`, {
          scopeKey: "",
          kindFamily: "identifier",
          aliasNorm,
          entityId: entId,
          rawAlias: `${agentNorm}:${extId}`,
          createdAt: now,
        });
        if (!title.startsWith("会话 ")) {
          const titleNorm = normalizeAlias(title, "identifier");
          if (titleNorm) {
            aliasesMap.set(`title:${titleNorm}`, {
              scopeKey: "",
              kindFamily: "identifier",
              aliasNorm: titleNorm,
              entityId: entId,
              rawAlias: title,
              createdAt: now,
            });
          }
        }
        return entId;
      };

      const addEdge = (edge: GraphEdge) => {
        const k = `${edge.srcType}|${edge.srcId}|${edge.relation}|${edge.dstType}|${edge.dstId}`;
        edgesMap.set(k, edge);
      };

      // 1) relay_subscription：先补充 external_session_title / external_cwd，再建 conch_subscription 边
      for (const sub of subscriptions) {
        if (isExcludedDshSession(sub.dsh_session_id)) continue;
        const entId = ensureExternalEntity(sub.agent, sub.external_session_id, {
          title: sub.external_session_title,
          cwd: sub.external_cwd,
          topic: sub.topic,
        });
        if (!entId) continue;
        if (sub.dsh_session_id) {
          addEdge({
            id: `conch:sub:${sub.id}`,
            srcType: "session",
            srcId: sub.dsh_session_id,
            dstType: "entity",
            dstId: entId,
            relation: "conch_subscription",
            provenance: "conch",
            confidence: sub.status === "active" ? 0.95 : 0.75,
            metadata: {
              status: sub.status,
              topic: sub.topic ? redactSensitiveTokens(sub.topic) : "",
            },
            updatedAt: sub.updated_at || now,
          });
        }
      }

      // 2) relay_bridge：时态路由边（现状指针，confidence 略低于精确事件边）
      const activeRouteKeys = new Set<string>();
      for (const br of bridges) {
        if (isExcludedDshSession(br.dsh_session_id)) continue;
        const entId = ensureExternalEntity(br.agent, br.external_session_id);
        if (!entId) continue;
        if (br.dsh_session_id) {
          const edge: GraphEdge = {
            id: `conch:route:${br.id}:${br.dsh_session_id}`,
            srcType: "session",
            srcId: br.dsh_session_id,
            dstType: "entity",
            dstId: entId,
            relation: "conch_route",
            provenance: "conch",
            confidence: 0.72,
            validFrom: now,
            validTo: null,
            metadata: { bridgeId: br.id, muted: br.muted === 1 },
            updatedAt: now,
          };
          addEdge(edge);
          activeRouteKeys.add(`${br.dsh_session_id}|${entId}`);
        }
      }

      // 3) relay_bridge_batch：历史投递归属证据（解决 bridge 改绑后找不到旧接收会话的问题）
      for (const batch of batches) {
        if (!batch.dsh_session_id || isExcludedDshSession(batch.dsh_session_id)) continue;
        const br = bridgeById.get(batch.bridge_id);
        if (!br) continue;
        const entId = ensureExternalEntity(br.agent, br.external_session_id);
        if (!entId) continue;
        addEdge({
          id: `conch:batch:${batch.dsh_session_id}:${entId}`,
          srcType: "session",
          srcId: batch.dsh_session_id,
          dstType: "entity",
          dstId: entId,
          relation: "conch_notified",
          provenance: "conch",
          confidence: 0.9,
          metadata: { lastBatchId: batch.id, state: batch.state },
          updatedAt: batch.created_at || now,
        });
      }

      // 4) relay_targeted_notification：定向通知精确归属
      for (const tn of targeted) {
        if (!tn.dsh_session_id || isExcludedDshSession(tn.dsh_session_id)) continue;
        const entId = ensureExternalEntity(tn.agent, tn.external_session_id);
        if (!entId) continue;
        addEdge({
          id: `conch:targeted:${tn.dsh_session_id}:${entId}`,
          srcType: "session",
          srcId: tn.dsh_session_id,
          dstType: "entity",
          dstId: entId,
          relation: "conch_targeted",
          provenance: "conch",
          confidence: 0.96,
          metadata: { requestId: tn.request_id, state: tn.state },
          updatedAt: tn.created_at || now,
        });
      }

      // 写回目标 graph.db（同时对旧的已改绑 conch_route 打 valid_to 时态结束标记）
      const entities = [...entitiesMap.values()];
      const aliases = [...aliasesMap.values()];
      const edges = [...edgesMap.values()];
      await this.targetStore.applyMutations({ entities, aliases, edges });

      // 标记已失效/被清理的旧 Conch 路由边（保留历史事实，不物理删除）
      const markedSourceGone = await this.markStaleConchRoutes(activeRouteKeys, now);

      const detail = `Synced v${userVersion}: ${entities.length} external sessions, ${edges.length} edges (event seq=${maxSeqRow.s})`;
      this.targetStore.setSyncState(
        "conch_sqlite",
        { userVersion, maxEventSeq: maxSeqRow.s, bridgeCount: bridges.length, fingerprint },
        true,
        detail,
      );

      return {
        ok: true,
        userVersion,
        syncedEntities: entities.length,
        syncedEdges: edges.length,
        markedSourceGone,
        detail,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      try {
        this.targetStore.setSyncState("conch_sqlite", {}, false, detail);
      } catch {
        // Ignore if store closed during teardown
      }
      return { ok: false, syncedEntities: 0, syncedEdges: 0, markedSourceGone: 0, detail };
    } finally {
      if (db) {
        if (inReadTx) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Ignore rollback error
          }
        }
        try {
          db.close();
        } catch {
          // Ignore close error
        }
      }
    }
  }

  private async markStaleConchRoutes(activeRouteKeys: Set<string>, now: number): Promise<number> {
    const activeRoutes = this.targetStore.listActiveConchRoutes();
    const staleEdges: GraphEdge[] = [];
    for (const edge of activeRoutes) {
      const key = `${edge.srcId}|${edge.dstId}`;
      if (!activeRouteKeys.has(key)) {
        staleEdges.push({
          ...edge,
          sourceGone: true,
          validTo: now,
          updatedAt: now,
        });
      }
    }
    if (staleEdges.length > 0) {
      await this.targetStore.applyMutations({ edges: staleEdges });
    }
    return staleEdges.length;
  }
}
