import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SqliteGraphStore, runGraphStoreConformanceSuite } from "../lib/store/index.js";

describe("GraphStore SPI conformance & SHA-256 signed snapshot", () => {
  it("passes all golden-dataset SPI conformance checks on SqliteGraphStore", async () => {
    const results = await runGraphStoreConformanceSuite(async () => new SqliteGraphStore(":memory:"));
    assert.ok(results.length >= 3);
    for (const r of results) {
      assert.equal(r.passed, true, `Conformance failed [${r.name}]: ${r.error}`);
    }
  });

  it("rejects tampered SHA-256 snapshot and round-trips valid signed snapshot", async () => {
    const src = new SqliteGraphStore(":memory:");
    await src.init();
    await src.applyMutations({
      sessions: [{ sessionId: "s1", workspaceId: "ws-1", updatedAt: 100 }],
      entities: [
        {
          id: "ent-a",
          kindFamily: "natural",
          kind: "feature",
          canonicalName: "课堂整理",
          scopeKey: "ws-1",
          provenance: "rule",
          confidence: 0.9,
          updatedAt: 100,
        },
      ],
      edges: [
        {
          id: "e-a",
          srcType: "session",
          srcId: "s1",
          dstType: "entity",
          dstId: "ent-a",
          relation: "has_entity",
          provenance: "rule",
          confidence: 0.9,
          pinned: true,
          updatedAt: 100,
        },
      ],
    });

    const signed = await src.exportSignedSnapshot();
    assert.equal(signed.formatVersion, 1);
    assert.equal(signed.checksumSha256.length, 64);

    // 1) Valid import succeeds
    const dst = new SqliteGraphStore(":memory:");
    await dst.init();
    await dst.importSignedSnapshot(signed);
    const stats = dst.getStats();
    assert.equal(stats.sessions, 1);
    assert.equal(stats.entities, 1);
    assert.equal(stats.pinnedEdges, 1);

    // 2) Tampered checksum must throw
    const tampered = { ...signed, checksumSha256: "0".repeat(64) };
    await assert.rejects(() => dst.importSignedSnapshot(tampered), /checksum mismatch/i);

    await src.close();
    await dst.close();
  });
});
