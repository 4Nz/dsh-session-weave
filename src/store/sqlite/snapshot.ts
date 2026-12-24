import { createHash } from "node:crypto";
import type {
  EntityKind,
  EntityRecord,
  GraphSnapshotChunk,
  KindFamily,
  Provenance,
  SessionTopologyNode,
  SignedGraphSnapshot,
} from "../graph-store.js";
import type { SqliteStoreRuntime } from "./types.js";

export async function* exportSnapshot(
  rt: SqliteStoreRuntime,
): AsyncIterable<GraphSnapshotChunk> {
  const db = rt.getDb();
  const optOutIds = new Set(
    (
      db
        .prepare("SELECT session_id FROM graph_sessions WHERE opt_out = 1")
        .all() as Array<{ session_id: string }>
    ).map((r) => r.session_id),
  );
  yield {
    formatVersion: 1,
    kind: "sessions",
    items: db.prepare("SELECT * FROM graph_sessions WHERE opt_out = 0").all(),
  };
  yield { formatVersion: 1, kind: "entities", items: db.prepare("SELECT * FROM entities").all() };
  yield { formatVersion: 1, kind: "aliases", items: db.prepare("SELECT * FROM entity_aliases").all() };
  const allEdges = db.prepare("SELECT * FROM edges").all() as Array<Record<string, unknown>>;
  const safeEdges =
    optOutIds.size === 0
      ? allEdges
      : allEdges.filter(
          (e) =>
            !(e.src_type === "session" && optOutIds.has(String(e.src_id))) &&
            !(e.dst_type === "session" && optOutIds.has(String(e.dst_id))),
        );
  yield { formatVersion: 1, kind: "edges", items: safeEdges };
  const allCurations = db
    .prepare("SELECT * FROM user_curation_log ORDER BY seq ASC")
    .all() as Array<Record<string, unknown>>;
  const safeCurations =
    optOutIds.size === 0
      ? allCurations
      : allCurations.filter((c) => {
          try {
            const p = JSON.parse(String(c.payload_json ?? "{}")) as Record<string, unknown>;
            const sid = typeof p.sessionId === "string" ? p.sessionId : "";
            const srcId = typeof p.srcId === "string" ? p.srcId : "";
            const dstId = typeof p.dstId === "string" ? p.dstId : "";
            return !optOutIds.has(sid) && !optOutIds.has(srcId) && !optOutIds.has(dstId);
          } catch {
            return true;
          }
        });
  yield {
    formatVersion: 1,
    kind: "curation_log",
    items: safeCurations,
  };
}

export async function exportSignedSnapshot(
  rt: SqliteStoreRuntime,
): Promise<SignedGraphSnapshot> {
  const chunks: GraphSnapshotChunk[] = [];
  for await (const chunk of exportSnapshot(rt)) {
    chunks.push(chunk);
  }
  const payload = JSON.stringify(chunks);
  const checksumSha256 = createHash("sha256").update(payload).digest("hex");
  return {
    formatVersion: 1,
    schemaVersion: rt.schemaVersion,
    exportedAt: Date.now(),
    checksumSha256,
    chunks,
  };
}

export async function importSignedSnapshot(
  rt: SqliteStoreRuntime,
  snapshot: SignedGraphSnapshot,
): Promise<void> {
  if (!snapshot || snapshot.formatVersion !== 1 || !Array.isArray(snapshot.chunks)) {
    throw new Error(`Unsupported snapshot formatVersion: ${String(snapshot?.formatVersion)}`);
  }
  if (
    typeof snapshot.schemaVersion === "number" &&
    snapshot.schemaVersion > rt.schemaVersion
  ) {
    throw new Error(
      `Unsupported snapshot schemaVersion: ${snapshot.schemaVersion} (max: ${rt.schemaVersion})`,
    );
  }
  const expected = createHash("sha256").update(JSON.stringify(snapshot.chunks)).digest("hex");
  if (expected !== snapshot.checksumSha256) {
    throw new Error("Snapshot SHA-256 checksum mismatch");
  }
  async function* toStream(chunks: GraphSnapshotChunk[]) {
    for (const c of chunks) yield c;
  }
  await importSnapshot(rt, toStream(snapshot.chunks));
}

export async function importSnapshot(
  rt: SqliteStoreRuntime,
  stream: AsyncIterable<GraphSnapshotChunk>,
): Promise<void> {
  const chunks: GraphSnapshotChunk[] = [];
  for await (const chunk of stream) {
    if (chunk.formatVersion !== 1) {
      throw new Error(`Unsupported snapshot chunk formatVersion: ${String(chunk.formatVersion)}`);
    }
    chunks.push(chunk);
  }
  rt.withTx((db) => {
    const byKind = new Map<GraphSnapshotChunk["kind"], unknown[]>();
    for (const chunk of chunks) {
      const list = byKind.get(chunk.kind) ?? [];
      list.push(...chunk.items);
      byKind.set(chunk.kind, list);
    }

    const sessionRows = (byKind.get("sessions") ?? []) as Array<Record<string, unknown>>;
    if (sessionRows.length > 0) {
      rt.upsertSessionsInTx(
        db,
        sessionRows.map((r) => ({
          sessionId: String(r.session_id),
          workspaceId: String(r.workspace_id),
          cwd: String(r.cwd ?? ""),
          origin: r.origin as SessionTopologyNode["origin"],
          archived: Number(r.archived) === 1,
          deleted: Number(r.deleted) === 1,
          optOut: Number(r.opt_out) === 1,
          updatedAt: Number(r.updated_at),
        })),
      );
    }

    const entityRows = (byKind.get("entities") ?? []) as Array<Record<string, unknown>>;
    if (entityRows.length > 0) {
      rt.upsertEntitiesInTx(
        db,
        entityRows.map((r) => ({
          id: String(r.id),
          kindFamily: r.kind_family as KindFamily,
          kind: r.kind as EntityKind,
          canonicalName: String(r.canonical_name),
          scopeKey: String(r.scope_key ?? ""),
          provenance: r.provenance as Provenance,
          confidence: Number(r.confidence ?? 0.8),
          status: (r.status as EntityRecord["status"]) ?? "active",
          mergedIntoId: null,
          metadata: JSON.parse(String(r.metadata_json ?? "{}")),
          createdAt: Number(r.created_at ?? r.updated_at ?? Date.now()),
          updatedAt: Number(r.updated_at ?? Date.now()),
        })),
      );
      const updMerge = db.prepare(
        "UPDATE entities SET status = ?, merged_into_id = ? WHERE id = ?",
      );
      for (const r of entityRows) {
        if (r.merged_into_id) {
          updMerge.run(String(r.status ?? "merged"), String(r.merged_into_id), String(r.id));
        }
      }
    }

    const aliasRows = (byKind.get("aliases") ?? []) as Array<Record<string, unknown>>;
    if (aliasRows.length > 0) {
      rt.upsertAliasesInTx(
        db,
        aliasRows.map((r) => ({
          scopeKey: String(r.scope_key ?? ""),
          kindFamily: r.kind_family as KindFamily,
          aliasNorm: String(r.alias_norm),
          entityId: String(r.entity_id),
          rawAlias: String(r.raw_alias),
          createdAt: Number(r.created_at ?? Date.now()),
        })),
      );
    }

    const edgeRows = (byKind.get("edges") ?? []) as Array<Record<string, unknown>>;
    if (edgeRows.length > 0) {
      rt.upsertEdgesInTx(
        db,
        edgeRows.map((r) => ({
          id: String(r.id),
          srcType: r.src_type as "session" | "entity",
          srcId: String(r.src_id),
          dstType: r.dst_type as "session" | "entity",
          dstId: String(r.dst_id),
          relation: String(r.relation),
          provenance: r.provenance as Provenance,
          confidence: Number(r.confidence ?? 0.8),
          pinned: Number(r.pinned) === 1,
          suppressed: Number(r.suppressed) === 1,
          sourceGone: Number(r.source_gone) === 1,
          validFrom: r.valid_from == null ? null : Number(r.valid_from),
          validTo: r.valid_to == null ? null : Number(r.valid_to),
          metadata: JSON.parse(String(r.metadata_json ?? "{}")),
          updatedAt: Number(r.updated_at ?? Date.now()),
        })),
      );
    }

    const curRows = (byKind.get("curation_log") ?? []) as Array<Record<string, unknown>>;
    if (curRows.length > 0) {
      const existingRows = db
        .prepare("SELECT op_type, payload_json, created_at FROM user_curation_log")
        .all() as Array<{ op_type: string; payload_json: string; created_at: number }>;
      const existingKeys = new Set(
        existingRows.map((e) => `${e.op_type}\0${e.payload_json}\0${e.created_at}`),
      );
      const stmt = db.prepare(
        "INSERT INTO user_curation_log (op_type, payload_json, created_at) VALUES (?, ?, ?)",
      );
      for (const r of curRows) {
        const opType = String(r.op_type);
        const payloadJson = String(r.payload_json ?? "{}");
        const createdAt = Number(r.created_at ?? Date.now());
        const key = `${opType}\0${payloadJson}\0${createdAt}`;
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        stmt.run(opType, payloadJson, createdAt);
      }
    }

    rt.recomputeEntityWsStatsInTx(db, true);
  });
  rt.enforceFilePermissions();
}
