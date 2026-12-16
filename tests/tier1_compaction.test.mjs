import assert from "node:assert/strict";
import { test } from "node:test";
import { Miniflare } from "miniflare";
import { copyFileSync, writeFileSync } from "node:fs";

copyFileSync(".wrangler/oauth-build/index.js", ".wrangler/oauth-build/worker-compaction.mjs");
writeFileSync(
  ".wrangler/oauth-build/test-compaction-entry.mjs",
  `
import worker from "./worker-compaction.mjs";

const vectorStore = new Map();
let aiEmbedCalls = 0;
let failNextEmbed = false;
let failNextUpsert = false;
let failNextDelete = false;
let concurrentAppendTargetId = null;
let concurrentSyncRecord = null;
let lastQueryDim = null;

function deterministicEmbed(text) {
  let h1 = 2166136261 >>> 0;
  let h2 = 16777619 >>> 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 16777619) >>> 0;
    h2 = Math.imul(h2 + ch, 2654435761) >>> 0;
  }
  const vec = new Array(1024).fill(0);
  const i1 = (h1 % 1000) + 1;
  let i2 = (h2 % 1000) + 1;
  if (i2 === i1) i2 = (i1 % 1000) + 2;
  const s = Math.SQRT1_2;
  vec[i1] = s;
  vec[i2] = s;
  return vec;
}

function dot(a, b) {
  let sum = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/__test__/reset" && request.method === "POST") {
      vectorStore.clear();
      aiEmbedCalls = 0;
      failNextEmbed = false;
      failNextUpsert = false;
      failNextDelete = false;
      concurrentAppendTargetId = null;
      concurrentSyncRecord = null;
      lastQueryDim = null;
      return Response.json({ ok: true });
    }
    if (url.pathname === "/__test__/state" && request.method === "GET") {
      return Response.json({
        aiEmbedCalls,
        lastQueryDim,
        vectorCount: vectorStore.size,
        vectors: [...vectorStore.values()].map((v) => ({
          id: v.id,
          dim: v.values.length,
          values: v.values,
          metadata: v.metadata,
        })),
      });
    }
    if (url.pathname === "/__test__/seed-vectors" && request.method === "POST") {
      const { vectors } = await request.json();
      for (const v of vectors) {
        vectorStore.set(v.id, {
          id: v.id,
          values: v.values ?? deterministicEmbed(v.id),
          metadata: v.metadata ?? {},
        });
      }
      return Response.json({ ok: true, vectorCount: vectorStore.size });
    }
    if (url.pathname === "/__test__/fault" && request.method === "POST") {
      const body = await request.json();
      if ("failNextEmbed" in body) failNextEmbed = Boolean(body.failNextEmbed);
      if ("failNextUpsert" in body) failNextUpsert = Boolean(body.failNextUpsert);
      if ("failNextDelete" in body) failNextDelete = Boolean(body.failNextDelete);
      if ("concurrentAppendTargetId" in body) concurrentAppendTargetId = body.concurrentAppendTargetId;
      if ("concurrentSyncRecord" in body) concurrentSyncRecord = body.concurrentSyncRecord;
      return Response.json({ ok: true });
    }

    const AI = {
      async run(model, input) {
        if (Array.isArray(input.text)) {
          aiEmbedCalls += input.text.length;
          if (failNextEmbed) {
            failNextEmbed = false;
            throw new Error("Simulated Workers AI failure");
          }
          if (concurrentAppendTargetId) {
            const targetId = concurrentAppendTargetId;
            concurrentAppendTargetId = null;
            for (const [vid, vec] of vectorStore.entries()) {
              if (vec.metadata?.parentId === targetId) vectorStore.delete(vid);
            }
            const winVecId = targetId + ":rwin0001";
            vectorStore.set(winVecId, {
              id: winVecId,
              values: deterministicEmbed("winner-vector"),
              metadata: { parentId: targetId, content: "concurrent-winner" },
            });
            await env.DB.prepare("UPDATE entries SET content = content || ?, vector_ids = ? WHERE id = ?")
              .bind("\\n\\n[Update concurrent]: concurrent-winner", JSON.stringify([winVecId]), targetId)
              .run();
          }
          if (concurrentSyncRecord) {
            const rec = concurrentSyncRecord;
            concurrentSyncRecord = null;
            for (const [vid, vec] of vectorStore.entries()) {
              if (vec.metadata?.parentId === rec.id) vectorStore.delete(vid);
            }
            vectorStore.set(rec.vectorId, {
              id: rec.vectorId,
              values: deterministicEmbed(rec.content),
              metadata: { parentId: rec.id, content: rec.content },
            });
            await env.DB.batch([
              env.DB.prepare(
                "INSERT INTO entries (id, content, tags, source, created_at, vector_ids) VALUES (?, ?, '[]', 'local-sync', ?, ?) ON CONFLICT(id) DO UPDATE SET content = excluded.content, vector_ids = excluded.vector_ids"
              ).bind(rec.id, rec.content, rec.createdAt, JSON.stringify([rec.vectorId])),
              env.DB.prepare(
                "INSERT INTO sync_meta (entry_id, updated_at, origin, deleted_at) VALUES (?, ?, 'local-sync', NULL) ON CONFLICT(entry_id) DO UPDATE SET updated_at = excluded.updated_at, deleted_at = NULL"
              ).bind(rec.id, rec.updatedAt),
            ]);
          }
          return { data: input.text.map((t) => deterministicEmbed(String(t))) };
        }
        return { response: "[]" };
      },
    };

    const VECTORIZE = {
      async query(values, options = {}) {
        lastQueryDim = values.length;
        const topK = options.topK ?? 5;
        const matches = [...vectorStore.values()]
          .map((v) => ({ id: v.id, score: dot(values, v.values), metadata: v.metadata }))
          .sort((a, b) => b.score - a.score)
          .slice(0, topK);
        return { matches };
      },
      async insert(arr) {
        for (const v of arr) vectorStore.set(v.id, v);
        return { count: arr.length };
      },
      async upsert(arr) {
        if (failNextUpsert) {
          failNextUpsert = false;
          throw new Error("Simulated Vectorize upsert failure");
        }
        for (const v of arr) vectorStore.set(v.id, v);
        return { count: arr.length };
      },
      async deleteByIds(ids) {
        if (failNextDelete) {
          failNextDelete = false;
          throw new Error("Simulated Vectorize delete failure");
        }
        let count = 0;
        for (const id of ids) {
          if (vectorStore.delete(id)) count++;
        }
        return { count };
      },
    };

    const OAUTH_RATE_LIMITER = {
      async limit() {
        return { success: true };
      },
    };

    return worker.fetch(request, { ...env, AI, VECTORIZE, OAUTH_RATE_LIMITER }, ctx);
  },
};
`
);

const ORIGIN = "https://second-brain.example.test";
const AUTH_TOKEN = "tier1-test-token";
const OWNER_SECRET = "b".repeat(43);

function createMf() {
  return new Miniflare({
    modules: true,
    scriptPath: ".wrangler/oauth-build/test-compaction-entry.mjs",
    compatibilityDate: "2024-11-01",
    compatibilityFlags: ["nodejs_compat"],
    kvNamespaces: ["OAUTH_KV"],
    d1Databases: ["DB"],
    bindings: {
      AUTH_TOKEN,
      OAUTH_RESOURCE_URL: `${ORIGIN}/mcp/oauth`,
      OAUTH_OWNER_SECRET: OWNER_SECRET,
    },
  });
}

function deterministicEmbedLocal(text) {
  let h1 = 2166136261 >>> 0;
  let h2 = 16777619 >>> 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 16777619) >>> 0;
    h2 = Math.imul(h2 + ch, 2654435761) >>> 0;
  }
  const vec = new Array(1024).fill(0);
  const i1 = (h1 % 1000) + 1;
  let i2 = (h2 % 1000) + 1;
  if (i2 === i1) i2 = (i1 % 1000) + 2;
  const s = Math.SQRT1_2;
  vec[i1] = s;
  vec[i2] = s;
  return vec;
}

async function callMcp(mf, toolName, args) {
  const res = await mf.dispatchFetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${AUTH_TOKEN}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    const line = text.split(/\r?\n/).find((l) => l.startsWith("data: "));
    assert.ok(line, text);
    return JSON.parse(line.slice(6));
  }
  return JSON.parse(text);
}

async function getTestState(mf) {
  const res = await mf.dispatchFetch(`${ORIGIN}/__test__/state`);
  return res.json();
}

async function seedVectors(mf, vectors) {
  const res = await mf.dispatchFetch(`${ORIGIN}/__test__/seed-vectors`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ vectors }),
  });
  assert.equal(res.status, 200);
}

async function setFault(mf, fault) {
  const res = await mf.dispatchFetch(`${ORIGIN}/__test__/fault`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(fault),
  });
  assert.equal(res.status, 200);
}

async function compactCall(mf, body, token = AUTH_TOKEN) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return mf.dispatchFetch(`${ORIGIN}/admin/compact`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

test("Tier 1: chunk boundaries (3200 / 3201 / 6200) with revision IDs and /health 1024 probe", async () => {
  const mf = createMf();
  try {
    const h = await mf.dispatchFetch(`${ORIGIN}/health`);
    assert.equal(h.status, 200);
    const hJson = await h.json();
    assert.equal(hJson.status, "healthy");
    assert.equal((await getTestState(mf)).lastQueryDim, 1024);

    const db = await mf.getD1Database("DB");

    // 3200 chars -> 1 revision-scoped vector [id:rXXXXXXXX]
    const r3200 = await callMcp(mf, "remember", { content: "A" + "x".repeat(3199), source: "test" });
    const id3200 = r3200.result.content[0].text.match(/ID:\s*([0-9a-f-]+)/i)?.[1];
    assert.ok(id3200);
    const vec3200 = JSON.parse((await db.prepare("SELECT vector_ids FROM entries WHERE id = ?").bind(id3200).first()).vector_ids);
    assert.equal(vec3200.length, 1);
    assert.match(vec3200[0], new RegExp(`^${id3200}:r[0-9a-f]{8}$`));

    // 3201 chars -> 2 revision-scoped vectors [id:rXXXXXXXX:0, id:rXXXXXXXX:1]
    const r3201 = await callMcp(mf, "remember", { content: "B" + "y".repeat(3200), source: "test" });
    const id3201 = r3201.result.content[0].text.match(/ID:\s*([0-9a-f-]+)/i)?.[1];
    assert.ok(id3201);
    const vec3201 = JSON.parse((await db.prepare("SELECT vector_ids FROM entries WHERE id = ?").bind(id3201).first()).vector_ids);
    assert.equal(vec3201.length, 2);
    assert.match(vec3201[0], new RegExp(`^${id3201}:r[0-9a-f]{8}:0$`));
    assert.match(vec3201[1], new RegExp(`^${id3201}:r[0-9a-f]{8}:1$`));

    // Exact 2-chunk overlap boundary 6200 chars (3200 + 3000) -> 2 chunks (no spurious 200-char tail duplicate)
    const r6200 = await callMcp(mf, "remember", { content: "C" + "z".repeat(6199), source: "test" });
    const id6200 = r6200.result.content[0].text.match(/ID:\s*([0-9a-f-]+)/i)?.[1];
    assert.ok(id6200);
    const vec6200 = JSON.parse((await db.prepare("SELECT vector_ids FROM entries WHERE id = ?").bind(id6200).first()).vector_ids);
    assert.equal(vec6200.length, 2);
    assert.match(vec6200[0], new RegExp(`^${id6200}:r[0-9a-f]{8}:0$`));
    assert.match(vec6200[1], new RegExp(`^${id6200}:r[0-9a-f]{8}:1$`));
  } finally {
    await mf.dispose();
  }
});

test("Tier 1: whole-entry append compaction, Vectorize upsert atomicity (F-03), and CAS winner protection (F-02)", async () => {
  const mf = createMf();
  try {
    const db = await mf.getD1Database("DB");

    // 1. Create 500-char entry
    const res = await callMcp(mf, "remember", { content: "INIT_" + "a".repeat(495), source: "test" });
    const id = res.result.content[0].text.match(/ID:\s*([0-9a-f-]+)/i)?.[1];
    assert.ok(id);

    const meta0 = await db.prepare("SELECT updated_at FROM sync_meta WHERE entry_id = ?").bind(id).first();
    let prevUpdatedAt = meta0.updated_at;

    // 2. Append 3 times (total ~2100 chars <= 3200): stays 1 deterministic revision vector, zero -update-*
    for (let i = 1; i <= 3; i++) {
      const app = await callMcp(mf, "append", { id, addition: `APP${i}_` + "b".repeat(495) });
      assert.match(app.result.content[0].text, /Appended to entry/);
      const row = await db.prepare("SELECT content, vector_ids FROM entries WHERE id = ?").bind(id).first();
      assert.match(row.content, new RegExp(`APP${i}_`));
      const vids = JSON.parse(row.vector_ids);
      assert.equal(vids.length, 1);
      assert.match(vids[0], new RegExp(`^${id}:r[0-9a-f]{8}$`));
      const meta = await db.prepare("SELECT updated_at FROM sync_meta WHERE entry_id = ?").bind(id).first();
      assert.ok(meta.updated_at > prevUpdatedAt);
      prevUpdatedAt = meta.updated_at;
    }

    const st1 = await getTestState(mf);
    assert.equal(st1.vectorCount, 1);
    assert.equal(st1.vectors.some((v) => v.id.includes("-update-")), false);

    // 3. Failure atomicity on append (AI fail AND Vectorize upsert fail - F-03): D1 content, vector_ids, sync_meta untouched
    const beforeFailRow = await db.prepare("SELECT content, vector_ids FROM entries WHERE id = ?").bind(id).first();
    const beforeFailMeta = await db.prepare("SELECT updated_at FROM sync_meta WHERE entry_id = ?").bind(id).first();
    await setFault(mf, { failNextEmbed: true });
    const failAiApp = await callMcp(mf, "append", { id, addition: "SHOULD_NOT_PERSIST_AI" });
    assert.match(failAiApp.result.content[0].text, /Append failed/);

    await setFault(mf, { failNextUpsert: true });
    const failUpsertApp = await callMcp(mf, "append", { id, addition: "SHOULD_NOT_PERSIST_UPSERT" });
    assert.match(failUpsertApp.result.content[0].text, /Append failed/);

    const afterFailRow = await db.prepare("SELECT content, vector_ids FROM entries WHERE id = ?").bind(id).first();
    const afterFailMeta = await db.prepare("SELECT updated_at FROM sync_meta WHERE entry_id = ?").bind(id).first();
    assert.equal(afterFailRow.content, beforeFailRow.content);
    assert.equal(afterFailRow.vector_ids, beforeFailRow.vector_ids);
    assert.equal(afterFailMeta.updated_at, beforeFailMeta.updated_at);

    // 4. F-02 regression: Concurrent append CAS guard protects winner vector & cleans loser uncommitted vector
    await setFault(mf, { concurrentAppendTargetId: id });
    const concApp = await callMcp(mf, "append", { id, addition: "WINNER_AFTER_CAS" });
    assert.match(concApp.result.content[0].text, /Appended to entry/);
    const afterCasRow = await db.prepare("SELECT content, vector_ids FROM entries WHERE id = ?").bind(id).first();
    assert.match(afterCasRow.content, /concurrent-winner/);
    assert.match(afterCasRow.content, /WINNER_AFTER_CAS/);
    const stAfterCas = await getTestState(mf);
    assert.equal(stAfterCas.vectorCount, 1);
    assert.deepEqual(stAfterCas.vectors.map((v) => v.id), JSON.parse(afterCasRow.vector_ids));

    // 5. Append past 3200 chars transitions to 2 chunks and deletes previous single vector
    const prevVecId = JSON.parse(afterCasRow.vector_ids)[0];
    const bigApp = await callMcp(mf, "append", { id, addition: "BIG_" + "c".repeat(1500) });
    assert.match(bigApp.result.content[0].text, /Appended to entry/);
    const bigRow = await db.prepare("SELECT vector_ids FROM entries WHERE id = ?").bind(id).first();
    const bigVids = JSON.parse(bigRow.vector_ids);
    assert.equal(bigVids.length, 2);
    const st2 = await getTestState(mf);
    assert.equal(st2.vectorCount, 2);
    assert.equal(st2.vectors.some((v) => v.id === prevVecId), false);
  } finally {
    await mf.dispose();
  }
});

test("Tier 1: F-01 sync retry after AI/Vectorize failure & F-05 multi-chunk embedding consistency", async () => {
  const mf = createMf();
  try {
    await mf.dispatchFetch(`${ORIGIN}/health`);
    const db = await mf.getD1Database("DB");

    const now = Date.now();
    await db.prepare("INSERT INTO entries (id, content, tags, source, created_at, vector_ids) VALUES (?, ?, '[]', 'local-sync', ?, ?)")
      .bind("sync-1", "Original sync content", now - 1000, JSON.stringify(["sync-1"]))
      .run();
    await db.prepare("INSERT INTO sync_meta (entry_id, updated_at, origin, deleted_at) VALUES (?, ?, 'local-sync', NULL)")
      .bind("sync-1", now - 1000)
      .run();
    await seedVectors(mf, [{ id: "sync-1", metadata: { parentId: "sync-1" } }]);

    const syncPayload = {
      records: [{
        id: "sync-1",
        updated_at: now,
        deleted_at: null,
        origin: "local-sync",
        content: "Updated sync content " + "M".repeat(3400),
        tags: [],
        source: "local-sync",
        created_at: now - 1000,
      }],
    };

    // F-01: AI failure returns retry status, leaves old vector, D1 content, and sync_meta untouched
    await setFault(mf, { failNextEmbed: true });
    const failRes = await mf.dispatchFetch(`${ORIGIN}/sync/upsert`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify(syncPayload),
    });
    assert.equal(failRes.status, 200);
    const failJson = await failRes.json();
    assert.equal(failJson.outcomes[0].status, "retry");

    const metaAfterFail = await db.prepare("SELECT updated_at FROM sync_meta WHERE entry_id = 'sync-1'").first();
    assert.equal(metaAfterFail.updated_at, now - 1000);
    const stMid = await getTestState(mf);
    assert.equal(stMid.vectors.some((v) => v.id === "sync-1"), true);

    // Retry exact same payload with same updated_at = now -> succeeds and updates to 2 chunks!
    const retryRes = await mf.dispatchFetch(`${ORIGIN}/sync/upsert`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify(syncPayload),
    });
    assert.equal(retryRes.status, 200);
    const retryJson = await retryRes.json();
    assert.equal(retryJson.outcomes[0].status, "updated");
    assert.equal(retryJson.outcomes[0].remote_updated_at, now);

    const syncRow = await db.prepare("SELECT vector_ids FROM entries WHERE id = 'sync-1'").first();
    const newVids = JSON.parse(syncRow.vector_ids);
    assert.equal(newVids.length, 2);

    // F-05: chunk 0's vector embedding matches chunk 0's own text (NOT getDuplicateCheckSample!)
    const stAfter = await getTestState(mf);
    assert.equal(stAfter.vectors.some((v) => v.id === "sync-1"), false);
    const chunk0Vec = stAfter.vectors.find((v) => v.id === newVids[0]);
    assert.ok(chunk0Vec);
    const expectedChunk0Text = syncPayload.records[0].content.slice(0, 3200);
    assert.deepEqual(chunk0Vec.values, deterministicEmbedLocal(expectedChunk0Text));
  } finally {
    await mf.dispose();
  }
});

test("Tier 1: F-01 atomic sync CAS (concurrent timestamps 200 & 300 in both commit orders)", async () => {
  const mf = createMf();
  try {
    await mf.dispatchFetch(`${ORIGIN}/health`);
    const db = await mf.getD1Database("DB");

    // Seed baseline entry at updated_at = 100
    await db.prepare("INSERT INTO entries (id, content, tags, source, created_at, vector_ids) VALUES (?, ?, '[]', 'local-sync', 50, ?)")
      .bind("race-1", "v100", JSON.stringify(["race-1:rv100"])).run();
    await db.prepare("INSERT INTO sync_meta (entry_id, updated_at, origin, deleted_at) VALUES (?, 100, 'local-sync', NULL)")
      .bind("race-1").run();
    await seedVectors(mf, [{ id: "race-1:rv100", metadata: { parentId: "race-1" } }]);

    // Order 1 (reverse): Request B (300) commits mid-embed while Request A (200) is in flight -> A must lose & clean A's uncommitted vector
    await setFault(mf, {
      concurrentSyncRecord: {
        id: "race-1",
        content: "v300-winner",
        createdAt: 50,
        updatedAt: 300,
        vectorId: "race-1:rv300",
      },
    });
    const resA = await mf.dispatchFetch(`${ORIGIN}/sync/upsert`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({
        records: [{
          id: "race-1",
          updated_at: 200,
          deleted_at: null,
          origin: "local-sync",
          content: "v200-stale",
          tags: [],
          source: "local-sync",
          created_at: 50,
        }],
      }),
    });
    assert.equal(resA.status, 200);
    const jsonA = await resA.json();
    assert.equal(jsonA.outcomes[0].status, "stale");
    assert.equal(jsonA.outcomes[0].remote_updated_at, 300);

    const rowAfterRev = await db.prepare("SELECT content, vector_ids FROM entries WHERE id = 'race-1'").first();
    assert.equal(rowAfterRev.content, "v300-winner");
    assert.deepEqual(JSON.parse(rowAfterRev.vector_ids), ["race-1:rv300"]);
    const metaAfterRev = await db.prepare("SELECT updated_at FROM sync_meta WHERE entry_id = 'race-1'").first();
    assert.equal(metaAfterRev.updated_at, 300);
    const stRev = await getTestState(mf);
    assert.deepEqual(stRev.vectors.map((v) => v.id), ["race-1:rv300"]);

    // Order 2 (forward): Request C (400) commits first, then Request D (500) commits over it -> D wins and cleans C's vector (zero orphan)
    await setFault(mf, {
      concurrentSyncRecord: {
        id: "race-1",
        content: "v400-intermediate",
        createdAt: 50,
        updatedAt: 400,
        vectorId: "race-1:rv400",
      },
    });
    const resD = await mf.dispatchFetch(`${ORIGIN}/sync/upsert`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({
        records: [{
          id: "race-1",
          updated_at: 500,
          deleted_at: null,
          origin: "local-sync",
          content: "v500-latest",
          tags: [],
          source: "local-sync",
          created_at: 50,
        }],
      }),
    });
    assert.equal(resD.status, 200);
    const jsonD = await resD.json();
    assert.equal(jsonD.outcomes[0].status, "updated");
    assert.equal(jsonD.outcomes[0].remote_updated_at, 500);

    const rowAfterFwd = await db.prepare("SELECT content, vector_ids FROM entries WHERE id = 'race-1'").first();
    assert.equal(rowAfterFwd.content, "v500-latest");
    const vidsD = JSON.parse(rowAfterFwd.vector_ids);
    assert.equal(vidsD.length, 1);
    const metaAfterFwd = await db.prepare("SELECT updated_at FROM sync_meta WHERE entry_id = 'race-1'").first();
    assert.equal(metaAfterFwd.updated_at, 500);
    const stFwd = await getTestState(mf);
    assert.deepEqual(stFwd.vectors.map((v) => v.id), vidsD);
  } finally {
    await mf.dispose();
  }
});

test("Tier 1: F-01 atomic tombstone CAS (stale delete 200 vs newer upsert 300, equal 300, and newer delete 400)", async () => {
  const mf = createMf();
  try {
    await mf.dispatchFetch(`${ORIGIN}/health`);
    const db = await mf.getD1Database("DB");

    // Seed entry at updated_at = 300 with edge and vector
    await db.prepare("INSERT INTO entries (id, content, tags, source, created_at, vector_ids) VALUES (?, ?, '[]', 'local-sync', 50, ?)")
      .bind("del-race-1", "v300-alive", JSON.stringify(["del-race-1:rv300"])).run();
    await db.prepare("INSERT INTO entries (id, content, tags, source, created_at, vector_ids) VALUES (?, ?, '[]', 'local-sync', 50, '[]')")
      .bind("del-peer", "peer").run();
    await db.prepare("INSERT INTO edges (source_id, target_id, relation, weight, created_at) VALUES ('del-race-1', 'del-peer', 'related', 1.0, 50)").run();
    await db.prepare("INSERT INTO sync_meta (entry_id, updated_at, origin, deleted_at) VALUES (?, 300, 'local-sync', NULL)")
      .bind("del-race-1").run();
    await seedVectors(mf, [{ id: "del-race-1:rv300", metadata: { parentId: "del-race-1" } }]);

    // 1. Stale delete (updated_at = 200 < 300) must NOT delete entry, edge, or vector
    const staleDelRes = await mf.dispatchFetch(`${ORIGIN}/sync/upsert`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({
        records: [{ id: "del-race-1", updated_at: 200, deleted_at: 200, origin: "local-sync" }],
      }),
    });
    assert.equal(staleDelRes.status, 200);
    const staleDelJson = await staleDelRes.json();
    assert.equal(staleDelJson.outcomes[0].status, "stale");
    assert.equal(staleDelJson.outcomes[0].remote_updated_at, 300);

    // 2. Equal timestamp delete (updated_at = 300 === 300) returns unchanged and leaves v300-alive intact
    const eqDelRes = await mf.dispatchFetch(`${ORIGIN}/sync/upsert`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({
        records: [{ id: "del-race-1", updated_at: 300, deleted_at: 300, origin: "local-sync" }],
      }),
    });
    assert.equal(eqDelRes.status, 200);
    const eqDelJson = await eqDelRes.json();
    assert.equal(eqDelJson.outcomes[0].status, "unchanged");

    const aliveRow = await db.prepare("SELECT content FROM entries WHERE id = 'del-race-1'").first();
    assert.equal(aliveRow.content, "v300-alive");
    const aliveEdge = await db.prepare("SELECT source_id FROM edges WHERE source_id = 'del-race-1'").first();
    assert.ok(aliveEdge);
    assert.equal((await getTestState(mf)).vectors.some((v) => v.id === "del-race-1:rv300"), true);

    // 3. Newer delete (updated_at = 400 > 300) commits tombstone, deletes entry, edge, and vector
    const winDelRes = await mf.dispatchFetch(`${ORIGIN}/sync/upsert`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({
        records: [{ id: "del-race-1", updated_at: 400, deleted_at: 400, origin: "local-sync" }],
      }),
    });
    assert.equal(winDelRes.status, 200);
    const winDelJson = await winDelRes.json();
    assert.equal(winDelJson.outcomes[0].status, "deleted");
    assert.equal(winDelJson.outcomes[0].remote_updated_at, 400);

    assert.equal(await db.prepare("SELECT id FROM entries WHERE id = 'del-race-1'").first(), null);
    assert.equal(await db.prepare("SELECT source_id FROM edges WHERE source_id = 'del-race-1'").first(), null);
    const tombMeta = await db.prepare("SELECT updated_at, deleted_at FROM sync_meta WHERE entry_id = 'del-race-1'").first();
    assert.equal(tombMeta.updated_at, 400);
    assert.equal(tombMeta.deleted_at, 400);
    assert.equal((await getTestState(mf)).vectors.some((v) => v.id === "del-race-1:rv300"), false);
  } finally {
    await mf.dispose();
  }
});

test("Tier 1: initializeDatabase skips sync_meta backfill when sync_meta already populated", async () => {
  const mf = createMf();
  try {
    const db = await mf.getD1Database("DB");
    await db.batch([
      db.prepare("CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT 'api', created_at INTEGER NOT NULL, vector_ids TEXT NOT NULL DEFAULT '[]')"),
      db.prepare("CREATE TABLE IF NOT EXISTS edges (source_id TEXT NOT NULL, target_id TEXT NOT NULL, relation TEXT NOT NULL DEFAULT 'related', weight REAL NOT NULL DEFAULT 1.0, created_at INTEGER NOT NULL, PRIMARY KEY (source_id, target_id))"),
      db.prepare("CREATE TABLE IF NOT EXISTS sync_meta (entry_id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, origin TEXT NOT NULL DEFAULT 'cloud', deleted_at INTEGER)"),
    ]);
    const now = Date.now();
    await db.prepare("INSERT INTO entries (id, content, tags, source, created_at, vector_ids) VALUES ('e1', 'already synced', '[]', 'claude', ?, '[\"e1\"]')").bind(now).run();
    await db.prepare("INSERT INTO sync_meta (entry_id, updated_at, origin, deleted_at) VALUES ('e1', ?, 'claude', NULL)").bind(now).run();
    await db.prepare("INSERT INTO entries (id, content, tags, source, created_at, vector_ids) VALUES ('e2-untracked', 'sentinel row', '[]', 'claude', ?, '[\"e2-untracked\"]')").bind(now).run();

    const h = await mf.dispatchFetch(`${ORIGIN}/health`);
    assert.equal(h.status, 200);

    const sentinelMeta = await db.prepare("SELECT entry_id FROM sync_meta WHERE entry_id = 'e2-untracked'").first();
    assert.equal(sentinelMeta, null);
  } finally {
    await mf.dispose();
  }
});

test("Tier 1: POST /admin/compact auth, dry_run, F-04 pending_vector_deletes recovery, sync_meta preservation, and clean_tombstones", async () => {
  const mf = createMf();
  try {
    await mf.dispatchFetch(`${ORIGIN}/health`);
    const db = await mf.getD1Database("DB");

    // Auth checks
    assert.equal((await compactCall(mf, { dry_run: true }, null)).status, 401);
    assert.equal((await compactCall(mf, { dry_run: true }, "wrong-token")).status, 401);

    const t0 = 1700000000000;
    // Entry 1: legacy clean single-chunk entry (<= 3200 chars, vector_ids = ["a-clean"]) -> skipped (0 AI calls)
    await db.prepare("INSERT INTO entries (id, content, tags, source, created_at, vector_ids) VALUES (?, ?, '[]', 'claude', ?, ?)")
      .bind("a-clean", "Already clean short entry", t0, JSON.stringify(["a-clean"])).run();
    await db.prepare("INSERT INTO sync_meta (entry_id, updated_at, origin, deleted_at) VALUES (?, ?, 'claude', NULL)")
      .bind("a-clean", t0 + 10).run();

    // Entry 2: legacy 2-chunk 1600-char entry + update vector (total 2106 chars <= 3200) -> compacts to 1 revision vector
    await db.prepare("INSERT INTO entries (id, content, tags, source, created_at, vector_ids) VALUES (?, ?, '[\"tag1\"]', 'claude', ?, ?)")
      .bind("b-bloat", "Bloat " + "x".repeat(2100), t0, JSON.stringify(["b-bloat-chunk-0", "b-bloat-chunk-1", "b-bloat-update-111-0"])).run();
    await db.prepare("INSERT INTO sync_meta (entry_id, updated_at, origin, deleted_at) VALUES (?, ?, 'claude', NULL)")
      .bind("b-bloat", t0 + 20).run();

    // Entry 3: legacy entry with vector_ids = "[]" -> gets 1 revision vector and cleans candidate legacy IDs
    await db.prepare("INSERT INTO entries (id, content, tags, source, created_at, vector_ids) VALUES (?, ?, '[]', 'claude', ?, '[]')")
      .bind("c-empty", "Legacy un-tracked entry", t0).run();
    await db.prepare("INSERT INTO sync_meta (entry_id, updated_at, origin, deleted_at) VALUES (?, ?, 'claude', NULL)")
      .bind("c-empty", t0 + 30).run();

    // Tombstone in sync_meta (no row in entries) with orphan vector in Vectorize
    await db.prepare("INSERT INTO sync_meta (entry_id, updated_at, origin, deleted_at) VALUES (?, ?, 'claude', ?)")
      .bind("d-tomb", t0 + 40, t0 + 40).run();

    await seedVectors(mf, [
      { id: "a-clean" },
      { id: "b-bloat-chunk-0" },
      { id: "b-bloat-chunk-1" },
      { id: "b-bloat-update-111-0" },
      { id: "c-empty-chunk-0" },
      { id: "d-tomb" },
      { id: "d-tomb-chunk-0" },
    ]);

    assert.equal((await getTestState(mf)).aiEmbedCalls, 0);

    // Dry-run: 0 AI calls, 0 mutations
    const dryRes = await compactCall(mf, { dry_run: true, limit: 25 });
    assert.equal(dryRes.status, 200);
    const dry = await dryRes.json();
    assert.equal(dry.ok, true);
    assert.equal(dry.dry_run, true);
    assert.equal(dry.processed, 3);
    assert.equal(dry.skipped, 1);
    assert.equal(dry.compacted, 2);
    assert.equal(dry.vectors_before, 3);
    assert.equal(dry.vectors_after, 2);
    assert.equal((await getTestState(mf)).aiEmbedCalls, 0);
    assert.equal((await getTestState(mf)).vectorCount, 7);

    // F-04: Inject Vectorize delete failure on batch 1 (compacting b-bloat) -> queued into pending_vector_deletes
    await setFault(mf, { failNextDelete: true });
    const c1 = await (await compactCall(mf, { dry_run: false, limit: 2 })).json();
    assert.equal(c1.ok, true);
    assert.equal(c1.processed, 2);
    assert.equal(c1.skipped, 1);
    assert.equal(c1.compacted, 1);
    assert.equal(c1.has_more, true);
    assert.equal(c1.next_after_id, "b-bloat");

    const pendingRowCount = (await db.prepare("SELECT COUNT(*) AS cnt FROM pending_vector_deletes").first()).cnt;
    assert.equal(pendingRowCount, 3);

    // Batch 2 drains pending_vector_deletes and compacts c-empty
    const c2 = await (await compactCall(mf, { dry_run: false, after_id: c1.next_after_id, limit: 2 })).json();
    assert.equal(c2.ok, true);
    assert.equal(c2.processed, 1);
    assert.equal(c2.compacted, 1);
    assert.equal(c2.pending_deletes_drained, 3);
    assert.equal(c2.has_more, false);
    assert.equal((await db.prepare("SELECT COUNT(*) AS cnt FROM pending_vector_deletes").first()).cnt, 0);

    // Verify D1 vector_ids and sync_meta unchanged
    const bVids = JSON.parse((await db.prepare("SELECT vector_ids FROM entries WHERE id = 'b-bloat'").first()).vector_ids);
    const cVids = JSON.parse((await db.prepare("SELECT vector_ids FROM entries WHERE id = 'c-empty'").first()).vector_ids);
    assert.equal(bVids.length, 1);
    assert.match(bVids[0], /^b-bloat:r[0-9a-f]{8}$/);
    assert.equal(cVids.length, 1);
    assert.match(cVids[0], /^c-empty:r[0-9a-f]{8}$/);

    const bMeta = await db.prepare("SELECT updated_at FROM sync_meta WHERE entry_id = 'b-bloat'").first();
    const cMeta = await db.prepare("SELECT updated_at FROM sync_meta WHERE entry_id = 'c-empty'").first();
    assert.equal(bMeta.updated_at, t0 + 20);
    assert.equal(cMeta.updated_at, t0 + 30);

    // Only 2 AI embed calls happened (a-clean skipped!)
    assert.equal((await getTestState(mf)).aiEmbedCalls, 2);

    // Clean tombstones
    const tombLive = await (await compactCall(mf, { clean_tombstones: true, dry_run: false, limit: 25 })).json();
    assert.equal(tombLive.ok, true);
    assert.equal(tombLive.tombstones_checked, 1);

    const stAfter = await getTestState(mf);
    assert.deepEqual(stAfter.vectors.map((v) => v.id).sort(), ["a-clean", bVids[0], cVids[0]].sort());
  } finally {
    await mf.dispose();
  }
});
