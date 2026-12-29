-- Atomic webhook idempotency table for self-hosted n8n (Queue Mode / concurrent bursts)
-- Safe to run against the same Postgres instance n8n already uses.

CREATE TABLE IF NOT EXISTS webhook_dedupe (
  dedupe_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_dedupe_expires_at
  ON webhook_dedupe (expires_at);

-- Atomic claim query used by n8n-postgres-dedupe-nodes.json:
-- Returns 1 row ({ dedupe_key }) ONLY for the first delivery (or after TTL expiry).
-- Returns 0 rows on duplicate retries or concurrent bursts arriving in the same millisecond.
--
-- INSERT INTO webhook_dedupe (
--   dedupe_key, provider, event_id, payload_hash, status, created_at, expires_at
-- )
-- VALUES (
--   $1,
--   $2,
--   $3,
--   $4,
--   'processing',
--   NOW(),
--   NOW() + ($5 || ' seconds')::interval
-- )
-- ON CONFLICT (dedupe_key) DO UPDATE
--   SET status = 'processing',
--       created_at = NOW(),
--       expires_at = EXCLUDED.expires_at
--   WHERE webhook_dedupe.expires_at < NOW()
-- RETURNING dedupe_key;

-- Optional scheduled cleanup query (run hourly or daily):
-- DELETE FROM webhook_dedupe WHERE expires_at < NOW();
