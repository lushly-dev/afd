-- #117: a deprecation plan on nodes (the day a node goes away and the node that
-- replaces it) and rule check snapshots, so the Health lens has true history.
-- #118: specimen role maps, one per tree root.
-- Additive and safe on existing data: the new columns are nullable, so existing
-- nodes have no plan, and the new tables start empty. Every statement is
-- idempotent. Same statements as POSTGRES_LENS_FOLLOW_UPS_UPGRADE in
-- packages/core/src/db/postgres.ts.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS sunset_at TEXT;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS replaced_by TEXT;

CREATE TABLE IF NOT EXISTS check_snapshots (
  id TEXT PRIMARY KEY,
  root_id TEXT,
  taken_at TIMESTAMPTZ NOT NULL,
  nodes INTEGER NOT NULL,
  counts JSONB NOT NULL,
  issues JSONB NOT NULL,
  actor TEXT
);

CREATE INDEX IF NOT EXISTS idx_check_snapshots_taken ON check_snapshots(taken_at);

CREATE TABLE IF NOT EXISTS specimen_maps (
  root_id TEXT PRIMARY KEY,
  map JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  updated_by TEXT
);
