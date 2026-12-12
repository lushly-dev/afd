-- #3633 (Hosted Violet phase E2): protected nodes and change proposals.
-- Additive and idempotent: existing nodes default to unprotected (FALSE), and
-- proposals start empty. Mirrors POSTGRES_PROPOSALS_UPGRADE in violet-core.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS protected BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  changes JSONB NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  proposed_by TEXT NOT NULL,
  proposed_at TIMESTAMPTZ NOT NULL,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  declined_by TEXT,
  declined_at TIMESTAMPTZ,
  decline_reason TEXT,
  stale_at TIMESTAMPTZ,
  revert_of TEXT,
  impact JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals(status);
CREATE INDEX IF NOT EXISTS idx_proposals_node ON proposals(node_id);
CREATE INDEX IF NOT EXISTS idx_proposals_proposed_by ON proposals(proposed_by);
CREATE INDEX IF NOT EXISTS idx_proposals_proposed_at ON proposals(proposed_at DESC);
