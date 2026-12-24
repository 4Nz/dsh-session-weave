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
}
