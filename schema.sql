-- Run with: wrangler d1 execute second-brain-db --file=schema.sql

CREATE TABLE IF NOT EXISTS entries (
  id          TEXT PRIMARY KEY,
  content     TEXT NOT NULL,
  tags        TEXT NOT NULL DEFAULT '[]',  -- JSON array
  source      TEXT NOT NULL DEFAULT 'api', -- 'phone', 'browser', 'voice', 'claude', 'api'
  created_at  INTEGER NOT NULL,            -- Unix ms timestamp
  vector_ids  TEXT NOT NULL DEFAULT '[]'   -- JSON array of Vectorize IDs
);

CREATE INDEX IF NOT EXISTS idx_entries_created_at ON entries(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_entries_source ON entries(source);

-- Memory Graph: bidirectional edges between entries
CREATE TABLE IF NOT EXISTS edges (
  source_id   TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  relation    TEXT NOT NULL DEFAULT 'related',  -- 'related', 'extends', 'contradicts', 'depends_on'
  weight      REAL NOT NULL DEFAULT 1.0,        -- Edge strength (0.0 - 1.0)
  created_at  INTEGER NOT NULL,                 -- Unix ms timestamp
  PRIMARY KEY (source_id, target_id)
);

CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id);

-- Replica metadata for bidirectional local/global sync. The entry payload stays
-- in `entries`; tombstones live here after a cloud or local delete.
CREATE TABLE IF NOT EXISTS sync_meta (
  entry_id    TEXT PRIMARY KEY,
  updated_at  INTEGER NOT NULL,
  origin      TEXT NOT NULL DEFAULT 'cloud',
  deleted_at  INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sync_meta_updated_at ON sync_meta(updated_at, entry_id);

INSERT OR IGNORE INTO sync_meta (entry_id, updated_at, origin, deleted_at)
SELECT id, created_at, source, NULL FROM entries;
