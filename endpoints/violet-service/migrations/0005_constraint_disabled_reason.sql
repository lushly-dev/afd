-- #1327/#1942: optional reason why a rule is disabled. Additive and idempotent:
-- the column is nullable, so existing rules have no reason. Matches
-- POSTGRES_CONSTRAINT_REASON_UPGRADE in foundations/violet/packages/core/src/db/postgres.ts.
ALTER TABLE constraints ADD COLUMN IF NOT EXISTS disabled_reason TEXT;
