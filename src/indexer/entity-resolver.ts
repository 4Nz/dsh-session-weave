import { createHash } from "node:crypto";
import type {
  AliasRecord,
  EntityKind,
  EntityRecord,
  KindFamily,
  Provenance,
} from "../store/graph-store.js";
import type { SqliteGraphStore } from "../store/sqlite-store.js";

export interface RawEntityCandidate {
  rawName: string;
  kind: EntityKind;
  kindFamily?: KindFamily;
  provenance: Provenance;
  confidence: number;
  metadata?: Record<string, unknown>;
}

export interface ResolvedEntityResult {
  entity: EntityRecord;
  alias: AliasRecord;
  reused: boolean;
}

export function inferKindFamily(kind: EntityKind): KindFamily {
  if (
    kind === "file" ||
    kind === "table" ||
    kind === "doc" ||
    kind === "service" ||
    kind === "external_session"
  ) {
    return "identifier";
  }
  return "natural";
}

/**
 * 分 kind_family 确定性归一化：
 * - identifier: 保持语义词边界，不粗暴删符号导致 orderId/tenantId 或 ab-test/ab test 错碰
 * - natural: trim + lower + 折叠空白
 */
export function normalizeAlias(raw: string, kindFamily: KindFamily): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (kindFamily === "identifier") {
    // 统一分隔符为单下划线（保留数字、版本后缀与路径斜杠）
    return trimmed
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .replace(/[\s-]+/g, "_")
      .replace(/_+/g, "_")
      .toLowerCase();
  }
  return trimmed.replace(/\s+/g, " ").toLowerCase();
}

/**
 * 确定性实体 ID：重建派生缓存或切换图数据库后端后，人工整理日志中的 ID 仍稳定有效
 */
export function deterministicEntityId(
  scopeKey: string,
  kindFamily: KindFamily,
  aliasNorm: string,
): string {
  const digest = createHash("sha256")
    .update(`${scopeKey}\0${kindFamily}\0${aliasNorm}`)
    .digest("hex")
    .slice(0, 16);
  return `ent_${digest}`;
}

/**
 * 字符二元组 Dice 相似度（仅用于自然语言类实体生成人工合并建议，不用于自动静默合并）
 */
export function bigramDiceSimilarity(a: string, b: string): number {
  const s1 = a.trim().toLowerCase().replace(/\s+/g, "");
  const s2 = b.trim().toLowerCase().replace(/\s+/g, "");
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s1.length < 2 || s2.length < 2) return 0;

  const grams1 = new Map<string, number>();
  for (let i = 0; i < s1.length - 1; i++) {
    const g = s1.slice(i, i + 2);
    grams1.set(g, (grams1.get(g) ?? 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const g = s2.slice(i, i + 2);
    const cnt = grams1.get(g) ?? 0;
    if (cnt > 0) {
      intersection++;
      grams1.set(g, cnt - 1);
    }
  }
  return (2 * intersection) / (s1.length - 1 + (s2.length - 1));
}

export class EntityResolver {
  private readonly store: SqliteGraphStore;

  constructor(store: SqliteGraphStore) {
    this.store = store;
  }

  async resolveCandidate(
    scopeKey: string,
    candidate: RawEntityCandidate,
    now = Date.now(),
  ): Promise<ResolvedEntityResult | null> {
    const cleanName = candidate.rawName.trim().slice(0, 80);
    if (!cleanName) return null;

    const kindFamily = candidate.kindFamily ?? inferKindFamily(candidate.kind);
    const aliasNorm = normalizeAlias(cleanName, kindFamily);
    if (!aliasNorm) return null;

    // 1. 先按 (scope_key, kind_family, alias_norm) 查确定性别名表（含 merged_into_id 重定向）
    const existingId = await this.store.resolveAlias(scopeKey, kindFamily, aliasNorm);
    const entityId = existingId ?? deterministicEntityId(scopeKey, kindFamily, aliasNorm);

    const entity: EntityRecord = {
      id: entityId,
      kindFamily,
      kind: candidate.kind,
      canonicalName: cleanName,
      scopeKey,
      provenance: candidate.provenance,
      confidence: candidate.confidence,
      metadata: candidate.metadata,
      updatedAt: now,
    };

    const alias: AliasRecord = {
      scopeKey,
      kindFamily,
      aliasNorm,
      entityId,
      rawAlias: cleanName,
      createdAt: now,
    };

    return {
      entity,
      alias,
      reused: existingId !== null,
    };
  }

  /**
   * 为新提取的自然语言类实体寻找人工确认合并建议（永不自动静默合并）
   */
  async findMergeSuggestions(
    workspaceId: string,
    newEntity: EntityRecord,
    opts?: { minDice?: number },
  ): Promise<Array<{ targetId: string; targetName: string; diceScore: number }>> {
    if (newEntity.kindFamily !== "natural") return [];
    const minDice = opts?.minDice ?? 0.65;
    const top = await this.store.listWorkspaceTopEntities(workspaceId, 60);
    const out: Array<{ targetId: string; targetName: string; diceScore: number }> = [];

    for (const other of top) {
      if (other.id === newEntity.id || other.kindFamily !== "natural") continue;
      if (this.store.isMergeBlocked(newEntity.id, other.id)) continue;
      const score = bigramDiceSimilarity(newEntity.canonicalName, other.canonicalName);
      if (score >= minDice) {
        out.push({ targetId: other.id, targetName: other.canonicalName, diceScore: score });
      }
    }
    return out.sort((a, b) => b.diceScore - a.diceScore).slice(0, 3);
  }
}
