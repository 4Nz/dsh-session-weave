import type { EdgeKey } from "../store/graph-store.js";

/**
 * 有限整数裁剪：严防 NaN / Infinity / 负数（如 SQLite LIMIT -1）绕过上限
 */
export function clampInt(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const num = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(num)) return fallback;
  const floored = Math.floor(num);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

/**
 * 校验客户端传入的 EdgeKey 结构，防止 undefined / 非法类型污染 user_curation_log
 */
export function parseValidEdgeKey(raw: unknown): EdgeKey | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.srcType !== "session" && r.srcType !== "entity") return null;
  if (r.dstType !== "session" && r.dstType !== "entity") return null;
  if (typeof r.srcId !== "string" || !r.srcId.trim() || r.srcId.length > 256) return null;
  if (typeof r.dstId !== "string" || !r.dstId.trim() || r.dstId.length > 256) return null;
  if (typeof r.relation !== "string" || !r.relation.trim() || r.relation.length > 128) return null;
  return {
    srcType: r.srcType,
    srcId: r.srcId.trim(),
    relation: r.relation.trim(),
    dstType: r.dstType,
    dstId: r.dstId.trim(),
  };
}

export interface WeaveRpcResult<T = unknown> {
  ok: boolean;
  value?: T;
  error?: { code: string; message: string };
}

export interface StagedSessionRefDto {
  sessionId: string;
  label: string;
  workspaceName?: string;
  mode?: "summary" | "full";
}

export interface HoverMetaItemDto {
  summary: string;
  decision?: string;
  summarySource?: "llm" | "rule";
  tags: string[];
  tagItems?: Array<{ name: string; kind: string }>;
  agents?: string[];
  agentKeys?: Array<{ agent: string; displayName: string }>;
  file?: string;
  gitBranch?: string;
  gitWorktree?: string;
}

export interface SearchHitDto {
  sessionId: string;
  workspaceId: string;
  archived?: boolean;
  title: string;
  summary: string;
  decision?: string;
  tags: Array<{ id: string; kind?: string; canonicalName: string }>;
  updatedAt: number;
}

export interface SubgraphReasonDto {
  relation: string;
  viaEntity?: string;
  provenance?: string;
  confidence?: number;
}

export interface SubgraphNodeDto {
  sessionId: string;
  workspaceId: string;
  archived?: boolean;
  hop: number;
  score: number;
  updatedAt: number;
  reasons: SubgraphReasonDto[];
}

export interface SubgraphEntityDto {
  id: string;
  kind: string;
  canonicalName: string;
  sessionCount: number;
  metadata?: Record<string, unknown>;
}

export interface SubgraphEdgeDto {
  id: string;
  srcType: "session" | "entity";
  srcId: string;
  dstType: "session" | "entity";
  dstId: string;
  relation: string;
  provenance: string;
  confidence: number;
  pinned?: boolean;
}

export interface OverviewPayloadDto {
  hubs: Array<{
    id: string;
    kind: "entity" | "external_session" | "agent";
    label: string;
    sublabel: string;
    sessionCount: number;
    metadata?: Record<string, unknown>;
  }>;
  sessions: Array<{
    sessionId: string;
    workspaceId: string;
    archived?: boolean;
    title: string;
    summary: string;
    decision: string;
    summarySource?: "llm" | "rule";
    files: string[];
    updatedAt: number;
  }>;
  links: Array<{
    fromId: string;
    toId: string;
    relation: string;
    provenance: string;
    confidence: number;
    pinned: boolean;
  }>;
  totalAvailableSessions?: number;
}

export interface SummaryViewDto {
  title: string;
  summary: string;
  decision?: string;
  summarySource?: "llm" | "rule";
  files?: string[];
  archived?: boolean;
}

export interface TopEntityViewDto {
  id: string;
  kind: string;
  canonicalName: string;
  sessionCount: number;
  manual?: boolean;
}

export interface SessionDetailLinkDto {
  label: string;
  url: string;
  kind: "repo" | "doc" | "url";
}

export interface SessionDetailIdentifierDto {
  label: string;
  kind: "table" | "api" | "issue" | "commit";
}

export interface SessionDetailLineageDto {
  sessionId: string;
  title: string;
  relation: string;
  direction: "parent" | "child";
  archived: boolean;
}

export interface SessionDetailAgentDto {
  entityId: string;
  agent: string;
  displayName: string;
  title: string;
  externalSessionId?: string;
}

export interface SessionDetailGitDto {
  branch?: string;
  branches: string[];
  worktree?: string;
  worktreePath?: string;
  isWorktree: boolean;
}

export interface SessionDetailDto {
  sessionId: string;
  workspaceId: string;
  title: string;
  summary: string;
  decision: string;
  summarySource: "llm" | "rule";
  updatedAt: number;
  archived: boolean;
  tags: Array<{ entityId: string; name: string; kind: string; manual: boolean }>;
  files: string[];
  links: SessionDetailLinkDto[];
  identifiers: SessionDetailIdentifierDto[];
  agents: SessionDetailAgentDto[];
  lineage: SessionDetailLineageDto[];
  git?: SessionDetailGitDto;
}

export interface WorkspaceViewDto {
  workspaceId: string;
  displayName?: string;
  sessionCount: number;
  optOut: boolean;
}

export interface AgentViewDto {
  agent: string;
  displayName: string;
  linkedDshSessionCount: number;
}

export interface HealthPayloadDto {
  store: { ok: boolean; latencyMs: number; detail?: string };
  stats: {
    sessions: number;
    activeSessions: number;
    archivedSessions: number;
    entities: number;
    externalSessions: number;
    edges: number;
    pinnedEdges: number;
    suppressedEdges: number;
    curationOps: number;
  };
  backend: { backendId: string; displayName: string; isCustomProvider: boolean };
  conch: { schemaOk: boolean; detail: string; lastSyncedAt: number } | null;
  llm?: {
    available: boolean;
    model?: string;
    cachedSummaries: number;
    eligibleSessions?: number;
    pendingIdleCount?: number;
  };
  defaultMaxReferences?: number;
  defaultMaxHops?: 1 | 2;
}

export interface CleanupRuleSettingDto {
  enabled: boolean;
  idleDays: number;
}

export interface CleanupSettingsDto {
  enabled: boolean;
  intervalHours: 6 | 12 | 24;
  protectRecentDays: number;
  keepKeywords: string[];
  matchKeywordsInTitle: boolean;
  emptyDirectArchive: boolean;
  rules: {
    emptySession: CleanupRuleSettingDto;
    shortNoOutput: CleanupRuleSettingDto;
    endedNotification: CleanupRuleSettingDto;
    staleOrphan: CleanupRuleSettingDto;
  };
  reviewCooldownDays: number;
  maxReviewPerRun: number;
  maxArchivePerRun: number;
}

export interface CleanupTokenUsageDto {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface CleanupPreviewItemDto {
  sessionId: string;
  workspaceId: string;
  title: string;
  summary: string;
  tags: string[];
  idleDays: number;
  matchedRules: string[];
  verdict: "direct" | "ARCHIVE" | "KEEP" | "SKIP";
  reason: string;
  fromCooldownCache?: boolean;
}

export interface CleanupRunResultDto {
  runId: string;
  dryRun: boolean;
  source: "auto" | "manual" | "dry_run_apply";
  startedAt: number;
  finishedAt: number;
  modelId: string;
  usage: CleanupTokenUsageDto;
  scannedCount: number;
  protectedCount: number;
  protectedBreakdown: Record<string, number>;
  preliminaryCount: number;
  cooldownSkippedCount: number;
  toArchive: CleanupPreviewItemDto[];
  keptByModel: CleanupPreviewItemDto[];
  archivedIds: string[];
  failed: Array<{ sessionId: string; reason: string }>;
  batchId?: string;
  error?: string;
  failClosedReason?: string;
}

export interface CleanupStatusPayloadDto {
  running: boolean;
  phase: "idle" | "scanning" | "reviewing" | "archiving";
  dryRun: boolean;
  startedAt: number;
  done: number;
  total: number;
  modelId?: string;
  modelAvailable: boolean;
  canArchive: boolean;
  nextAutoRunAt: number | null;
  lastRun: CleanupRunResultDto | null;
  lastError: string | null;
}

export interface CleanupBatchItemDto {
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

export interface CleanupBatchDto {
  id: string;
  source: "auto" | "manual" | "dry_run_apply";
  archivedCount: number;
  failedCount: number;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  createdAt: number;
  restoredAt: number | null;
  items: CleanupBatchItemDto[];
}

export interface CleanupDismissalDto {
  sessionId: string;
  title: string;
  workspaceId: string;
  reason: string;
  createdAt: number;
}

export interface SettingsPayloadDto {
  enableConchSync: boolean;
  enableL2Identifiers: boolean;
  enableLlmSummary: boolean;
  llmSummaryTurns: number;
  llmIdleDelaySec: number;
  llmSweepIntervalMin: number;
  showSidebarTags: boolean;
  showHoverSummary: boolean;
  showWorkspaceRunning: boolean;
  customKeywords: string[];
  optOutWorkspaces: string[];
  defaultMaxHops: 1 | 2;
  maxReferencesOverride: number | null;
  cleanup: CleanupSettingsDto;
}
