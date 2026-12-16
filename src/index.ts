/**
 * Second Brain v2.0 — Cloudflare Worker
 * https://github.com/chithanh85/second-brain-cloudflare
 *
 * Features:
 *   - Memory Graph with auto-linking & multi-hop recall
 *   - Graceful Degradation (Vectorize → SQL keyword fallback)
 *   - Advanced Recall (recency weighting, MMR diversity, similarity cutoff)
 *   - Qwen3-Embedding-0.6B multilingual model (1024-dim, 32K context)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import { handleOAuth, isOAuthRoute, type OAuthBindings } from "./oauth";

export interface Env extends OAuthBindings {
  DB: D1Database;
  VECTORIZE: VectorizeIndex;
  AI: Ai;
  AUTH_TOKEN: string;
}

// ─── CORS ─────────────────────────────────────────────────────────────────────

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept",
};

// ─── Thresholds ───────────────────────────────────────────────────────────────

const DUPLICATE_BLOCK_THRESHOLD = 0.95;
const DUPLICATE_FLAG_THRESHOLD = 0.85;
const AUTO_LINK_THRESHOLD = 0.6;
const MAX_JSON_BODY_BYTES = 256_000;
const MAX_CONTENT_CHARS = 50_000;
const MAX_ADDITION_CHARS = 20_000;
const MAX_QUERY_CHARS = 2_000;
const MAX_TAGS = 20;
const MAX_TAG_CHARS = 64;
const MAX_SOURCE_CHARS = 64;
const EMBEDDING_DIMENSIONS = 1024;
const CHUNK_MAX_CHARS = 3_200;
const CHUNK_OVERLAP_CHARS = 200;
const MAX_EMBEDDING_BATCH_SIZE = 32;
const MAX_VECTORIZE_INSERT_BATCH_SIZE = 500;
const MAX_VECTORIZE_DELETE_BATCH_SIZE = 500;
const MAX_VECTORIZE_TOP_K_WITH_METADATA = 50;
const MAX_COMPACT_BATCH_SIZE = 25;
const RECENCY_WEIGHT_DEFAULT = 0.3;
const MAX_HOPS = 3;
const MAX_CONNECTIONS_DEPTH = 3;
const MAX_SYNC_BATCH_SIZE = 25;
const MAX_SYNC_ID_CHARS = 160;
const RECALL_SNIPPET_MAX_CHARS = 1_500;
const RECALL_HOP_SNIPPET_MAX_CHARS = 300;
const RECALL_RESPONSE_MAX_CHARS = 12_000;
const LIST_RECENT_SNIPPET_MAX_CHARS = 1_500;
const LIST_RECENT_RESPONSE_MAX_CHARS = 12_000;
const TRUNCATION_SUFFIX = "\n...[truncated — call get(id) for full content]";

// Edge relation types
const VALID_RELATIONS = ["related", "extends", "contradicts", "depends_on"] as const;
type EdgeRelation = (typeof VALID_RELATIONS)[number];

// ─── Embedding Model ──────────────────────────────────────────────────────────
const EMBEDDING_MODEL = "@cf/qwen/qwen3-embedding-0.6b";

// ─── Helpers ──────────────────────────────────────────────────────────────────

class ValidationError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
    this.name = "ValidationError";
  }
}

function isAuthorized(request: Request, env: Env): boolean {
  const authHeader = (request.headers.get("Authorization") || "").trim();
  const expectedToken = (env.AUTH_TOKEN || "").trim();
  return expectedToken.length > 0 && authHeader === `Bearer ${expectedToken}`;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function rejectLargeBody(request: Request): Response | null {
  const contentLength = request.headers.get("Content-Length");
  if (!contentLength) return null;

  const bytes = Number(contentLength);
  if (Number.isFinite(bytes) && bytes > MAX_JSON_BODY_BYTES) {
    return json({ error: `Request body is too large. Limit: ${MAX_JSON_BODY_BYTES} bytes` }, 413);
  }

  return null;
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const rawBody = await request.text();
  if (rawBody.length > MAX_JSON_BODY_BYTES) {
    throw new ValidationError(`Request body is too large. Limit: ${MAX_JSON_BODY_BYTES} characters`, 413);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new ValidationError("Invalid JSON");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError("JSON body must be an object");
  }

  return parsed as Record<string, unknown>;
}

function assertText(value: unknown, field: string, maxChars: number): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be a string`);
  }

  const text = value.trim();
  if (!text) {
    throw new ValidationError(`${field} is required`);
  }

  if (text.length > maxChars) {
    throw new ValidationError(`${field} is too long. Limit: ${maxChars} characters`, 413);
  }

  return text;
}

function normalizeTags(tags: unknown): string[] {
  if (tags === undefined || tags === null) return [];
  if (!Array.isArray(tags)) {
    throw new ValidationError("tags must be an array of strings");
  }
  if (tags.length > MAX_TAGS) {
    throw new ValidationError(`Too many tags. Limit: ${MAX_TAGS}`);
  }

  const normalized: string[] = [];
  for (const tag of tags) {
    if (typeof tag !== "string") {
      throw new ValidationError("tags must be an array of strings");
    }

    const trimmed = tag.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_TAG_CHARS) {
      throw new ValidationError(`Tag is too long. Limit: ${MAX_TAG_CHARS} characters`);
    }
    if (!normalized.includes(trimmed)) normalized.push(trimmed);
  }

  return normalized;
}

function normalizeSource(source: unknown, fallback: string): string {
  if (source === undefined || source === null || source === "") return fallback;
  if (typeof source !== "string") {
    throw new ValidationError("source must be a string");
  }

  const normalized = source.trim();
  if (!normalized) return fallback;
  if (normalized.length > MAX_SOURCE_CHARS) {
    throw new ValidationError(`source is too long. Limit: ${MAX_SOURCE_CHARS} characters`);
  }

  return normalized;
}

function toolText(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function toolValidationError(error: unknown) {
  if (error instanceof ValidationError) return toolText(error.message);
  throw error;
}

function truncateSnippet(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let cut = maxChars;
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return { text: text.slice(0, cut) + TRUNCATION_SUFFIX, truncated: true };
}

function packWithinBudget(
  blocks: string[],
  maxChars: number,
  omittedNotice: (omitted: number) => string,
  allowOversizeFirst = true
): { text: string; omitted: number } {
  if (!blocks.length) return { text: "", omitted: 0 };
  const kept: string[] = [];
  let used = 0;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const separatorLen = kept.length > 0 ? 2 : 0;
    const remainingCount = blocks.length - (i + 1);
    const reserve = remainingCount > 0 ? omittedNotice(remainingCount).length : 0;
    const nextLen = used + separatorLen + block.length;

    if ((kept.length > 0 || !allowOversizeFirst) && nextLen + reserve > maxChars) {
      const omitted = blocks.length - i;
      if (kept.length === 0) {
        const notice = omittedNotice(omitted).trimStart();
        return { text: notice.length <= maxChars ? notice : "", omitted };
      }
      return { text: kept.join("\n\n") + omittedNotice(omitted), omitted };
    }
    kept.push(block);
    used = nextLen;
  }

  return { text: kept.join("\n\n"), omitted: 0 };
}

async function embedMany(texts: string[], env: Env): Promise<number[][]> {
  if (!texts.length) return [];

  const result = (await env.AI.run(EMBEDDING_MODEL as any, { text: texts })) as { data?: unknown };
  const data = result.data;

  if (!Array.isArray(data) || data.length !== texts.length || !data.every((item) => Array.isArray(item))) {
    throw new Error("Unexpected embedding response from Workers AI");
  }

  return data as number[][];
}

async function embed(text: string, env: Env): Promise<number[]> {
  const [embedding] = await embedMany([text], env);
  return embedding;
}

async function embedTextsInBatches(texts: string[], env: Env): Promise<number[][]> {
  const embeddings: number[][] = [];

  for (let i = 0; i < texts.length; i += MAX_EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(i, i + MAX_EMBEDDING_BATCH_SIZE);
    embeddings.push(...await embedMany(batch, env));
  }

  return embeddings;
}

async function computeRevisionTag(content: string, tags: string[], source: string): Promise<string> {
  const payload = new TextEncoder().encode(`${content}\0${tags.join(",")}\0${source}`);
  const digest = await crypto.subtle.digest("SHA-256", payload);
  return Array.from(new Uint8Array(digest).slice(0, 4), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function expectedVectorIdsForEntry(
  id: string,
  content: string,
  tags: string[],
  source: string,
  chunkCount: number
): Promise<string[]> {
  const rev = await computeRevisionTag(content, tags, source);
  let idPrefix = id;
  if (id.length > 44) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
    idPrefix = Array.from(new Uint8Array(digest).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return chunkCount <= 1
    ? [`${idPrefix}:r${rev}`]
    : Array.from({ length: chunkCount }, (_, i) => `${idPrefix}:r${rev}:${i}`);
}

async function upsertVectors(env: Env, vectors: VectorizeVector[]): Promise<void> {
  for (let i = 0; i < vectors.length; i += MAX_VECTORIZE_INSERT_BATCH_SIZE) {
    await env.VECTORIZE.upsert(vectors.slice(i, i + MAX_VECTORIZE_INSERT_BATCH_SIZE));
  }
}

async function queuePendingVectorDeletes(env: Env, ids: string[]): Promise<void> {
  const uniqueIds = Array.from(new Set(ids.filter((id) => typeof id === "string" && id.length > 0)));
  if (!uniqueIds.length) return;
  const now = Date.now();
  const stmt = env.DB.prepare(
    `INSERT OR IGNORE INTO pending_vector_deletes (vector_id, created_at) VALUES (?, ?)`
  );
  for (let i = 0; i < uniqueIds.length; i += 100) {
    const slice = uniqueIds.slice(i, i + 100);
    await env.DB.batch(slice.map((vid) => stmt.bind(vid, now)));
  }
}

async function deleteVectorsWithRetryQueue(env: Env, ids: string[]): Promise<number> {
  const uniqueIds = Array.from(new Set(ids.filter((id) => typeof id === "string" && id.length > 0)));
  let deleted = 0;
  for (let i = 0; i < uniqueIds.length; i += MAX_VECTORIZE_DELETE_BATCH_SIZE) {
    const slice = uniqueIds.slice(i, i + MAX_VECTORIZE_DELETE_BATCH_SIZE);
    try {
      await env.VECTORIZE.deleteByIds(slice);
      deleted += slice.length;
    } catch (e) {
      console.error("Vectorize delete failed, queuing for retry:", e);
      try {
        await queuePendingVectorDeletes(env, slice);
      } catch (dbErr) {
        console.error("Failed to record pending vector deletes:", dbErr);
      }
    }
  }
  return deleted;
}

async function drainPendingVectorDeletes(env: Env, limit = 100): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT vector_id FROM pending_vector_deletes ORDER BY created_at ASC LIMIT ?`
  ).bind(limit).all() as { results: Record<string, unknown>[] };
  const pendingIds = results.map((r) => String(r.vector_id)).filter(Boolean);
  if (!pendingIds.length) return 0;

  let drained = 0;
  for (let i = 0; i < pendingIds.length; i += MAX_VECTORIZE_DELETE_BATCH_SIZE) {
    const slice = pendingIds.slice(i, i + MAX_VECTORIZE_DELETE_BATCH_SIZE);
    try {
      await env.VECTORIZE.deleteByIds(slice);
    } catch (e) {
      console.error("Drain pending vector deletes failed (will retry later):", e);
      break;
    }
    for (let j = 0; j < slice.length; j += 90) {
      const dbSlice = slice.slice(j, j + 90);
      const placeholders = dbSlice.map(() => "?").join(", ");
      await env.DB.prepare(
        `DELETE FROM pending_vector_deletes WHERE vector_id IN (${placeholders})`
      ).bind(...dbSlice).run();
    }
    drained += slice.length;
  }
  return drained;
}

function legacyCandidateVectorIds(id: string): string[] {
  return [id, ...Array.from({ length: 20 }, (_, i) => `${id}-chunk-${i}`)];
}

// ─── Database initialization ──────────────────────────────────────────────────

async function initializeDatabase(env: Env): Promise<void> {
  try {
    // Use batch with individual statements (D1 exec() has issues with multi-line CREATE TABLE on production)
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT 'api', created_at INTEGER NOT NULL, vector_ids TEXT NOT NULL DEFAULT '[]')`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_entries_created_at ON entries(created_at DESC)`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_entries_source ON entries(source)`),
    ]);

    const { results } = await env.DB.prepare(`PRAGMA table_info(entries)`).all();
    const hasVectorIds = (results as Record<string, unknown>[]).some((column) => column.name === "vector_ids");

    if (!hasVectorIds) {
      await env.DB.prepare(`ALTER TABLE entries ADD COLUMN vector_ids TEXT NOT NULL DEFAULT '[]'`).run();
    }

    // ── Memory Graph: edges table ──
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS edges (source_id TEXT NOT NULL, target_id TEXT NOT NULL, relation TEXT NOT NULL DEFAULT 'related', weight REAL NOT NULL DEFAULT 1.0, created_at INTEGER NOT NULL, PRIMARY KEY (source_id, target_id))`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id)`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id)`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS sync_meta (entry_id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, origin TEXT NOT NULL DEFAULT 'cloud', deleted_at INTEGER)`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_sync_meta_updated_at ON sync_meta(updated_at, entry_id)`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS pending_vector_deletes (vector_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`),
    ]);

    // Existing cloud entries predate replica metadata. Backfill only when sync_meta is
    // empty so cold starts avoid scanning the entire entries table repeatedly.
    const hasSyncMeta = await env.DB.prepare(`SELECT 1 AS ok FROM sync_meta LIMIT 1`).first();
    if (!hasSyncMeta) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO sync_meta (entry_id, updated_at, origin, deleted_at)
         SELECT id, created_at, source, NULL FROM entries`
      ).run();
    }
  } catch (e) {
    console.error("Database initialization error:", e);
    throw e;
  }
}

let databaseInitPromise: Promise<void> | null = null;

function ensureDatabase(env: Env): Promise<void> {
  databaseInitPromise ??= initializeDatabase(env).catch((e) => {
    databaseInitPromise = null;
    throw e;
  });
  return databaseInitPromise;
}

async function touchSyncMeta(
  env: Env,
  entryId: string,
  updatedAt: number,
  origin: string,
  deletedAt: number | null = null
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO sync_meta (entry_id, updated_at, origin, deleted_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(entry_id) DO UPDATE SET
       updated_at = CASE
         WHEN sync_meta.updated_at >= excluded.updated_at THEN sync_meta.updated_at + 1
         ELSE excluded.updated_at
       END,
       origin = excluded.origin,
       deleted_at = excluded.deleted_at`
  ).bind(entryId, updatedAt, origin, deletedAt).run();
}

function assertSyncId(value: unknown): string {
  const id = assertText(value, "id", MAX_SYNC_ID_CHARS);
  if (!/^[A-Za-z0-9._:-]+$/.test(id)) {
    throw new ValidationError("id contains unsupported characters");
  }
  return id;
}

function assertSyncTimestamp(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError(`${field} must be a positive integer Unix timestamp in milliseconds`);
  }
  return value;
}

function safeJsonArray(value: unknown): string[] {
  if (typeof value !== "string") return [];

  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

// ─── Graceful Degradation ─────────────────────────────────────────────────────

interface SafeQueryResult {
  matches: RecallMatch[];
  degraded: boolean;
}

async function safeVectorizeQuery(
  env: Env,
  values: number[],
  options: { topK: number; returnMetadata?: "all" | "indexed" | "none" }
): Promise<SafeQueryResult> {
  try {
    const results = await env.VECTORIZE.query(values, options);
    return { matches: results.matches as RecallMatch[], degraded: false };
  } catch (e) {
    console.error("Vectorize query failed, degrading to keyword search:", e);
    return { matches: [], degraded: true };
  }
}

/**
 * SQL keyword fallback when Vectorize is unavailable.
 * Splits query into words, searches D1 with LIKE.
 */
async function keywordFallbackSearch(
  env: Env,
  query: string,
  topK: number,
  tag?: string
): Promise<RecallMatch[]> {
  const keywords = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 2)
    .slice(0, 8); // cap to avoid huge SQL

  if (!keywords.length) return [];

  const conditions = keywords.map(() => `LOWER(content) LIKE ?`);
  let sql = `SELECT id, content, tags, source, created_at FROM entries WHERE (${conditions.join(" OR ")})`;
  const params: (string | number)[] = keywords.map((k) => `%${k}%`);

  if (tag) {
    sql += ` AND tags LIKE ?`;
    params.push(`%"${tag}"%`);
  }

  sql += ` ORDER BY created_at DESC LIMIT ?`;
  params.push(topK);

  const { results } = await env.DB.prepare(sql).bind(...params).all();

  return (results as Record<string, unknown>[]).map((row) => ({
    id: row.id as string,
    score: 0,
    metadata: {
      content: (row.content as string).slice(0, 512),
      parentId: row.id as string,
      tags: safeJsonArray(row.tags),
      source: row.source as string,
      created_at: row.created_at as number,
    },
  }));
}

// ─── Duplicate detection ──────────────────────────────────────────────────────

type DuplicateResult =
  | { status: "unique"; embedding: number[] }
  | { status: "blocked"; matchId: string; score: number; embedding: number[] }
  | { status: "flagged"; matchId: string; score: number; embedding: number[] }
  | { status: "skipped"; embedding: number[] }; // Vectorize unavailable

interface RecallMatch {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
}

function getDuplicateCheckSample(content: string): string {
  if (content.length <= CHUNK_MAX_CHARS) return content;

  const start = content.slice(0, 500);
  const midIndex = Math.floor(content.length / 2);
  const middle = content.slice(Math.max(0, midIndex - 250), midIndex + 250);
  const end = content.slice(-500);

  return `${start}\n...\n${middle}\n...\n${end}`;
}

function getHalfLifeMs(tags: string[]): number {
  if (tags.includes("task")) return 7 * 24 * 60 * 60 * 1000;
  if (tags.includes("context")) return 180 * 24 * 60 * 60 * 1000;
  if (tags.includes("work")) return 90 * 24 * 60 * 60 * 1000;
  return 30 * 24 * 60 * 60 * 1000;
}

/**
 * Rerank results with configurable time-decay weighting.
 * Uses weighted sum: final = (1 - w) * semantic + w * recency
 */
function rerankWithTimeDecay(matches: RecallMatch[], recencyWeight: number = RECENCY_WEIGHT_DEFAULT): RecallMatch[] {
  if (recencyWeight <= 0) {
    return [...matches].sort((a, b) => b.score - a.score);
  }

  const now = Date.now();
  const w = Math.min(recencyWeight, 1);

  return matches
    .map((match) => {
      const meta = match.metadata;
      const createdAt = typeof meta?.created_at === "number" ? meta.created_at : now;
      const tags = Array.isArray(meta?.tags)
        ? meta.tags.filter((tag): tag is string => typeof tag === "string")
        : [];
      const ageMs = Math.max(0, now - createdAt);
      const recencyScore = Math.exp(-ageMs / getHalfLifeMs(tags));

      // Weighted combination: semantic relevance + time recency
      const finalScore = (1 - w) * match.score + w * recencyScore;

      return { ...match, score: finalScore };
    })
    .sort((a, b) => b.score - a.score);
}

/**
 * Duplicate check with graceful degradation.
 * If Vectorize fails, returns "skipped" and allows the entry to be stored.
 */
async function checkDuplicate(content: string, env: Env): Promise<DuplicateResult> {
  const values = await embed(getDuplicateCheckSample(content), env);

  const { matches, degraded } = await safeVectorizeQuery(env, values, { topK: 1, returnMetadata: "all" });

  if (degraded) {
    return { status: "skipped", embedding: values };
  }

  if (!matches.length) return { status: "unique", embedding: values };

  const top = matches[0];
  const score = top.score;
  const matchId = (top.metadata as any)?.parentId ?? top.id;

  if (score >= DUPLICATE_BLOCK_THRESHOLD) return { status: "blocked", matchId, score, embedding: values };
  if (score >= DUPLICATE_FLAG_THRESHOLD) return { status: "flagged", matchId, score, embedding: values };
  return { status: "unique", embedding: values };
}

// ─── Chunking ─────────────────────────────────────────────────────────────────

function chunkText(text: string, maxChars = CHUNK_MAX_CHARS, overlapChars = CHUNK_OVERLAP_CHARS): string[] {
  if (text.length <= maxChars) return [text];

  const safeOverlap = Math.max(0, Math.min(overlapChars, maxChars - 1));
  const chunks: string[] = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + maxChars, text.length);
    if (end < text.length) {
      const lastPeriod = text.lastIndexOf(".", end);
      const lastNewline = text.lastIndexOf("\n", end);
      const breakPoint = Math.max(lastPeriod, lastNewline);
      if (breakPoint > start + maxChars / 2) end = breakPoint + 1;
    }
    const piece = text.slice(start, end).trim();
    if (piece.length > 0) chunks.push(piece);
    if (end >= text.length) break;
    start = end - safeOverlap;
  }

  return chunks;
}

// ─── Store entry (full embed + chunk) ────────────────────────────────────────

interface StoreEntryResult {
  vectorIds: string[];
  deletedCount: number;
  conflicted: boolean;
}

async function storeEntry(
  env: Env,
  id: string,
  content: string,
  tags: string[],
  source: string,
  now: number,
  precomputedEmbedding?: number[],
  previousVectorIds: string[] = [],
  expectedContent?: string,
  isUpdate = false
): Promise<StoreEntryResult> {
  const chunks = chunkText(content);
  const vectorIds = await expectedVectorIdsForEntry(id, content, tags, source, chunks.length);

  const chunkEmbeddings = new Map<number, number[]>();
  const canReusePrecomputed =
    chunks.length === 1 &&
    content.length <= CHUNK_MAX_CHARS &&
    Boolean(precomputedEmbedding);

  if (canReusePrecomputed) {
    chunkEmbeddings.set(0, precomputedEmbedding!);
  } else {
    const embeddings = await embedTextsInBatches(chunks, env);
    embeddings.forEach((values, i) => chunkEmbeddings.set(i, values));
  }

  const vectors: VectorizeVector[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const values = chunkEmbeddings.get(i);
    if (!values) throw new Error(`Missing embedding for chunk ${i}`);

    const chunk = chunks[i];
    const metadata: Record<string, VectorizeVectorMetadata> = {
      content: chunk.slice(0, 512),
      parentId: id,
      chunkIndex: i,
      totalChunks: chunks.length,
      tags,
      source,
      created_at: now,
    };
    if (isUpdate) metadata.isUpdate = true;

    vectors.push({
      id: vectorIds[i],
      values,
      metadata,
    });
  }

  await upsertVectors(env, vectors);

  if (expectedContent !== undefined) {
    const res = await env.DB.prepare(
      `UPDATE entries SET vector_ids = ? WHERE id = ? AND content = ?`
    ).bind(JSON.stringify(vectorIds), id, expectedContent).run();
    if ((res.meta?.changes ?? 0) === 0) {
      const currentRow = await env.DB.prepare(
        `SELECT vector_ids FROM entries WHERE id = ?`
      ).bind(id).first() as Record<string, unknown> | null;
      const currentSet = new Set(safeJsonArray(currentRow?.vector_ids));
      const uncommittedIds = vectorIds.filter((vid) => !currentSet.has(vid));
      if (uncommittedIds.length) {
        await deleteVectorsWithRetryQueue(env, uncommittedIds);
      }
      return { vectorIds, deletedCount: 0, conflicted: true };
    }
  } else {
    await env.DB.prepare(
      `UPDATE entries SET vector_ids = ? WHERE id = ?`
    ).bind(JSON.stringify(vectorIds), id).run();
  }

  const newIdSet = new Set(vectorIds);
  const staleIds = previousVectorIds.filter((vid) => !newIdSet.has(vid));
  const deletedCount = staleIds.length ? await deleteVectorsWithRetryQueue(env, staleIds) : 0;

  return { vectorIds, deletedCount, conflicted: false };
}

// ─── Append to existing entry (whole-entry compaction + CAS) ─────────────────

async function appendToEntry(
  env: Env,
  id: string,
  addition: string
): Promise<"ok" | "not_found"> {
  const maxAttempts = 2;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const row = await env.DB.prepare(
      `SELECT id, content, tags, source, created_at, vector_ids FROM entries WHERE id = ?`
    ).bind(id).first() as Record<string, unknown> | null;

    if (!row) return "not_found";

    const existingContent = String(row.content ?? "");
    const tags = safeJsonArray(row.tags);
    const source = String(row.source ?? "api");
    const entryCreatedAt = typeof row.created_at === "number" ? row.created_at : Number(row.created_at || Date.now());
    const oldVectorIds = safeJsonArray(row.vector_ids);

    const timestamp = new Date().toLocaleDateString();
    const separator = `\n\n[Update ${timestamp}]: `;
    const newContent = existingContent + separator + addition;
    if (newContent.length > MAX_CONTENT_CHARS) {
      throw new ValidationError(`Appended content exceeds ${MAX_CONTENT_CHARS} characters`, 413);
    }

    // Embed and upsert revision-scoped vectors BEFORE mutating D1 so AI or Vectorize
    // failures never leave D1 content mutated without matching semantic vectors.
    const chunks = chunkText(newContent);
    const newVectorIds = await expectedVectorIdsForEntry(id, newContent, tags, source, chunks.length);
    const embeddings = await embedTextsInBatches(chunks, env);
    const vectors: VectorizeVector[] = chunks.map((chunk, i) => ({
      id: newVectorIds[i],
      values: embeddings[i],
      metadata: {
        content: chunk.slice(0, 512),
        parentId: id,
        chunkIndex: i,
        totalChunks: chunks.length,
        isUpdate: true,
        tags,
        source,
        created_at: entryCreatedAt,
      },
    }));

    await upsertVectors(env, vectors);

    const updateRes = await env.DB.prepare(
      `UPDATE entries SET content = ?, vector_ids = ? WHERE id = ? AND content = ?`
    ).bind(newContent, JSON.stringify(newVectorIds), id, existingContent).run();

    if ((updateRes.meta?.changes ?? 0) === 0) {
      const currentRow = await env.DB.prepare(
        `SELECT vector_ids FROM entries WHERE id = ?`
      ).bind(id).first() as Record<string, unknown> | null;
      const currentSet = new Set(safeJsonArray(currentRow?.vector_ids));
      const uncommittedIds = newVectorIds.filter((vid) => !currentSet.has(vid));
      if (uncommittedIds.length) {
        await deleteVectorsWithRetryQueue(env, uncommittedIds);
      }
      continue;
    }

    const updatedAt = Date.now();
    await touchSyncMeta(env, id, updatedAt, source, null);

    const newIdSet = new Set(newVectorIds);
    const oldIdsToClean = oldVectorIds.length > 0 ? oldVectorIds : legacyCandidateVectorIds(id);
    const staleIds = oldIdsToClean.filter((vid) => !newIdSet.has(vid));
    if (staleIds.length) {
      await deleteVectorsWithRetryQueue(env, staleIds);
    }

    return "ok";
  }

  throw new Error("Concurrent append conflict — please retry");
}

// ─── Memory Graph ─────────────────────────────────────────────────────────────

/**
 * Auto-create edges between a new entry and similar existing entries.
 * Uses the already-computed embedding (no extra AI call).
 */
async function autoLinkEntry(env: Env, id: string, embedding: number[], now: number): Promise<number> {
  try {
    const results = await env.VECTORIZE.query(embedding, { topK: 4, returnMetadata: "all" });

    // Filter: not self, above threshold, deduplicate by parentId
    const seen = new Set<string>([id]);
    const candidates = results.matches.filter((m) => {
      const parentId = (m.metadata as any)?.parentId ?? m.id;
      if (seen.has(parentId)) return false;
      if (m.score < AUTO_LINK_THRESHOLD) return false;
      seen.add(parentId);
      return true;
    }).slice(0, 3);

    if (!candidates.length) return 0;

    // Create bidirectional edges
    const stmt = env.DB.prepare(
      `INSERT OR IGNORE INTO edges (source_id, target_id, relation, weight, created_at) VALUES (?, ?, 'related', ?, ?)`
    );
    const batch = candidates.flatMap((m) => {
      const targetId = (m.metadata as any)?.parentId ?? m.id;
      const w = Math.round(m.score * 1000) / 1000;
      return [
        stmt.bind(id, targetId, w, now),
        stmt.bind(targetId, id, w, now),
      ];
    });

    await env.DB.batch(batch);
    return candidates.length;
  } catch (e) {
    console.error("Auto-link failed (non-fatal):", e);
    return 0;
  }
}

/**
 * Get connections (neighbors) of an entry, up to `depth` hops.
 */
async function getConnections(
  env: Env,
  id: string,
  depth: number = 1
): Promise<{ id: string; relation: string; weight: number; content: string; hop: number }[]> {
  const visited = new Set<string>([id]);
  const results: { id: string; relation: string; weight: number; content: string; hop: number }[] = [];
  let currentIds = [id];

  for (let hop = 1; hop <= depth; hop++) {
    if (!currentIds.length) break;

    const placeholders = currentIds.map(() => "?").join(", ");
    const { results: edgeRows } = await env.DB.prepare(`
      SELECT source_id, target_id, relation, weight FROM edges
      WHERE source_id IN (${placeholders}) OR target_id IN (${placeholders})
    `).bind(...currentIds, ...currentIds).all() as { results: Record<string, unknown>[] };

    const neighborIds = new Set<string>();
    const edgeMap = new Map<string, { relation: string; weight: number }>();

    for (const row of edgeRows) {
      const src = row.source_id as string;
      const tgt = row.target_id as string;
      const neighborId = currentIds.includes(src) ? tgt : src;

      if (!visited.has(neighborId)) {
        neighborIds.add(neighborId);
        edgeMap.set(neighborId, { relation: row.relation as string, weight: row.weight as number });
        visited.add(neighborId);
      }
    }

    if (!neighborIds.size) break;

    const nIds = [...neighborIds];
    const nPlaceholders = nIds.map(() => "?").join(", ");
    const { results: entryRows } = await env.DB.prepare(
      `SELECT id, content, tags, source, created_at FROM entries WHERE id IN (${nPlaceholders})`
    ).bind(...nIds).all() as { results: Record<string, unknown>[] };

    for (const row of entryRows) {
      const edge = edgeMap.get(row.id as string);
      results.push({
        id: row.id as string,
        relation: edge?.relation ?? "related",
        weight: edge?.weight ?? 1.0,
        content: (row.content as string).slice(0, 200),
        hop,
      });
    }

    currentIds = nIds;
  }

  return results;
}

/**
 * Expand recall seeds by following graph edges (multi-hop).
 * Returns additional entries discovered via graph traversal.
 */
async function expandWithHops(
  env: Env,
  seeds: { parentId: string; score: number }[],
  hops: number
): Promise<{ id: string; score: number; hop: number }[]> {
  if (hops <= 0 || !seeds.length) return [];

  const visited = new Set<string>(seeds.map((s) => s.parentId));
  const expanded: { id: string; score: number; hop: number }[] = [];
  let currentLayer = seeds.map((s) => ({ id: s.parentId, score: s.score }));

  for (let hop = 1; hop <= hops; hop++) {
    if (!currentLayer.length) break;

    const ids = currentLayer.map((s) => s.id);
    const placeholders = ids.map(() => "?").join(", ");
    const { results: edgeRows } = await env.DB.prepare(`
      SELECT source_id, target_id, weight FROM edges
      WHERE source_id IN (${placeholders}) OR target_id IN (${placeholders})
    `).bind(...ids, ...ids).all() as { results: Record<string, unknown>[] };

    const nextLayer: { id: string; score: number }[] = [];
    const scoreMap = new Map(currentLayer.map((s) => [s.id, s.score]));

    for (const row of edgeRows) {
      const src = row.source_id as string;
      const tgt = row.target_id as string;
      const neighborId = ids.includes(src) ? tgt : src;
      const originId = ids.includes(src) ? src : tgt;

      if (visited.has(neighborId)) continue;
      visited.add(neighborId);

      const originScore = scoreMap.get(originId) ?? 0;
      const edgeWeight = row.weight as number;
      const hopDecay = Math.pow(0.8, hop);
      const neighborScore = originScore * edgeWeight * hopDecay;

      expanded.push({ id: neighborId, score: neighborScore, hop });
      nextLayer.push({ id: neighborId, score: neighborScore });
    }

    currentLayer = nextLayer;
  }

  return expanded;
}

// ─── Advanced Recall: MMR ─────────────────────────────────────────────────────

interface MMRCandidate {
  id: string;
  parentId: string;
  score: number;
  tags: string[];
  metadata?: Record<string, unknown>;
}

/**
 * Maximal Marginal Relevance (MMR) for diversifying recall results.
 *
 * Simplified approach: instead of computing full cosine similarity between
 * all candidate pairs (which would require raw vectors), we estimate
 * inter-result similarity using parentId overlap and tag Jaccard similarity.
 *
 * MMR(d) = (1 - λ) × relevance(d) − λ × max[sim(d, d_selected)]
 */
function applyMMR(candidates: MMRCandidate[], lambda: number, topK: number): MMRCandidate[] {
  if (lambda <= 0 || candidates.length <= 1) return candidates.slice(0, topK);

  const selected: MMRCandidate[] = [];
  const remaining = [...candidates].sort((a, b) => b.score - a.score);

  // Pick highest-scoring candidate first
  selected.push(remaining.shift()!);

  while (selected.length < topK && remaining.length > 0) {
    let bestIdx = 0;
    let bestMMR = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const relevance = cand.score;

      // Compute max similarity to already-selected results
      let maxSim = 0;
      for (const sel of selected) {
        let sim = 0;
        if (cand.parentId === sel.parentId) {
          sim = 0.9; // near-duplicate chunks
        } else {
          // Tag Jaccard similarity
          const candTags = new Set(cand.tags);
          const selTags = new Set(sel.tags);
          const intersection = [...candTags].filter((t) => selTags.has(t)).length;
          const union = new Set([...candTags, ...selTags]).size;
          sim = union > 0 ? intersection / union : 0;
        }
        maxSim = Math.max(maxSim, sim);
      }

      const mmr = (1 - lambda) * relevance - lambda * maxSim;
      if (mmr > bestMMR) {
        bestMMR = mmr;
        bestIdx = i;
      }
    }

    selected.push(remaining.splice(bestIdx, 1)[0]);
  }

  return selected;
}

// ─── MCP Server ───────────────────────────────────────────────────────────────

function buildMcpServer(env: Env, allowDelete = true): McpServer {
  const server = new McpServer({ name: "second-brain", version: "2.2.0" });

  // ── remember ────────────────────────────────────────────────────────────
  server.tool(
    "remember",
    "Store an idea, task, or note in your second brain. Automatically links to similar existing memories.",
    {
      content: z.string().min(1).max(MAX_CONTENT_CHARS).describe("The idea, task, or note to store"),
      tags: z.array(z.string().min(1).max(MAX_TAG_CHARS)).max(MAX_TAGS).optional().describe("Optional tags for filtering"),
      source: z.string().max(MAX_SOURCE_CHARS).optional().describe("Origin: phone, browser, voice, claude"),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ content, tags, source }) => {
      let c: string;
      let t: string[];
      let s: string;

      try {
        c = assertText(content, "content", MAX_CONTENT_CHARS);
        t = normalizeTags(tags);
        s = normalizeSource(source, "claude");
      } catch (e) {
        return toolValidationError(e);
      }

      const dup = await checkDuplicate(c, env);

      if (dup.status === "blocked") {
        return {
          content: [{
            type: "text",
            text: `Duplicate detected (${(dup.score * 100).toFixed(0)}% match) — not stored. Existing entry ID: ${dup.matchId}`,
          }],
        };
      }

      let autoTags: string[] = [];
      try {
        if (env.AI) {
          const prompt = `Extract 2 to 4 concise technical topic tags (lowercase, hyphenated, e.g. "mql5", "wfo", "kaggle-gpu") for this text. Respond ONLY with a JSON array of strings, e.g. ["tag1", "tag2"]. Text: ${c.substring(0, 1000)}`;
          const response = (await env.AI.run("@cf/meta/llama-3.1-8b-instruct", {
            messages: [{ role: "user", content: prompt }]
          })) as { response?: string };
          const match = (response?.response || "").match(/\[.*\]/s);
          if (match) {
            const parsed = JSON.parse(match[0]);
            if (Array.isArray(parsed)) {
              autoTags = parsed.map((x) => String(x).toLowerCase().trim().replace(/[^a-z0-9-]/g, "")).filter(Boolean);
            }
          }
        }
      } catch (e) {
        console.error("Auto-tag generation failed:", e);
      }

      const mergedTags = Array.from(new Set([...t, ...autoTags]));
      const id = crypto.randomUUID();
      const now = Date.now();
      const finalTags = dup.status === "flagged" ? [...mergedTags, "duplicate-candidate"] : mergedTags;

      await env.DB.prepare(
        `INSERT INTO entries (id, content, tags, source, created_at, vector_ids) VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(id, c, JSON.stringify(finalTags), s, now, "[]").run();
      await touchSyncMeta(env, id, now, s, null);

      let linkedCount = 0;
      try {
        await storeEntry(env, id, c, finalTags, s, now, dup.embedding);
        // Auto-link to similar entries (Memory Graph)
        linkedCount = await autoLinkEntry(env, id, dup.embedding, now);
      } catch (e) {
        console.error("Vectorize insert failed (non-fatal):", e);
      }

      const linkedNote = linkedCount > 0 ? ` Linked to ${linkedCount} related memory(ies).` : "";

      if (dup.status === "flagged") {
        return {
          content: [{
            type: "text",
            text: `Stored with ID: ${id} — note: similar entry exists (${(dup.score * 100).toFixed(0)}% match, ID: ${dup.matchId}). Tagged as duplicate-candidate.${linkedNote}`,
          }],
        };
      }

      if (dup.status === "skipped") {
        return {
          content: [{
            type: "text",
            text: `Stored with ID: ${id} [⚠ Vectorize unavailable — duplicate check skipped]`,
          }],
        };
      }

      return { content: [{ type: "text", text: `Stored. ID: ${id}${linkedNote}` }] };
    }
  );

  // ── append ───────────────────────────────────────────────────────────────
  server.tool(
    "append",
    "Append new information to an existing entry in your second brain. Use this when something has changed or you have an update to a stored note — preserves the original and adds the update with a timestamp.",
    {
      id: z.string().describe("Entry ID to append to — from recall or list_recent"),
      addition: z.string().min(1).max(MAX_ADDITION_CHARS).describe("The new information to add to the existing entry"),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ id, addition }) => {
      let entryId: string;
      let a: string;

      try {
        entryId = assertText(id, "id", MAX_SYNC_ID_CHARS);
        a = assertText(addition, "addition", MAX_ADDITION_CHARS);
      } catch (e) {
        return toolValidationError(e);
      }

      try {
        const outcome = await appendToEntry(env, entryId, a);
        if (outcome === "not_found") {
          return {
            content: [{ type: "text", text: `No entry found with ID: ${entryId}` }],
          };
        }
      } catch (e) {
        console.error("Append failed:", e);
        return {
          content: [{ type: "text", text: `Append failed: ${(e as Error).message}` }],
        };
      }

      return {
        content: [{
          type: "text",
          text: `Appended to entry ${entryId}. The original content is preserved and your update has been added with today's date.`,
        }],
      };
    }
  );

  // ── recall ───────────────────────────────────────────────────────────────
  server.tool(
    "recall",
    "Semantically search your second brain for relevant notes. Supports multi-hop graph traversal, recency weighting, diversity control, and minimum similarity filtering.",
    {
      query: z.string().min(1).max(MAX_QUERY_CHARS).describe("Natural language search query"),
      topK: z.number().int().min(1).max(20).default(5).describe("Number of results"),
      tag: z.string().min(1).max(MAX_TAG_CHARS).optional().describe("Filter by a specific tag"),
      hops: z.number().int().min(0).max(MAX_HOPS).default(0).describe("Graph traversal depth (0 = semantic only, 1-3 = follow connections)"),
      recency_weight: z.number().min(0).max(1).default(RECENCY_WEIGHT_DEFAULT).describe("Time-decay weight (0 = pure semantic, 1 = pure recency)"),
      diversity: z.number().min(0).max(1).default(0).describe("MMR diversity (0 = off, 0.3-0.5 = balanced, 1 = max diversity)"),
      min_score: z.number().min(0).max(1).default(0).describe("Minimum similarity cutoff (0 = no filter)"),
    },
    { readOnlyHint: true, openWorldHint: false },
    async ({ query, topK, tag, hops, recency_weight, diversity, min_score }) => {
      let q: string;
      let requestedTag: string | undefined;

      try {
        q = assertText(query, "query", MAX_QUERY_CHARS);
        requestedTag = tag ? assertText(tag, "tag", MAX_TAG_CHARS) : undefined;
      } catch (e) {
        return toolValidationError(e);
      }

      let tagFilterIds: Set<string> | null = null;
      if (requestedTag) {
        const { results: tagRows } = await env.DB.prepare(
          `SELECT id FROM entries WHERE tags LIKE ?`
        ).bind(`%"${requestedTag}"%`).all();

        tagFilterIds = new Set((tagRows as Record<string, unknown>[]).map((row) => row.id as string));
        if (!tagFilterIds.size) {
          return { content: [{ type: "text", text: "Nothing found matching that query." }] };
        }
      }

      // ── Semantic search (with graceful degradation) ──
      const queryTopK = requestedTag
        ? MAX_VECTORIZE_TOP_K_WITH_METADATA
        : Math.min(topK * 3, MAX_VECTORIZE_TOP_K_WITH_METADATA);

      let values: number[];
      let allMatches: RecallMatch[];
      let degraded = false;

      try {
        values = await embed(q, env);
      } catch (e) {
        // If embedding fails, fall back to keyword search
        console.error("Embedding failed, falling back to keyword search:", e);
        values = [];
        degraded = true;
      }

      if (!degraded && values.length > 0) {
        const result = await safeVectorizeQuery(env, values, {
          topK: queryTopK,
          returnMetadata: "all",
        });
        allMatches = result.matches;
        degraded = result.degraded;
      } else {
        allMatches = [];
        degraded = true;
      }

      // Fallback to keyword search if Vectorize failed
      if (degraded) {
        allMatches = await keywordFallbackSearch(env, q, topK, requestedTag);
        if (!allMatches.length) {
          return { content: [{ type: "text", text: "Nothing found matching that query. [⚠ Vectorize unavailable — used keyword fallback]" }] };
        }
      }

      if (!allMatches.length) {
        return { content: [{ type: "text", text: "Nothing found matching that query." }] };
      }

      // ── Apply similarity cutoff ──
      if (min_score > 0 && !degraded) {
        allMatches = allMatches.filter((m) => m.score >= min_score);
        if (!allMatches.length) {
          return { content: [{ type: "text", text: `Nothing found above ${(min_score * 100).toFixed(0)}% similarity threshold.` }] };
        }
      }

      // ── Rerank with time decay ──
      const reranked = rerankWithTimeDecay(allMatches, recency_weight);

      // ── Deduplicate by parentId + tag filter ──
      const seen = new Set<string>();
      const deduped = reranked.filter((m) => {
        const parentId = (m.metadata as any)?.parentId ?? m.id;
        if (seen.has(parentId)) return false;
        if (tagFilterIds && !tagFilterIds.has(parentId)) return false;
        seen.add(parentId);
        return true;
      });

      // ── Apply MMR diversity ──
      let selected: typeof deduped;
      if (diversity > 0 && !degraded) {
        const mmrCandidates: MMRCandidate[] = deduped.map((m) => ({
          id: m.id,
          parentId: ((m.metadata as any)?.parentId ?? m.id) as string,
          score: m.score,
          tags: Array.isArray((m.metadata as any)?.tags)
            ? ((m.metadata as any).tags as string[])
            : [],
          metadata: m.metadata,
        }));
        const mmrResult = applyMMR(mmrCandidates, diversity, topK);
        selected = mmrResult.map((c) => ({
          id: c.id,
          score: c.score,
          metadata: c.metadata,
        }));
      } else {
        selected = deduped.slice(0, topK);
      }

      if (!selected.length) {
        return { content: [{ type: "text", text: "Nothing found matching that query." }] };
      }

      // ── Multi-hop graph expansion ──
      let hopEntries: { id: string; score: number; hop: number }[] = [];
      if (hops > 0 && !degraded) {
        const seeds = selected.map((m) => ({
          parentId: ((m.metadata as any)?.parentId ?? m.id) as string,
          score: m.score,
        }));
        hopEntries = await expandWithHops(env, seeds, hops);
      }

      // ── Fetch full content from D1 ──
      const parentIds = selected.map((m) => ((m.metadata as any)?.parentId ?? m.id) as string);
      const hopIds = hopEntries.map((h) => h.id);
      const allIds = [...new Set([...parentIds, ...hopIds])];
      const placeholders = allIds.map(() => "?").join(", ");

      const { results: d1Rows } = await env.DB.prepare(
        `SELECT id, content, tags, source, created_at FROM entries WHERE id IN (${placeholders})`
      ).bind(...allIds).all() as { results: Record<string, unknown>[] };
      const d1Map = new Map(d1Rows.map((row) => [row.id as string, row]));

      // ── Format seed results ──
      const parts: string[] = [];

      const seedBlocks = selected.map((m, i) => {
        const meta = m.metadata as Record<string, any>;
        const parentId = (meta?.parentId ?? m.id) as string;
        const row = d1Map.get(parentId);
        const score = (m.score * 100).toFixed(0);
        const updateLabel = meta?.isUpdate ? " [updated]" : "";

        if (row) {
          const date = typeof row.created_at === "number" ? new Date(row.created_at as number).toLocaleDateString() : "?";
          const tags = safeJsonArray(row.tags);
          const tagList = tags.length ? ` [${tags.join(", ")}]` : "";
          const src = row.source ? ` · ${row.source as string}` : "";
          const snippet = truncateSnippet(String(row.content ?? ""), RECALL_SNIPPET_MAX_CHARS).text;
          return `${i + 1}. [${date}${src}${tagList}] (${degraded ? "keyword" : `${score}%`} match)${updateLabel}\nID: ${parentId}\n${snippet}`;
        }

        const date = meta?.created_at ? new Date(meta.created_at as number).toLocaleDateString() : "?";
        const tagList = Array.isArray(meta?.tags) && meta.tags.length ? ` [${(meta.tags as string[]).join(", ")}]` : "";
        const src = meta?.source ? ` · ${meta.source}` : "";
        const chunkLabel = meta?.totalChunks > 1 ? ` (chunk ${meta.chunkIndex + 1}/${meta.totalChunks})` : "";
        const snippet = truncateSnippet(String(meta?.content ?? ""), RECALL_SNIPPET_MAX_CHARS).text;
        return `${i + 1}. [${date}${src}${tagList}] (${score}% match)${chunkLabel}${updateLabel}\nID: ${parentId}\n${snippet}`;
      });

      const degradedNotice = degraded ? "\n[⚠ Vectorize unavailable — results from keyword fallback]" : "";
      const totalBudget = RECALL_RESPONSE_MAX_CHARS - (degradedNotice ? degradedNotice.length + 1 : 0);

      const seedPacked = packWithinBudget(
        seedBlocks,
        totalBudget,
        (n) => `\n\n[truncated: ${n} additional result(s) omitted — narrow query or call get(id)]`
      );
      parts.push(seedPacked.text);

      // ── Format hop results (if any and within budget) ──
      if (hopEntries.length && seedPacked.omitted === 0) {
        const hopBlocks = hopEntries
          .sort((a, b) => b.score - a.score)
          .slice(0, topK)
          .map((h, i) => {
            const row = d1Map.get(h.id);
            if (!row) return null;
            const date = typeof row.created_at === "number" ? new Date(row.created_at as number).toLocaleDateString() : "?";
            const tags = safeJsonArray(row.tags);
            const tagList = tags.length ? ` [${tags.join(", ")}]` : "";
            const src = row.source ? ` · ${row.source as string}` : "";
            const snippet = truncateSnippet(String(row.content ?? ""), RECALL_HOP_SNIPPET_MAX_CHARS).text;
            return `  ↳ ${i + 1}. [${date}${src}${tagList}] (hop ${h.hop}, ${(h.score * 100).toFixed(0)}% graph score)\n  ID: ${h.id}\n  ${snippet}`;
          })
          .filter((item): item is string => Boolean(item));

        if (hopBlocks.length) {
          const hopHeader = `\n── Connected memories (via graph, ${hops} hop${hops > 1 ? "s" : ""}) ──\n`;
          const remainingBudget = totalBudget - seedPacked.text.length - hopHeader.length - 1;
          if (remainingBudget > 0) {
            const hopPacked = packWithinBudget(
              hopBlocks,
              remainingBudget,
              (n) => `\n\n[truncated: ${n} additional connected memory(ies) omitted]`,
              false
            );
            if (hopPacked.text) {
              parts.push(`${hopHeader}${hopPacked.text}`);
            }
          }
        }
      }

      if (degradedNotice) {
        parts.push(degradedNotice);
      }

      return { content: [{ type: "text", text: parts.join("\n") }] };
    }
  );

  // ── get ──────────────────────────────────────────────────────────────────
  server.tool(
    "get",
    "Retrieve the full, untruncated content and metadata of a single memory entry by ID.",
    { id: z.string().min(1).max(MAX_SYNC_ID_CHARS).describe("Entry ID from recall, list_recent, or connections") },
    { readOnlyHint: true, openWorldHint: false },
    async ({ id }) => {
      let entryId: string;
      try {
        entryId = assertText(id, "id", MAX_SYNC_ID_CHARS);
      } catch (e) {
        return toolValidationError(e);
      }

      const row = await env.DB.prepare(
        `SELECT id, content, tags, source, created_at FROM entries WHERE id = ?`
      ).bind(entryId).first() as Record<string, unknown> | null;

      if (!row) {
        return toolText(`No entry found with ID: ${entryId}`);
      }

      const date = typeof row.created_at === "number" ? new Date(row.created_at).toLocaleDateString() : "?";
      const tags = safeJsonArray(row.tags);
      const tagStr = tags.length ? ` · ${tags.join(", ")}` : "";
      const src = row.source ? ` · ${String(row.source)}` : "";
      return toolText(`[${date}${src}${tagStr}]\nID: ${row.id as string}\n${row.content as string}`);
    }
  );

  // ── link ─────────────────────────────────────────────────────────────────
  server.tool(
    "link",
    "Create a connection between two memories in the knowledge graph. Links are bidirectional.",
    {
      source_id: z.string().describe("First entry ID"),
      target_id: z.string().describe("Second entry ID"),
      relation: z.enum(VALID_RELATIONS).default("related").describe("Relationship type: related, extends, contradicts, depends_on"),
    },
    { readOnlyHint: false, openWorldHint: false },
    async ({ source_id, target_id, relation }) => {
      if (source_id === target_id) {
        return toolText("Cannot link an entry to itself.");
      }

      // Verify both entries exist
      const { results: rows } = await env.DB.prepare(
        `SELECT id FROM entries WHERE id IN (?, ?)`
      ).bind(source_id, target_id).all();

      const foundIds = new Set((rows as Record<string, unknown>[]).map((r) => r.id as string));
      if (!foundIds.has(source_id)) return toolText(`Entry not found: ${source_id}`);
      if (!foundIds.has(target_id)) return toolText(`Entry not found: ${target_id}`);

      const now = Date.now();
      const stmt = env.DB.prepare(
        `INSERT OR REPLACE INTO edges (source_id, target_id, relation, weight, created_at) VALUES (?, ?, ?, 1.0, ?)`
      );

      await env.DB.batch([
        stmt.bind(source_id, target_id, relation, now),
        stmt.bind(target_id, source_id, relation, now),
      ]);

      return toolText(`Linked ${source_id} ↔ ${target_id} (${relation})`);
    }
  );

  // ── connections ──────────────────────────────────────────────────────────
  server.tool(
    "connections",
    "Show memories connected to a given entry in the knowledge graph.",
    {
      id: z.string().describe("Entry ID to explore connections for"),
      depth: z.number().int().min(1).max(MAX_CONNECTIONS_DEPTH).default(1).describe("How many hops to traverse (1 = direct, 2-3 = extended)"),
    },
    { readOnlyHint: true, openWorldHint: false },
    async ({ id, depth }) => {
      // Verify entry exists
      const entry = await env.DB.prepare(
        `SELECT id, content FROM entries WHERE id = ?`
      ).bind(id).first() as Record<string, unknown> | null;

      if (!entry) return toolText(`Entry not found: ${id}`);

      const conns = await getConnections(env, id, depth);

      if (!conns.length) {
        return toolText(`No connections found for entry ${id}.`);
      }

      const text = conns.map((c, i) => {
        const hopLabel = c.hop > 1 ? ` (${c.hop} hops away)` : "";
        return `${i + 1}. [${c.relation}, weight: ${c.weight.toFixed(2)}]${hopLabel}\n   ID: ${c.id}\n   ${c.content}`;
      }).join("\n\n");

      return toolText(`Connections for ${id} (depth ${depth}):\n\n${text}`);
    }
  );

  // ── list_recent ──────────────────────────────────────────────────────────
  server.tool(
    "list_recent",
    "List the most recent entries from your second brain",
    {
      n: z.number().int().min(1).max(50).default(10),
      tag: z.string().min(1).max(MAX_TAG_CHARS).optional(),
    },
    { readOnlyHint: true, openWorldHint: false },
    async ({ n, tag }) => {
      let requestedTag: string | undefined;
      try {
        requestedTag = tag ? assertText(tag, "tag", MAX_TAG_CHARS) : undefined;
      } catch (e) {
        return toolValidationError(e);
      }

      let q = `SELECT id, content, tags, source, created_at FROM entries`;
      const p: (string | number)[] = [];
      if (requestedTag) { q += ` WHERE tags LIKE ?`; p.push(`%"${requestedTag}"%`); }
      q += ` ORDER BY created_at DESC LIMIT ?`; p.push(n);

      const { results } = await env.DB.prepare(q).bind(...p).all();

      if (!results.length) {
        return { content: [{ type: "text", text: "No entries found." }] };
      }

      const rowBlocks = (results as Record<string, any>[]).map((row, i) => {
        const date = new Date(row.created_at as number).toLocaleDateString();
        const tags = safeJsonArray(row.tags);
        const tagStr = tags.length ? ` · ${tags.join(", ")}` : "";
        const snippet = truncateSnippet(String(row.content ?? ""), LIST_RECENT_SNIPPET_MAX_CHARS).text;
        return `${i + 1}. [${date} · ${row.source}${tagStr}]\nID: ${row.id as string}\n${snippet}`;
      });

      const packed = packWithinBudget(
        rowBlocks,
        LIST_RECENT_RESPONSE_MAX_CHARS,
        (omitted) => `\n\n[truncated: ${omitted} additional entr${omitted === 1 ? "y" : "ies"} omitted — lower n or call get(id)]`
      );
      return { content: [{ type: "text", text: packed.text }] };
    }
  );

  // ── forget ───────────────────────────────────────────────────────────────
  if (allowDelete) server.tool(
    "forget",
    "Delete an entry from your second brain by ID. Also removes all graph connections.",
    { id: z.string().describe("Entry ID from recall or list_recent") },
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async ({ id }) => {
      const row = await env.DB.prepare(
        `SELECT vector_ids, source FROM entries WHERE id = ?`
      ).bind(id).first() as Record<string, unknown> | null;
      const trackedVectorIds = safeJsonArray(row?.vector_ids);

      const deletedAt = Date.now();

      // Delete entry from D1
      await env.DB.prepare(`DELETE FROM entries WHERE id = ?`).bind(id).run();
      await touchSyncMeta(env, id, deletedAt, String(row?.source || "cloud"), deletedAt);

      // Cascade: delete all edges involving this entry
      let edgesDeleted = 0;
      try {
        const result = await env.DB.prepare(
          `DELETE FROM edges WHERE source_id = ? OR target_id = ?`
        ).bind(id, id).run();
        edgesDeleted = result.meta?.changes ?? 0;
      } catch (e) {
        console.error("Edge deletion failed (non-fatal):", e);
      }

      // Delete vectors from Vectorize
      await deleteVectorsWithRetryQueue(env, trackedVectorIds.length ? trackedVectorIds : legacyCandidateVectorIds(id));

      return { content: [{ type: "text", text: `Deleted entry ${id}, ${trackedVectorIds.length} vector(s), and ${edgesDeleted} edge(s)` }] };
    }
  );

  return server;
}

async function applySyncRecord(env: Env, raw: Record<string, unknown>) {
  const id = assertSyncId(raw.id);
  const updatedAt = assertSyncTimestamp(raw.updated_at, "updated_at");
  const deletedAt = raw.deleted_at === undefined || raw.deleted_at === null
    ? null
    : assertSyncTimestamp(raw.deleted_at, "deleted_at");
  const origin = normalizeSource(raw.origin, "local-sync");

  const existingMeta = await env.DB.prepare(
    `SELECT updated_at, deleted_at FROM sync_meta WHERE entry_id = ?`
  ).bind(id).first() as Record<string, unknown> | null;

  const existingUpdatedAt = typeof existingMeta?.updated_at === "number"
    ? existingMeta.updated_at
    : Number(existingMeta?.updated_at || 0);

  if (existingUpdatedAt > updatedAt) {
    return { id, status: "stale", remote_updated_at: existingUpdatedAt };
  }

  if (existingUpdatedAt === updatedAt) {
    return { id, status: "unchanged", remote_updated_at: existingUpdatedAt };
  }

  if (deletedAt !== null) {
    const delBatch = await env.DB.batch([
      env.DB.prepare(`SELECT vector_ids FROM entries WHERE id = ?`).bind(id),
      env.DB.prepare(
        `DELETE FROM entries
         WHERE id = ?
           AND NOT EXISTS (SELECT 1 FROM sync_meta WHERE entry_id = ? AND updated_at >= ?)`
      ).bind(id, id, updatedAt),
      env.DB.prepare(
        `DELETE FROM edges
         WHERE (source_id = ? OR target_id = ?)
           AND NOT EXISTS (SELECT 1 FROM sync_meta WHERE entry_id = ? AND updated_at >= ?)`
      ).bind(id, id, id, updatedAt),
      env.DB.prepare(
        `INSERT INTO sync_meta (entry_id, updated_at, origin, deleted_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(entry_id) DO UPDATE SET
           updated_at = excluded.updated_at,
           origin = excluded.origin,
           deleted_at = excluded.deleted_at
         WHERE sync_meta.updated_at < excluded.updated_at`
      ).bind(id, updatedAt, origin, deletedAt),
    ]);

    const metaCommitted = (delBatch[3]?.meta?.changes ?? 0) > 0;
    if (!metaCommitted) {
      const latestMeta = await env.DB.prepare(
        `SELECT updated_at FROM sync_meta WHERE entry_id = ?`
      ).bind(id).first() as Record<string, unknown> | null;
      const latestUpdatedAt = typeof latestMeta?.updated_at === "number"
        ? latestMeta.updated_at
        : Number(latestMeta?.updated_at || existingUpdatedAt);
      return {
        id,
        status: latestUpdatedAt > updatedAt ? "stale" : "unchanged",
        remote_updated_at: latestUpdatedAt,
      };
    }

    const commitRow = (delBatch[0]?.results?.[0] as Record<string, unknown> | undefined) ?? null;
    if (commitRow) {
      const trackedIds = safeJsonArray(commitRow.vector_ids);
      await deleteVectorsWithRetryQueue(env, trackedIds.length ? trackedIds : legacyCandidateVectorIds(id));
    }
    return { id, status: "deleted", remote_updated_at: updatedAt };
  }

  const content = assertText(raw.content, "content", MAX_CONTENT_CHARS);
  const tags = normalizeTags(raw.tags);
  const source = normalizeSource(raw.source, "local-sync");
  const createdAt = assertSyncTimestamp(raw.created_at, "created_at");
  if (updatedAt < createdAt) {
    throw new ValidationError("updated_at must be greater than or equal to created_at");
  }

  const previous = await env.DB.prepare(
    `SELECT vector_ids FROM entries WHERE id = ?`
  ).bind(id).first() as Record<string, unknown> | null;
  const previousVectorIds = safeJsonArray(previous?.vector_ids);

  // Embed and upsert revision-scoped vectors BEFORE mutating D1 or sync_meta so
  // AI/Vectorize failures remain retryable with the exact same updated_at timestamp.
  const chunks = chunkText(content);
  const newVectorIds = await expectedVectorIdsForEntry(id, content, tags, source, chunks.length);
  let dupEmbedding: number[];

  try {
    const canReuseSample = chunks.length === 1 && content.length <= CHUNK_MAX_CHARS;
    if (canReuseSample) {
      dupEmbedding = await embed(content, env);
      await upsertVectors(env, [{
        id: newVectorIds[0],
        values: dupEmbedding,
        metadata: {
          content: chunks[0].slice(0, 512),
          parentId: id,
          chunkIndex: 0,
          totalChunks: 1,
          tags,
          source,
          created_at: createdAt,
        },
      }]);
    } else {
      const [sampleEmbedding, chunkEmbeddings] = await Promise.all([
        embed(getDuplicateCheckSample(content), env),
        embedTextsInBatches(chunks, env),
      ]);
      dupEmbedding = sampleEmbedding;
      const vectors: VectorizeVector[] = chunks.map((chunk, i) => ({
        id: newVectorIds[i],
        values: chunkEmbeddings[i],
        metadata: {
          content: chunk.slice(0, 512),
          parentId: id,
          chunkIndex: i,
          totalChunks: chunks.length,
          tags,
          source,
          created_at: createdAt,
        },
      }));
      await upsertVectors(env, vectors);
    }
  } catch (e) {
    console.error("Sync upsert embedding/vectorize failed (retryable):", e);
    return {
      id,
      status: "retry",
      remote_updated_at: existingUpdatedAt,
      error: (e as Error).message,
    };
  }

  const batchResults = await env.DB.batch([
    env.DB.prepare(`SELECT vector_ids FROM entries WHERE id = ?`).bind(id),
    env.DB.prepare(
      `INSERT INTO entries (id, content, tags, source, created_at, vector_ids)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM sync_meta WHERE entry_id = ? AND updated_at >= ?)
       ON CONFLICT(id) DO UPDATE SET
         content = excluded.content,
         tags = excluded.tags,
         source = excluded.source,
         created_at = excluded.created_at,
         vector_ids = excluded.vector_ids`
    ).bind(id, content, JSON.stringify(tags), source, createdAt, JSON.stringify(newVectorIds), id, updatedAt),
    env.DB.prepare(
      `DELETE FROM edges
       WHERE (source_id = ? OR target_id = ?)
         AND NOT EXISTS (SELECT 1 FROM sync_meta WHERE entry_id = ? AND updated_at >= ?)`
    ).bind(id, id, id, updatedAt),
    env.DB.prepare(
      `INSERT INTO sync_meta (entry_id, updated_at, origin, deleted_at)
       VALUES (?, ?, ?, NULL)
       ON CONFLICT(entry_id) DO UPDATE SET
         updated_at = excluded.updated_at,
         origin = excluded.origin,
         deleted_at = NULL
       WHERE sync_meta.updated_at < excluded.updated_at`
    ).bind(id, updatedAt, origin),
  ]);

  const metaCommitted = (batchResults[3]?.meta?.changes ?? 0) > 0;
  if (!metaCommitted) {
    const [latestMeta, latestEntry] = await Promise.all([
      env.DB.prepare(`SELECT updated_at FROM sync_meta WHERE entry_id = ?`).bind(id).first() as Promise<Record<string, unknown> | null>,
      env.DB.prepare(`SELECT vector_ids FROM entries WHERE id = ?`).bind(id).first() as Promise<Record<string, unknown> | null>,
    ]);
    const latestUpdatedAt = typeof latestMeta?.updated_at === "number"
      ? latestMeta.updated_at
      : Number(latestMeta?.updated_at || existingUpdatedAt);
    const currentSet = new Set(safeJsonArray(latestEntry?.vector_ids));
    const uncommitted = newVectorIds.filter((vid) => !currentSet.has(vid));
    if (uncommitted.length) {
      await deleteVectorsWithRetryQueue(env, uncommitted);
    }
    return {
      id,
      status: latestUpdatedAt > updatedAt ? "stale" : "unchanged",
      remote_updated_at: latestUpdatedAt,
    };
  }

  const commitTimeRow = (batchResults[0]?.results?.[0] as Record<string, unknown> | undefined) ?? null;
  const commitTimePreviousIds = safeJsonArray(commitTimeRow?.vector_ids);
  const newIdSet = new Set(newVectorIds);
  const oldIdsToClean = commitTimeRow
    ? (commitTimePreviousIds.length > 0 ? commitTimePreviousIds : legacyCandidateVectorIds(id))
    : [];
  const stalePreviousIds = oldIdsToClean.filter((vid) => !newIdSet.has(vid));
  if (stalePreviousIds.length) {
    await deleteVectorsWithRetryQueue(env, stalePreviousIds);
  }

  try {
    await autoLinkEntry(env, id, dupEmbedding, updatedAt);
  } catch (e) {
    console.error("Sync upsert auto-link failed (non-fatal):", e);
  }

  return { id, status: previous ? "updated" : "inserted", remote_updated_at: updatedAt };
}

async function listSyncChanges(
  env: Env,
  afterMs: number,
  afterId: string,
  limit: number
) {
  const { results } = await env.DB.prepare(
    `SELECT
       m.entry_id AS id,
       m.updated_at,
       m.origin,
       m.deleted_at,
       e.content,
       e.tags,
       e.source,
       e.created_at
     FROM sync_meta m
     LEFT JOIN entries e ON e.id = m.entry_id
     WHERE (m.updated_at > ? OR (m.updated_at = ? AND m.entry_id > ?))
     ORDER BY m.updated_at ASC, m.entry_id ASC
     LIMIT ?`
  ).bind(afterMs, afterMs, afterId, limit).all();

  const records = (results as Record<string, unknown>[]).map((row) => ({
    id: row.id,
    updated_at: Number(row.updated_at),
    origin: row.origin,
    deleted_at: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
    content: row.content ?? null,
    tags: row.tags === null || row.tags === undefined ? [] : safeJsonArray(row.tags),
    source: row.source ?? null,
    created_at: row.created_at === null || row.created_at === undefined ? null : Number(row.created_at),
  }));

  const last = records.at(-1);
  return {
    records,
    next_after_ms: last?.updated_at ?? afterMs,
    next_after_id: last?.id ?? afterId,
    has_more: records.length === limit,
  };
}

// ─── Main handler ─────────────────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (isOAuthRoute(url.pathname)) {
      return handleOAuth(request, env, ctx, async (req, bindings, context) => {
        const largeBodyResponse = rejectLargeBody(req);
        if (largeBodyResponse) return largeBodyResponse;
        context.waitUntil(ensureDatabase(bindings).catch((e) => console.error("Database initialization failed:", e)));
        return createMcpHandler(buildMcpServer(bindings, false), { route: "/mcp/oauth" })(req, bindings, context);
      });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    ctx.waitUntil(
      ensureDatabase(env).catch((e) => console.error("Async database initialization failed:", e))
    );

    // ── GET /health (no auth — for monitoring) ──
    if (url.pathname === "/health" && request.method === "GET") {
      const health: Record<string, unknown> = {
        version: "2.2.0",
        timestamp: new Date().toISOString(),
      };

      // Check D1 database
      try {
        await ensureDatabase(env);
        const { results } = await env.DB.prepare("SELECT COUNT(*) as count FROM entries").all();
        const entryCount = (results[0] as any)?.count ?? 0;

        const { results: edgeResults } = await env.DB.prepare("SELECT COUNT(*) as count FROM edges").all();
        const edgeCount = (edgeResults[0] as any)?.count ?? 0;

        health.database = { ok: true, entries_count: entryCount };
        health.graph = { ok: true, edges_count: edgeCount };
      } catch (e) {
        health.database = { ok: false, error: (e as Error).message };
        health.graph = { ok: false, error: "Database unavailable" };
      }

      // Check Vectorize index
      try {
        const testVec = new Array(EMBEDDING_DIMENSIONS).fill(0);
        testVec[0] = 1;
        await env.VECTORIZE.query(testVec, { topK: 1 });
        health.vectorize = { ok: true };
      } catch (e) {
        health.vectorize = { ok: false, error: (e as Error).message };
      }

      const dbOk = (health.database as any)?.ok === true;
      const vecOk = (health.vectorize as any)?.ok === true;

      health.status = dbOk && vecOk ? "healthy" : dbOk ? "degraded" : "error";

      return json(health, dbOk ? 200 : 503);
    }

    // POST /capture
    if (url.pathname === "/capture" && request.method === "POST") {
      if (!isAuthorized(request, env)) return json({ error: "Unauthorized" }, 401);
      const largeBodyResponse = rejectLargeBody(request);
      if (largeBodyResponse) return largeBodyResponse;

      let body: Record<string, unknown>;
      try {
        body = await readJsonObject(request);
      } catch (e) {
        if (e instanceof ValidationError) return json({ error: e.message }, e.status);
        throw e;
      }

      let c: string;
      let t: string[];
      let s: string;
      try {
        c = assertText(body.content, "content", MAX_CONTENT_CHARS);
        t = normalizeTags(body.tags);
        s = normalizeSource(body.source, "api");
      } catch (e) {
        if (e instanceof ValidationError) return json({ error: e.message }, e.status);
        throw e;
      }

      const dup = await checkDuplicate(c, env);

      if (dup.status === "blocked") {
        return json({
          ok: false,
          duplicate: true,
          matchId: dup.matchId,
          score: parseFloat((dup.score * 100).toFixed(1)),
          message: "Near-exact duplicate detected — not stored",
        });
      }

      const id = crypto.randomUUID();
      const now = Date.now();
      const finalTags = dup.status === "flagged" ? [...t, "duplicate-candidate"] : t;

      await env.DB.prepare(
        `INSERT INTO entries (id, content, tags, source, created_at, vector_ids) VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(id, c, JSON.stringify(finalTags), s, now, "[]").run();
      await touchSyncMeta(env, id, now, s, null);

      ctx.waitUntil(
        (async () => {
          try {
            await storeEntry(env, id, c, finalTags, s, now, dup.embedding);
            await autoLinkEntry(env, id, dup.embedding, now);
          } catch (e) {
            console.error("Async embed/link failed:", e);
          }
        })()
      );

      if (dup.status === "flagged") {
        return json({
          ok: true,
          id,
          warning: "similar",
          matchId: dup.matchId,
          score: parseFloat((dup.score * 100).toFixed(1)),
          message: "Stored but similar entry exists — tagged as duplicate-candidate",
        });
      }

      return json({ ok: true, id });
    }

    // GET /list
    if (url.pathname === "/list" && request.method === "GET") {
      if (!isAuthorized(request, env)) return json({ error: "Unauthorized" }, 401);
      const requestedN = parseInt(url.searchParams.get("n") ?? "20", 10);
      const n = Number.isFinite(requestedN) ? Math.min(Math.max(requestedN, 1), 100) : 20;
      const { results } = await env.DB.prepare(
        `SELECT id, content, tags, source, created_at FROM entries ORDER BY created_at DESC LIMIT ?`
      ).bind(n).all();
      return json(results);
    }

    // GET /sync/changes — authenticated incremental export for the local replica.
    if (url.pathname === "/sync/changes" && request.method === "GET") {
      if (!isAuthorized(request, env)) return json({ error: "Unauthorized" }, 401);
      await ensureDatabase(env);

      const rawAfterMs = Number(url.searchParams.get("after_ms") ?? "0");
      const afterMs = Number.isSafeInteger(rawAfterMs) && rawAfterMs >= 0 ? rawAfterMs : 0;
      const afterId = (url.searchParams.get("after_id") ?? "").slice(0, MAX_SYNC_ID_CHARS);
      const rawLimit = Number(url.searchParams.get("limit") ?? "100");
      const limit = Number.isSafeInteger(rawLimit)
        ? Math.min(Math.max(rawLimit, 1), 500)
        : 100;

      return json(await listSyncChanges(env, afterMs, afterId, limit));
    }

    // POST /sync/upsert — idempotent batch replication from the local primary.
    if (url.pathname === "/sync/upsert" && request.method === "POST") {
      if (!isAuthorized(request, env)) return json({ error: "Unauthorized" }, 401);
      const largeBodyResponse = rejectLargeBody(request);
      if (largeBodyResponse) return largeBodyResponse;
      await ensureDatabase(env);

      let body: Record<string, unknown>;
      try {
        body = await readJsonObject(request);
      } catch (e) {
        if (e instanceof ValidationError) return json({ error: e.message }, e.status);
        throw e;
      }

      if (!Array.isArray(body.records)) {
        return json({ error: "records must be an array" }, 400);
      }
      if (body.records.length > MAX_SYNC_BATCH_SIZE) {
        return json({ error: `Too many sync records. Limit: ${MAX_SYNC_BATCH_SIZE}` }, 413);
      }

      const outcomes = [];
      try {
        for (const item of body.records) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            throw new ValidationError("each sync record must be an object");
          }
          outcomes.push(await applySyncRecord(env, item as Record<string, unknown>));
        }
      } catch (e) {
        if (e instanceof ValidationError) return json({ error: e.message }, e.status);
        throw e;
      }

      return json({ ok: true, outcomes });
    }

    // POST /admin/compact — cursor-based Tier 1 compaction & tombstone cleanup (never modifies sync_meta)
    if (url.pathname === "/admin/compact" && request.method === "POST") {
      if (!isAuthorized(request, env)) return json({ error: "Unauthorized" }, 401);
      const largeBodyResponse = rejectLargeBody(request);
      if (largeBodyResponse) return largeBodyResponse;
      await ensureDatabase(env);

      let body: Record<string, unknown>;
      try {
        body = await readJsonObject(request);
      } catch (e) {
        if (e instanceof ValidationError) return json({ error: e.message }, e.status);
        throw e;
      }

      if (body.after_id !== undefined && typeof body.after_id !== "string") {
        return json({ error: "after_id must be a string" }, 400);
      }
      const afterId = typeof body.after_id === "string" ? body.after_id.slice(0, MAX_SYNC_ID_CHARS) : "";

      const limit = body.limit === undefined ? 10 : Number(body.limit);
      if (typeof (body.limit ?? 10) !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_COMPACT_BATCH_SIZE) {
        return json({ error: `limit must be an integer between 1 and ${MAX_COMPACT_BATCH_SIZE}` }, 400);
      }

      if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") {
        return json({ error: "dry_run must be a boolean" }, 400);
      }
      if (body.only_needed !== undefined && typeof body.only_needed !== "boolean") {
        return json({ error: "only_needed must be a boolean" }, 400);
      }
      if (body.clean_tombstones !== undefined && typeof body.clean_tombstones !== "boolean") {
        return json({ error: "clean_tombstones must be a boolean" }, 400);
      }

      const dryRun = body.dry_run === true;
      const onlyNeeded = body.only_needed !== false;
      const cleanTombstones = body.clean_tombstones === true;
      const pendingDeletesDrained = dryRun ? 0 : await drainPendingVectorDeletes(env, 100);

      if (cleanTombstones) {
        const { results: tombRows } = await env.DB.prepare(
          `SELECT m.entry_id
           FROM sync_meta m
           LEFT JOIN entries e ON e.id = m.entry_id
           WHERE m.deleted_at IS NOT NULL AND e.id IS NULL AND m.entry_id > ?
           ORDER BY m.entry_id ASC
           LIMIT ?`
        ).bind(afterId, limit).all() as { results: Record<string, unknown>[] };

        const tombIds = tombRows.map((r) => String(r.entry_id));
        const candidateIds = tombIds.flatMap((tid) => legacyCandidateVectorIds(tid));
        let deletedCount = 0;
        if (!dryRun && candidateIds.length > 0) {
          deletedCount = await deleteVectorsWithRetryQueue(env, candidateIds);
        }

        const nextAfterId = tombIds.at(-1) ?? afterId;
        return json({
          ok: true,
          mode: "clean_tombstones",
          dry_run: dryRun,
          tombstones_checked: tombIds.length,
          candidate_ids_deleted: deletedCount,
          pending_deletes_drained: pendingDeletesDrained,
          next_after_id: nextAfterId,
          has_more: tombIds.length === limit,
        });
      }

      const { results: rows } = await env.DB.prepare(
        `SELECT id, content, tags, source, created_at, vector_ids
         FROM entries
         WHERE id > ?
         ORDER BY id ASC
         LIMIT ?`
      ).bind(afterId, limit).all() as { results: Record<string, unknown>[] };

      let compacted = 0;
      let skipped = 0;
      let skippedConcurrent = 0;
      let vectorsBefore = 0;
      let vectorsAfter = 0;
      let deletedVectors = 0;
      const errors: { id: string; error: string }[] = [];

      for (const row of rows) {
        const id = String(row.id);
        const content = String(row.content ?? "");
        const tags = safeJsonArray(row.tags);
        const source = String(row.source ?? "api");
        const createdAt = typeof row.created_at === "number" ? row.created_at : Number(row.created_at || Date.now());
        const oldIds = safeJsonArray(row.vector_ids);

        const chunks = chunkText(content);
        const expectedIds = await expectedVectorIdsForEntry(id, content, tags, source, chunks.length);
        const isRevMatch =
          oldIds.length > 0 &&
          oldIds.length === expectedIds.length &&
          oldIds.every((v, idx) => v === expectedIds[idx]);
        const isLegacyCleanSingle =
          chunks.length === 1 &&
          oldIds.length === 1 &&
          oldIds[0] === id;
        const alreadyCompacted = isRevMatch || isLegacyCleanSingle;

        if (onlyNeeded && alreadyCompacted) {
          skipped++;
          continue;
        }

        vectorsBefore += oldIds.length;
        vectorsAfter += expectedIds.length;

        if (dryRun) {
          compacted++;
          continue;
        }

        try {
          const oldIdsToClean = oldIds.length > 0 ? oldIds : legacyCandidateVectorIds(id);
          const result = await storeEntry(env, id, content, tags, source, createdAt, undefined, oldIdsToClean, content);
          if (result.conflicted) {
            skippedConcurrent++;
          } else {
            compacted++;
            deletedVectors += result.deletedCount;
          }
        } catch (e) {
          errors.push({ id, error: (e as Error).message });
        }
      }

      const nextAfterId = rows.length ? String(rows[rows.length - 1].id) : afterId;
      return json({
        ok: errors.length === 0,
        mode: "compact",
        dry_run: dryRun,
        processed: rows.length,
        compacted,
        skipped,
        skipped_concurrent: skippedConcurrent,
        vectors_before: vectorsBefore,
        vectors_after: vectorsAfter,
        deleted_vectors: deletedVectors,
        pending_deletes_drained: pendingDeletesDrained,
        next_after_id: nextAfterId,
        has_more: rows.length === limit,
        errors,
      });
    }

    // /mcp
    if (url.pathname === "/mcp") {
      if (!isAuthorized(request, env)) return json({ error: "Unauthorized" }, 401);
      const largeBodyResponse = rejectLargeBody(request);
      if (largeBodyResponse) return largeBodyResponse;

      const server = buildMcpServer(env);
      return createMcpHandler(server)(request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  },
};
