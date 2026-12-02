CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT REFERENCES nodes(id),
  type TEXT NOT NULL DEFAULT 'custom',
  owner TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  includes JSONB NOT NULL DEFAULT '[]'::jsonb,
  include_policy TEXT NOT NULL DEFAULT 'merge',
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS operations (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  sequence INTEGER NOT NULL,
  type TEXT NOT NULL,
  token_id TEXT NOT NULL,
  value TEXT,
  metadata TEXT,
  from_node TEXT,
  as_token_id TEXT,
  to_ancestor TEXT,
  reason TEXT,
  author TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  timestamp TIMESTAMPTZ NOT NULL,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  target_node TEXT NOT NULL,
  target_token TEXT,
  old_value TEXT,
  new_value TEXT,
  metadata TEXT
);

CREATE TABLE IF NOT EXISTS constraints (
  id TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  name TEXT NOT NULL,
  description TEXT,
  constraint_type TEXT NOT NULL,
  config JSONB NOT NULL,
  severity TEXT NOT NULL DEFAULT 'error',
  apply_to TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (node_id, id)
);

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events JSONB NOT NULL,
  node_filter TEXT,
  description TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  created_by TEXT
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  status INTEGER,
  response TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id);
CREATE INDEX IF NOT EXISTS idx_nodes_type ON nodes(type);
CREATE INDEX IF NOT EXISTS idx_operations_node ON operations(node_id);
CREATE INDEX IF NOT EXISTS idx_operations_token ON operations(token_id);
CREATE INDEX IF NOT EXISTS idx_operations_node_sequence ON operations(node_id, sequence);
CREATE INDEX IF NOT EXISTS idx_audit_node ON audit_events(target_node);
CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_events(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_constraints_node ON constraints(node_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_webhook ON webhook_deliveries(webhook_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_status ON webhook_deliveries(status);
CREATE INDEX IF NOT EXISTS idx_deliveries_retry ON webhook_deliveries(next_retry_at);
