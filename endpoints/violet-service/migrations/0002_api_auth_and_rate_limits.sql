CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'api_keys'
      AND column_name = 'token'
  ) THEN
    CREATE TABLE IF NOT EXISTS api_keys_next (
      key_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      scopes JSONB NOT NULL,
      rate_limit INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    );

    INSERT INTO api_keys_next (
      key_id,
      token_hash,
      name,
      scopes,
      rate_limit,
      created_at,
      updated_at,
      last_used_at,
      revoked_at
    )
    SELECT
      COALESCE(
        NULLIF(BTRIM(data->>'id'), ''),
        'legacy-' || LEFT(ENCODE(DIGEST(token, 'sha256'), 'hex'), 16)
      ) AS key_id,
      ENCODE(DIGEST(token, 'sha256'), 'hex') AS token_hash,
      COALESCE(
        NULLIF(BTRIM(data->>'name'), ''),
        'Legacy key ' || LEFT(ENCODE(DIGEST(token, 'sha256'), 'hex'), 8)
      ) AS name,
      COALESCE(data->'scopes', '["*"]'::jsonb) AS scopes,
      NULLIF(data->>'rateLimit', '')::INTEGER AS rate_limit,
      COALESCE((data->>'createdAt')::timestamptz, created_at) AS created_at,
      updated_at,
      NULLIF(data->>'lastUsedAt', '')::timestamptz AS last_used_at,
      NULLIF(data->>'revokedAt', '')::timestamptz AS revoked_at
    FROM api_keys;

    DROP TABLE api_keys;
    ALTER TABLE api_keys_next RENAME TO api_keys;
  ELSIF NOT EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name = 'api_keys'
  ) THEN
    CREATE TABLE api_keys (
      key_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      scopes JSONB NOT NULL,
      rate_limit INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    );
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS api_rate_limits (
  identifier TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (identifier, window_start)
);

CREATE INDEX IF NOT EXISTS idx_api_rate_limits_window_start ON api_rate_limits(window_start);
