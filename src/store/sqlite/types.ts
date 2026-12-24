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
  updatedAt: number;
  indexedAt?: number;
  summarySource?: "llm" | "rule";
  archived?: boolean;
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
