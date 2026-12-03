-- #3785 (Hosted Violet B1 follow-up): optional expiry timestamp on API keys.
-- Additive and idempotent: existing and seeded keys keep expires_at NULL (no
-- expiry). Auth lookups refuse expired keys alongside revoked keys.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
