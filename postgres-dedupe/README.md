# Postgres Atomic Dedupe Drop-In

`$getWorkflowStaticData('global')` works for a single n8n worker with light traffic, because static data is only persisted when an execution finishes. If two retries land close together (or you run multi-worker Queue Mode), both executions read the old array before either writes back and both can slip through.

If your self-hosted n8n instance already runs on Postgres, swap those two nodes for an atomic `INSERT ... ON CONFLICT ... RETURNING` claim with zero extra infrastructure.

## 1. Create the table

Run [schema.sql](./schema.sql) once against your Postgres database (a dedicated schema or database next to n8n):

```bash
psql "$DATABASE_URL" -f postgres-dedupe/schema.sql
```

## 2. Swap the 2 nodes in n8n

1. Import [n8n-postgres-dedupe-nodes.json](./n8n-postgres-dedupe-nodes.json) (or paste its 2 nodes onto your workflow canvas).
2. Attach your existing Postgres credential to `Claim Event ID (Postgres)`.
3. Delete `Check Idempotency Dedupe` and `Is New Event?`.
4. Wire:
   - `Respond 200 OK (Fast Ack)` -> `Claim Event ID (Postgres)`
   - `Is New Event? (Postgres)` (`true`) -> `Route by Event Category`
   - `Is New Event? (Postgres)` (`false`) -> `Drop Duplicate Delivery`

## Why `DO UPDATE ... WHERE expires_at < NOW()` matters

- Concurrent bursts arriving in the same millisecond hit the primary key lock cleanly: only the first execution gets a row back from `RETURNING dedupe_key`; duplicates return `0` rows (and `alwaysOutputData: true` routes them to the `false` branch instead of halting).
- Default TTL is `86400` seconds (24h). If a run crashes or expires past `expires_at`, a later retry can reclaim the key instead of being blocked forever.
- Because `Claim Event ID (Postgres)` replaces `$json` with `{ dedupe_key }` on output, read original webhook fields from `$('Verify HMAC Signature').first().json` in downstream nodes when routing or logging.

## Cleanup

Schedule a simple hourly or daily Postgres node (or cron) running:

```sql
DELETE FROM webhook_dedupe WHERE expires_at < NOW();
```
