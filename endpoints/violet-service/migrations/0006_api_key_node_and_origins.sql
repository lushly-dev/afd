-- #3716 (Hosted Violet phase B1): record the node a key is bound to and, for a
-- page's key, the origins it may be used from. Additive and idempotent: existing
-- and seeded keys stay unbound (node_id NULL) with no origins. Phase B1 records
-- both; enforcing them is phases B2 and B3. No foreign key to nodes: a key's
-- record outlives the node it was bound to.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS node_id TEXT;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS origins JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX IF NOT EXISTS idx_api_keys_node_id ON api_keys(node_id);
