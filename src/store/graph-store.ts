export type KindFamily = "identifier" | "natural";

export type EntityKind =
  | "concept"
  | "service"
  | "feature"
  | "topic"
  | "file"
  | "table"
  | "doc"
  | "external_session";

export type Provenance = "native-lineage" | "conch" | "rule" | "llm" | "manual";

export type SessionOrigin =
  | "root"
  | "fork"
  | "subagent"
  | "side"
  | "rewind"
  | "conch_notification";

export interface SessionTopologyNode {
  sessionId: string;
  workspaceId: string;
  cwd?: string;
  origin?: SessionOrigin;
  archived?: boolean;
  deleted?: boolean;
  optOut?: boolean;
  updatedAt: number;
}

export interface EntityRecord {
  id: string;
  kindFamily: KindFamily;
  kind: EntityKind;
  canonicalName: string;
  scopeKey: string; // "" for global, otherwise workspaceId
  provenance: Provenance;
  confidence: number;
  status?: "active" | "merged" | "muted";
  mergedIntoId?: string | null;
  metadata?: Record<string, unknown>;
  createdAt?: number;
  updatedAt: number;
}

export interface AliasRecord {
  scopeKey: string;
  kindFamily: KindFamily;
  aliasNorm: string;
  entityId: string;
  rawAlias: string;
  createdAt?: number;
}

export interface GraphEdge {
  id: string;
  srcType: "session" | "entity";
  srcId: string;
  dstType: "session" | "entity";
  dstId: string;
  relation: string;
  provenance: Provenance;
  confidence: number;
  pinned?: boolean;
  suppressed?: boolean;
  sourceGone?: boolean;
  validFrom?: number | null;
  validTo?: number | null;
  metadata?: Record<string, unknown>;
  updatedAt: number;
}

export interface EdgeKey {
  srcType: "session" | "entity";
  srcId: string;
  relation: string;
  dstType: "session" | "entity";
  dstId: string;
}

export interface GraphMutationBatch {
  sessions?: SessionTopologyNode[];
  entities?: EntityRecord[];
  aliases?: AliasRecord[];
  edges?: GraphEdge[];
}

export interface HubPolicy {
  maxRatio: number; // default 0.6
  minSupport: number; // default 5
  minWorkspaceSessions: number; // default 10
  entityFanoutLimit: number; // default 8
  conchFanoutLimit: number; // default 15
}

export const DEFAULT_HUB_POLICY: HubPolicy = {
  maxRatio: 0.6,
  minSupport: 5,
  minWorkspaceSessions: 10,
  entityFanoutLimit: 8,
  conchFanoutLimit: 15,
};

export interface SubgraphQuery {
  seedSessionIds: string[];
  workspaceId: string;
  maxHops: 1 | 2;
  includeArchived?: boolean;
  crossWorkspace?: boolean;
  allowedRelations?: string[];
  allowedEntityKinds?: EntityKind[];
  agentFilter?: string;
  hubPolicy?: Partial<HubPolicy>;
  limit?: number;
  includeReasons?: boolean;
}

export interface GraphReason {
  relation: string;
  viaEntity?: string;
  provenance: string;
  confidence: number;
}

export interface SubgraphNodeHit {
  sessionId: string;
  workspaceId: string;
  archived?: boolean;
  hop: number;
  score: number;
  updatedAt: number;
  reasons: GraphReason[];
}

export interface EntitySummary {
  id: string;
  kindFamily: KindFamily;
  kind: EntityKind;
  canonicalName: string;
  scopeKey: string;
  sessionCount: number;
  pinned?: boolean;
  manual?: boolean;
  metadata?: Record<string, unknown>;
}

export interface SubgraphResult {
  nodes: SubgraphNodeHit[];
  entities: EntitySummary[];
  edges: GraphEdge[];
  truncated: boolean;
}

export interface CurationOp {
  seq?: number;
  opType:
    | "merge"
    | "unmerge"
    | "pin"
    | "unpin"
    | "suppress_edge"
    | "restore_edge"
    | "mute_entity"
    | "add_alias"
    | "dismiss_suggestion"
    | "add_session_tag"
    | "remove_session_tag"
    | "dismiss_cleanup"
    | "undismiss_cleanup";
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface GraphSnapshotChunk {
  formatVersion: 1;
  kind: "sessions" | "entities" | "aliases" | "edges" | "curation_log";
  items: unknown[];
}

export interface SignedGraphSnapshot {
  formatVersion: 1;
  schemaVersion: number;
  exportedAt: number;
  checksumSha256: string;
  chunks: GraphSnapshotChunk[];
}

export interface StoreStats {
  sessions: number;
  activeSessions: number;
  archivedSessions: number;
  optOutWorkspaces: number;
  entities: number;
  externalSessions: number;
  edges: number;
  pinnedEdges: number;
  suppressedEdges: number;
  curationOps: number;
}

export interface WorkspaceSummary {
  workspaceId: string;
  sessionCount: number;
  archivedCount: number;
  optOut: boolean;
  lastUpdatedAt: number;
}

export interface AgentSummary {
  agent: string;
  displayName: string;
  externalSessionCount: number;
  linkedDshSessionCount: number;
}

export interface GraphStore {
  readonly schemaVersion: number;
  init(): Promise<void>;
  healthCheck(): Promise<{ ok: boolean; latencyMs: number; detail?: string }>;

  applyMutations(batch: GraphMutationBatch, opts?: { idempotencyKey?: string }): Promise<void>;
  upsertSessions(sessions: SessionTopologyNode[]): Promise<void>;
  replaceSessionEdges(sessionId: string, provenance: Provenance, edges: GraphEdge[]): Promise<void>;

  mergeEntities(sourceId: string, targetId: string, opts?: { recordCuration?: boolean }): Promise<void>;
  unmergeEntity(entityId: string, opts?: { recordCuration?: boolean }): Promise<void>;
  suppressEdge(edgeKey: EdgeKey, opts?: { recordCuration?: boolean }): Promise<void>;
  restoreEdge(edgeKey: EdgeKey, opts?: { recordCuration?: boolean }): Promise<void>;
  pinEdge(edgeKey: EdgeKey, pinned: boolean, opts?: { recordCuration?: boolean }): Promise<void>;
  muteEntity(entityId: string, muted: boolean, opts?: { recordCuration?: boolean }): Promise<void>;

  resolveAlias(scopeKey: string, kindFamily: KindFamily, aliasNorm: string): Promise<string | null>;
  getSessionsByEntityIds(
    entityIds: string[],
    opts?: { workspaceId?: string; includeArchived?: boolean; limit?: number },
  ): Promise<string[]>;
  getSessionEntities(sessionIds: string[], opts?: { limitPerSession?: number }): Promise<Record<string, EntitySummary[]>>;
  listWorkspaceTopEntities(workspaceId: string | null, limit: number): Promise<EntitySummary[]>;
  querySubgraph(query: SubgraphQuery): Promise<SubgraphResult>;

  exportSnapshot(): AsyncIterable<GraphSnapshotChunk>;
  importSnapshot(stream: AsyncIterable<GraphSnapshotChunk>): Promise<void>;
  close(): Promise<void>;
}

export interface GraphStoreProvider {
  readonly apiVersion: 1;
  readonly backendId: string;
  readonly displayName: string;
  readonly capabilities: {
    maxHops: number;
    atomicBatch: boolean;
    vectorSearch: boolean;
  };
  createStore(options: Record<string, unknown>): Promise<GraphStore>;
}
