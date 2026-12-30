import type { DatabaseSync } from "node:sqlite";
import type {
  AliasRecord,
  EntityRecord,
  GraphEdge,
  KindFamily,
  SessionTopologyNode,
} from "../graph-store.js";

export interface SessionSummaryRecord {
  sessionId: string;
  workspaceId: string;
  title: string;
  summary: string;
  decision: string;
  tagsText?: string;
  files?: string[];
  capturedThroughSeq?: number;
  userTurns?: number;
  assistantTurns?: number;
  eventCount?: number;
  updatedAt: number;
  indexedAt?: number;
  summarySource?: "llm" | "rule";
  archived?: boolean;
}

export type CleanupBatchSource = "auto" | "manual" | "dry_run_apply";

export interface CleanupBatchItemRecord {
  batchId: string;
  sessionId: string;
  workspaceId: string;
  titleSnapshot: string;
  matchedRules: string[];
  modelVerdict: string;
  modelReason: string;
  status: "applied" | "restored" | "failed";
  errorDetail: string;
  updatedAt: number;
}

export interface CleanupBatchRecord {
  id: string;
  source: CleanupBatchSource;
  archivedCount: number;
  failedCount: number;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  createdAt: number;
  restoredAt: number | null;
  items: CleanupBatchItemRecord[];
}

export interface CleanupDismissalRecord {
  sessionId: string;
  title: string;
  workspaceId: string;
  reason: string;
  createdAt: number;
}

export interface CleanupReviewCacheEntry {
  sessionId: string;
  sessionUpdatedAt: number;
  verdict: "KEEP" | "ARCHIVE";
  reason: string;
  modelId: string;
  reviewedAt: number;
  expiresAt: number;
}

export interface CleanupSessionFact {
  sessionId: string;
  workspaceId: string;
  cwd: string;
  origin: string;
  updatedAt: number;
  title: string;
  summary: string;
  decision: string;
  hasLlmSummary: boolean;
  llmDecision: string;
  files: string[];
  capturedThroughSeq: number;
  userTurns: number;
  assistantTurns: number;
  eventCount: number;
  tags: Array<{ entityId: string; name: string; kind: string; manual: boolean; pinned: boolean }>;
  hasManualOrPinnedCuration: boolean;
  hasActiveLineageChild: boolean;
  hasActiveConchRoute: boolean;
  hasAnyConchEdge: boolean;
  allConchEnded: boolean;
  referencedByActiveSession: boolean;
  dismissed: boolean;
}

export interface LlmSummaryCacheEntry {
  sessionId: string;
  throughSeq: number;
  modelId: string;
  summary: string;
  decision: string;
  summarizedAt: number;
}

export interface LocalTextHit {
  sessionId: string;
  workspaceId: string;
  archived?: boolean;
  title: string;
  summary: string;
  decision: string;
  tagsText: string;
  files: string[];
  updatedAt: number;
  matchSource: "like" | "trigram" | "alias";
}

export interface SessionMetaRecord {
  sessionId: string;
  workspaceId: string;
  cwd: string;
  origin: string;
  archived: boolean;
  deleted: boolean;
  optOut: boolean;
  updatedAt: number;
}

export interface SessionSyncSnapshotRow {
  sessionId: string;
  workspaceId: string;
  archived: boolean;
  deleted: boolean;
  optOut: boolean;
  updatedAt: number;
  title: string;
  capturedThroughSeq: number;
}

/**
 * 内部事务与核心原语上下文（供 src/store/sqlite/* 子模块共享，不对外暴露）
 */
export interface SqliteStoreRuntime {
  readonly schemaVersion: number;
  getDb(): DatabaseSync;
  withTx<T>(fn: (db: DatabaseSync) => T): T;
  recomputeEntityWsStatsInTx(db: DatabaseSync, force?: boolean): void;
  upsertSessionsInTx(db: DatabaseSync, sessions: SessionTopologyNode[]): void;
  upsertEntitiesInTx(db: DatabaseSync, entities: EntityRecord[]): void;
  upsertAliasesInTx(db: DatabaseSync, aliases: AliasRecord[]): void;
  upsertEdgesInTx(db: DatabaseSync, edges: GraphEdge[]): void;
  resolveAlias(scopeKey: string, kindFamily: KindFamily, aliasNorm: string): Promise<string | null>;
  enforceFilePermissions(): void;
}
