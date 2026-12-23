import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface WeaveSettings {
  enableConchSync: boolean;
  enableL2Identifiers: boolean;
  enableLlmSummary: boolean;
  llmSummaryTurns: number;
  llmIdleDelaySec: number;
  llmSweepIntervalMin: number;
  showSidebarTags: boolean;
  showHoverSummary: boolean;
  customKeywords: string[];
  optOutWorkspaces: string[];
  defaultMaxHops: 1 | 2;
  maxReferencesOverride: number | null;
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
  customKeywords: [],
  optOutWorkspaces: [],
  defaultMaxHops: 1,
  maxReferencesOverride: null,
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
    customKeywords:
      r.customKeywords !== undefined
        ? sanitizeStringList(r.customKeywords, 48, 80)
        : [...base.customKeywords],
    optOutWorkspaces:
      r.optOutWorkspaces !== undefined
        ? sanitizeStringList(r.optOutWorkspaces, 256, 200)
        : [...base.optOutWorkspaces],
    defaultMaxHops:
      r.defaultMaxHops === 1 || r.defaultMaxHops === 2 ? r.defaultMaxHops : base.defaultMaxHops,
    maxReferencesOverride: maxRef,
  };
}

/**
 * 持久化插件本地设置（0o600 权限 + 临时文件原子替换）
 */
export class WeaveSettingsStore {
  private readonly filePath: string | null;
  private current: WeaveSettings;

  constructor(filePath?: string | null, initial?: Partial<WeaveSettings>) {
    this.filePath = filePath ?? null;
    this.current = normalizeWeaveSettings(initial, DEFAULT_WEAVE_SETTINGS);
    if (this.filePath && existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<WeaveSettings>;
        this.current = normalizeWeaveSettings(parsed, this.current);
      } catch {
        // Ignore corrupted settings file and keep defaults
      }
    }
  }

  get(): WeaveSettings {
    return {
      ...this.current,
      customKeywords: [...this.current.customKeywords],
      optOutWorkspaces: [...this.current.optOutWorkspaces],
    };
  }

  update(patch: Partial<WeaveSettings>): WeaveSettings {
    this.current = normalizeWeaveSettings(patch, this.current);
    this.save();
    return this.get();
  }

  isOptOut(workspaceId: string): boolean {
    return Boolean(workspaceId && this.current.optOutWorkspaces.includes(workspaceId));
  }

  private save(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(this.current, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore on non-POSIX filesystems
    }
  }
}
