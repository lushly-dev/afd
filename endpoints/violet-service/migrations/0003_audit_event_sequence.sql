-- #89: number audit events in write order, so events written in the same
-- millisecond keep it. Existing rows are numbered by (timestamp, id), the order
-- audit queries used before, and new rows take the next value from the
-- sequence. Safe on existing data; does nothing if the column already exists.
-- Same statement as POSTGRES_AUDIT_SEQUENCE_UPGRADE in packages/core/src/db/postgres.ts.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'audit_events'
      AND column_name = 'seq'
  ) THEN
    ALTER TABLE audit_events ADD COLUMN seq BIGINT;
    UPDATE audit_events AS event
    SET seq = numbered.n
    FROM (
      SELECT id, row_number() OVER (ORDER BY timestamp, id COLLATE "C") AS n
      FROM audit_events
    ) AS numbered
    WHERE event.id = numbered.id;
    CREATE SEQUENCE audit_events_seq_seq OWNED BY audit_events.seq;
    PERFORM setval('audit_events_seq_seq', COALESCE((SELECT MAX(seq) FROM audit_events), 0) + 1, false);
    ALTER TABLE audit_events
      ALTER COLUMN seq SET DEFAULT nextval('audit_events_seq_seq'),
      ALTER COLUMN seq SET NOT NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_audit_timestamp_seq ON audit_events(timestamp DESC, seq DESC);
