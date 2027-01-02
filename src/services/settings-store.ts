import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { normalizeWorkspacePath } from "../shared/event-text.js";

export interface CleanupRuleSetting {
  enabled: boolean;
  idleDays: number;
}

export interface WeaveCleanupSettings {
  enabled: boolean;
  intervalHours: 6 | 12 | 24;
  protectRecentDays: number;
  keepKeywords: string[];
  matchKeywordsInTitle: boolean;
  emptyDirectArchive: boolean;
  rules: {
    emptySession: CleanupRuleSetting;
    shortNoOutput: CleanupRuleSetting;
    endedNotification: CleanupRuleSetting;
    staleOrphan: CleanupRuleSetting;
  };
  reviewCooldownDays: number;
  maxReviewPerRun: number;
  maxArchivePerRun: number;
}

export const DEFAULT_CLEANUP_SETTINGS: WeaveCleanupSettings = {
  enabled: false,
  intervalHours: 24,
  protectRecentDays: 7,
  keepKeywords: [],
  matchKeywordsInTitle: true,
  emptyDirectArchive: true,
  rules: {
    emptySession: { enabled: true, idleDays: 3 },
    shortNoOutput: { enabled: true, idleDays: 7 },
    endedNotification: { enabled: true, idleDays: 7 },
    staleOrphan: { enabled: true, idleDays: 30 },
  },
  reviewCooldownDays: 14,
  maxReviewPerRun: 50,
  maxArchivePerRun: 30,
};

export interface WeaveSettings {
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
  cleanup: WeaveCleanupSettings;
}

export const DEFAULT_WEAVE_SETTINGS: WeaveSettings = {
  enableConchSync: true,
  enableL2Identifiers: false,
  enableLlmSummary: true,
  llmSummaryTurns: 5,
  llmIdleDelaySec: 180,
  llmSweepIntervalMin: 15,
  showSidebarTags: true,
  showHoverSummary: true,
  showWorkspaceRunning: true,
  customKeywords: [],
  optOutWorkspaces: [],
  defaultMaxHops: 1,
  maxReferencesOverride: null,
  cleanup: {
    ...DEFAULT_CLEANUP_SETTINGS,
    keepKeywords: [],
    rules: {
      emptySession: { ...DEFAULT_CLEANUP_SETTINGS.rules.emptySession },
      shortNoOutput: { ...DEFAULT_CLEANUP_SETTINGS.rules.shortNoOutput },
      endedNotification: { ...DEFAULT_CLEANUP_SETTINGS.rules.endedNotification },
      staleOrphan: { ...DEFAULT_CLEANUP_SETTINGS.rules.staleOrphan },
    },
  },
};

function sanitizeStringList(input: unknown, maxLen = 64, maxItems = 100): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim().slice(0, maxLen);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeWorkspaceList(input: unknown, maxLen = 1024, maxItems = 200): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") continue;
    const clean = normalizeWorkspacePath(raw).slice(0, maxLen);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeRuleSetting(
  raw: unknown,
  base: CleanupRuleSetting,
  minDays: number,
  maxDays: number,
): CleanupRuleSetting {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : base.enabled;
  const idleDays =
    typeof obj.idleDays === "number" &&
    Number.isInteger(obj.idleDays) &&
    obj.idleDays >= minDays &&
    obj.idleDays <= maxDays
      ? obj.idleDays
      : base.idleDays;
  return { enabled, idleDays };
}

export function normalizeCleanupSettings(
  raw: unknown,
  base: WeaveCleanupSettings = DEFAULT_CLEANUP_SETTINGS,
): WeaveCleanupSettings {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawRules = r.rules && typeof r.rules === "object" ? (r.rules as Record<string, unknown>) : {};
  const intervalHours: 6 | 12 | 24 =
    r.intervalHours === 6 || r.intervalHours === 12 || r.intervalHours === 24
      ? r.intervalHours
      : base.intervalHours;
  const protectRecentDays =
    typeof r.protectRecentDays === "number" &&
    Number.isInteger(r.protectRecentDays) &&
    r.protectRecentDays >= 1 &&
    r.protectRecentDays <= 365
      ? r.protectRecentDays
      : base.protectRecentDays;
  const reviewCooldownDays =
    typeof r.reviewCooldownDays === "number" &&
    Number.isInteger(r.reviewCooldownDays) &&
    r.reviewCooldownDays >= 1 &&
    r.reviewCooldownDays <= 365
      ? r.reviewCooldownDays
      : base.reviewCooldownDays;
  const maxReviewPerRun =
    typeof r.maxReviewPerRun === "number" &&
    Number.isInteger(r.maxReviewPerRun) &&
    r.maxReviewPerRun >= 1 &&
    r.maxReviewPerRun <= 200
      ? r.maxReviewPerRun
      : base.maxReviewPerRun;
  const maxArchivePerRun =
    typeof r.maxArchivePerRun === "number" &&
    Number.isInteger(r.maxArchivePerRun) &&
    r.maxArchivePerRun >= 1 &&
    r.maxArchivePerRun <= 200
      ? r.maxArchivePerRun
      : base.maxArchivePerRun;

  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : base.enabled,
    intervalHours,
    protectRecentDays,
    keepKeywords:
      r.keepKeywords !== undefined
        ? sanitizeStringList(r.keepKeywords, 48, 100)
        : [...base.keepKeywords],
    matchKeywordsInTitle:
      typeof r.matchKeywordsInTitle === "boolean"
        ? r.matchKeywordsInTitle
        : base.matchKeywordsInTitle,
    emptyDirectArchive:
      typeof r.emptyDirectArchive === "boolean" ? r.emptyDirectArchive : base.emptyDirectArchive,
    rules: {
      emptySession: sanitizeRuleSetting(rawRules.emptySession, base.rules.emptySession, 1, 365),
      shortNoOutput: sanitizeRuleSetting(rawRules.shortNoOutput, base.rules.shortNoOutput, 1, 365),
      endedNotification: sanitizeRuleSetting(
        rawRules.endedNotification,
        base.rules.endedNotification,
        1,
        365,
      ),
      staleOrphan: sanitizeRuleSetting(rawRules.staleOrphan, base.rules.staleOrphan, 1, 730),
    },
    reviewCooldownDays,
    maxReviewPerRun,
    maxArchivePerRun,
  };
}

export function normalizeWeaveSettings(
  raw: Partial<Record<keyof WeaveSettings, unknown>> | null | undefined,
  base: WeaveSettings = DEFAULT_WEAVE_SETTINGS,
): WeaveSettings {
  const r = raw ?? {};
  const maxRef =
    r.maxReferencesOverride === null
      ? null
      : typeof r.maxReferencesOverride === "number" &&
          Number.isInteger(r.maxReferencesOverride) &&
          r.maxReferencesOverride >= 1 &&
          r.maxReferencesOverride <= 20
        ? r.maxReferencesOverride
        : base.maxReferencesOverride;

  return {
    enableConchSync:
      typeof r.enableConchSync === "boolean" ? r.enableConchSync : base.enableConchSync,
    enableL2Identifiers:
      typeof r.enableL2Identifiers === "boolean" ? r.enableL2Identifiers : base.enableL2Identifiers,
    enableLlmSummary:
      typeof r.enableLlmSummary === "boolean" ? r.enableLlmSummary : base.enableLlmSummary,
    llmSummaryTurns:
      typeof r.llmSummaryTurns === "number" &&
      Number.isInteger(r.llmSummaryTurns) &&
      r.llmSummaryTurns >= 1 &&
      r.llmSummaryTurns <= 12
        ? r.llmSummaryTurns
        : base.llmSummaryTurns,
    llmIdleDelaySec:
      typeof r.llmIdleDelaySec === "number" &&
      Number.isInteger(r.llmIdleDelaySec) &&
      r.llmIdleDelaySec >= 15 &&
      r.llmIdleDelaySec <= 3600
        ? r.llmIdleDelaySec
        : base.llmIdleDelaySec,
    llmSweepIntervalMin:
      typeof r.llmSweepIntervalMin === "number" &&
      Number.isInteger(r.llmSweepIntervalMin) &&
      r.llmSweepIntervalMin >= 0 &&
      r.llmSweepIntervalMin <= 1440
        ? r.llmSweepIntervalMin
        : base.llmSweepIntervalMin,
    showSidebarTags:
      typeof r.showSidebarTags === "boolean" ? r.showSidebarTags : base.showSidebarTags,
    showHoverSummary:
      typeof r.showHoverSummary === "boolean" ? r.showHoverSummary : base.showHoverSummary,
    showWorkspaceRunning:
      typeof r.showWorkspaceRunning === "boolean"
        ? r.showWorkspaceRunning
        : base.showWorkspaceRunning,
    customKeywords:
      r.customKeywords !== undefined
        ? sanitizeStringList(r.customKeywords, 48, 80)
        : [...base.customKeywords],
    optOutWorkspaces:
      r.optOutWorkspaces !== undefined
        ? sanitizeWorkspaceList(r.optOutWorkspaces, 1024, 200)
        : [...base.optOutWorkspaces],
    defaultMaxHops:
      r.defaultMaxHops === 1 || r.defaultMaxHops === 2 ? r.defaultMaxHops : base.defaultMaxHops,
    maxReferencesOverride: maxRef,
    cleanup: normalizeCleanupSettings(r.cleanup, base.cleanup),
  };
}

/**
 * 持久化插件本地设置（0o600 权限 + 临时文件原子替换）
 */
export class WeaveSettingsStore {
  private readonly filePath: string | null;
  private current: WeaveSettings;
  private optOutSet: Set<string>;
  readonly corruptedOnLoad: boolean;

  constructor(filePath?: string | null, initial?: Partial<WeaveSettings>) {
    this.filePath = filePath ?? null;
    this.current = normalizeWeaveSettings(initial, DEFAULT_WEAVE_SETTINGS);
    let corrupted = false;
    if (this.filePath && existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<WeaveSettings>;
        this.current = normalizeWeaveSettings(parsed, this.current);
      } catch {
        // 配置文件损坏时绝不静默清空隐私排除列表并立刻后台索引：保留备份并关闭自动 LLM 概括，等待用户确认
        corrupted = true;
        this.current = {
          ...this.current,
          enableLlmSummary: false,
          enableConchSync: false,
          cleanup: { ...this.current.cleanup, enabled: false },
        };
        try {
          copyFileSync(this.filePath, `${this.filePath}.corrupt.${Date.now()}`);
        } catch {
          // Ignore backup error
        }
      }
    }
    this.corruptedOnLoad = corrupted;
    this.optOutSet = new Set(this.current.optOutWorkspaces.map(normalizeWorkspacePath));
  }

  get(): WeaveSettings {
    return {
      ...this.current,
      customKeywords: [...this.current.customKeywords],
      optOutWorkspaces: [...this.current.optOutWorkspaces],
      cleanup: {
        ...this.current.cleanup,
        keepKeywords: [...this.current.cleanup.keepKeywords],
        rules: {
          emptySession: { ...this.current.cleanup.rules.emptySession },
          shortNoOutput: { ...this.current.cleanup.rules.shortNoOutput },
          endedNotification: { ...this.current.cleanup.rules.endedNotification },
          staleOrphan: { ...this.current.cleanup.rules.staleOrphan },
        },
      },
    };
  }

  update(patch: Partial<WeaveSettings>): WeaveSettings {
    const next = normalizeWeaveSettings(patch, this.current);
    // 先原子落盘，成功后才提交内存状态，防止落盘失败导致内存与磁盘永久分裂
    this.save(next);
    this.current = next;
    this.optOutSet = new Set(next.optOutWorkspaces.map(normalizeWorkspacePath));
    return this.get();
  }

  isOptOut(workspaceId: string, cwd?: string): boolean {
    if (this.optOutSet.size === 0) return false;
    if (workspaceId) {
      const normWs = normalizeWorkspacePath(workspaceId);
      if (normWs && this.optOutSet.has(normWs)) return true;
    }
    if (cwd) {
      const normCwd = normalizeWorkspacePath(cwd);
      if (normCwd && this.optOutSet.has(normCwd)) return true;
    }
    return false;
  }

  private save(snapshot: WeaveSettings): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    try {
      writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
      try {
        renameSync(tmp, this.filePath);
      } catch (renameErr) {
        // Windows 下目标文件被杀毒/索引器短暂占用时 renameSync 可能抛 EPERM/EACCES/EBUSY，降级为覆盖写并清理临时文件
        const code = (renameErr as NodeJS.ErrnoException)?.code;
        if (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
          copyFileSync(tmp, this.filePath);
          try {
            unlinkSync(tmp);
          } catch {
            // Ignore temp file cleanup error
          }
        } else {
          throw renameErr;
        }
      }
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // Ignore on non-POSIX filesystems
      }
    } catch (error) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // Ignore temp file cleanup error
      }
      throw error;
    }
  }
}
