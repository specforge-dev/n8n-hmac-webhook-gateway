# n8n HMAC Webhook Gateway (MIT)

Free, zero-secret 16-node (+ 5 Sticky Notes) n8n 2.x workflow template for verifying raw HMAC webhook signatures, returning fast `200`/`401` acknowledgements, deduplicating retries with a 500-event LRU cache, routing events by category, and escalating failures to a multi-channel DLQ.

## Why this exists

Two subtle bugs break most n8n webhook verifiers once real payment or GitHub traffic hits production:

1. **Verifying `JSON.stringify($json.body)` fails silently** whenever key order, whitespace, or unicode escaping differs from the sender's raw request bytes.
2. **In n8n 2.x Webhook v2 with `options.rawBody: true`, raw bytes live in `item.binary.data`** (either inline base64 or `filesystem-v2` via `this.helpers.getBinaryDataBuffer(0, 'data')`), not `item.json.rawBody`.

This workflow reads the exact UTF-8 bytes from `item.binary.data` (with `getBinaryDataBuffer`, inline base64, and `json.rawBody` fallbacks) and verifies signatures with `crypto.timingSafeEqual` plus a configurable replay window.

## Supported providers

- **Polar / Standard Webhooks:** verifies `webhook-id`, `webhook-timestamp`, and `webhook-signature` (`v1,<base64>`), automatically base64-decoding `whsec_` secrets.
- **Stripe:** verifies `stripe-signature` (`t=<epoch>,v1=<hex>`) against `${t}.${rawBody}` with replay-window protection.
- **GitHub:** verifies `x-hub-signature-256` (`sha256=<hex>`) and captures `x-github-delivery`.
- **Lemon Squeezy:** verifies `x-signature` (`<hex>`) over raw UTF-8 request bytes.

## Workflow architecture (16 functional nodes + 5 Sticky Notes)

1. **Intake & Raw-Body Setup:** `Webhook Trigger` (`options.rawBody: true`, `responseMode: responseNode`) -> `Verify HMAC Signature` (constant-time HMAC check, 300s replay guard, SHA-256 payload hash, category classifier: `billing`, `fulfillment`, or `other`).
2. **Signature Gate & Fast Ack:** `Is Signature Valid?` immediately returns `200 OK` on valid requests (so payment providers do not time out and retry) or `401 Unauthorized` on invalid/expired requests before downstream work runs.
3. **Idempotency & 500-Event LRU:** `Check Idempotency Dedupe` stores `${provider}:${eventId || payloadHash}` inside `$getWorkflowStaticData('global')` with a strict 500-entry LRU cap. Duplicates route to `Drop Duplicate Delivery`.
4. **Category Routing & Fulfillment:** 3-way `Route by Event Category` Switch sends `billing` and fallback `other` events to Google Sheets (`BillingLedger`), and POSTs `fulfillment` events to `FULFILLMENT_TARGET_URL` with `retryOnFail: true`, `maxTries: 3`, 5s backoff, and `onError: continueErrorOutput`.
5. **Security 401 & DLQ Escalation:** Invalid HMAC rejections (`SECURITY_401`) and exhausted fulfillment retries (`DLQ_FULFILLMENT_FAILED`) pass through `Format Security & DLQ Alert` and fan out to native Google Sheets (`SecurityDLQ`), Slack, Discord (truncated under 2000 chars), and GitHub Issues.

## Self-hosted n8n 2.x setup

Zero credentials or secrets are embedded in `workflow.json` (`meta.templateCredsSetupCompleted: false`, `active: false`).

On self-hosted n8n 2.x, `$env` access is blocked by default and built-in `crypto` requires explicit opt-in:

```env
N8N_BLOCK_ENV_ACCESS_IN_NODE=false
NODE_FUNCTION_ALLOW_BUILTIN=crypto
```

On n8n Cloud, replace `$env.*` expressions with n8n Variables or your own configured values.

### Environment variables

| Variable | Required | Default / Placeholder | Purpose |
| --- | --- | --- | --- |
| `WEBHOOK_SECRET` | Yes | (none) | Signing secret (`whsec_...` for Polar, endpoint secret for Stripe, GitHub, or Lemon Squeezy) |
| `WEBHOOK_TOLERANCE_SECONDS` | No | `300` | Replay protection window in seconds |
| `FULFILLMENT_TARGET_URL` | No | `https://your-fulfillment-api.example.com/webhooks` | Downstream HTTPS endpoint receiving fulfillment webhooks |
| `GOOGLE_SHEET_ID` | No | `YOUR_SHEET_ID` | Google Sheet containing `BillingLedger` and `SecurityDLQ` tabs |
| `SLACK_ALERT_CHANNEL` | No | `#webhook-alerts` | Slack channel for security and DLQ notifications |
| `DISCORD_GUILD_ID` | No | `YOUR_DISCORD_GUILD_ID` | Discord server ID for incident alerts |
| `DISCORD_CHANNEL_ID` | No | `YOUR_DISCORD_CHANNEL_ID` | Discord channel ID for incident alerts |
| `GITHUB_OWNER` | No | `YOUR_OWNER` | GitHub owner or organization for incident issues |
| `GITHUB_REPO` | No | `YOUR_REPO` | GitHub repository name for incident issues |

## Import & quick test

1. Import `workflow.json` into n8n.
2. Connect native credentials for the output nodes you plan to use (Google Sheets, Slack, Discord, GitHub Issues).
3. Configure `WEBHOOK_SECRET` and enable `options.rawBody: true` (already enabled on `Webhook Trigger`).
4. Send a real signed test payload with the included zero-dependency Node 20+ helper script:

```bash
# Print a signed curl command (dry run)
node scripts/send-signed-webhook.mjs --provider polar --secret "$WEBHOOK_SECRET" --dry-run

# POST directly to your n8n webhook URL
node scripts/send-signed-webhook.mjs --provider stripe --secret "$WEBHOOK_SECRET" --url http://localhost:5678/webhook/verified-webhook
```

Send the same command twice to confirm the second delivery is dropped as a duplicate, or alter one character in the body / signature to verify HTTP `401` and DLQ routing.

Run the automated workflow verification suite locally:

```bash
node --test
```

## Production / Queue Mode Postgres dedupe (`postgres-dedupe/`)

`$getWorkflowStaticData('global')` only saves when an execution finishes, so concurrent webhook bursts (even on a single instance) or multi-worker Queue Mode can let two retries slip through together. If your self-hosted n8n already runs on Postgres, drop in the included atomic replacement with zero extra infra:

- Schema + atomic claim query: [postgres-dedupe/schema.sql](./postgres-dedupe/schema.sql)
- Importable 2-node replacement (`Claim Event ID (Postgres)` + `Is New Event? (Postgres)`): [postgres-dedupe/n8n-postgres-dedupe-nodes.json](./postgres-dedupe/n8n-postgres-dedupe-nodes.json)
- Setup guide: [postgres-dedupe/README.md](./postgres-dedupe/README.md)

## Notes & gotchas

- `$getWorkflowStaticData('global')` persists across active production executions, not manual editor test runs. Test idempotency against the active `/webhook/verified-webhook` URL rather than `/webhook-test/`.
- For concurrent bursts or multi-worker Queue Mode, use the included [postgres-dedupe/](./postgres-dedupe/) `INSERT ... ON CONFLICT ... RETURNING` drop-in (or Redis `SET NX EX`) so parallel workers share one atomic claim lock.
- **Meta / Instagram `x-hub-signature-256` gotcha:** Meta and Instagram webhooks use the same `x-hub-signature-256` header format as GitHub, but for the Instagram API with Instagram Login you must sign with the **Instagram product-level App Secret** shown inside that product's settings, not the main App Secret under Basic Settings. Both are 32 hex characters, so grabbing the wrong one silently returns `401` on real events.
- Link an Error Workflow in n8n Workflow Settings to catch unexpected crashes outside per-node error outputs.

## Free companion tools

- MIT edge HMAC verifier (Cloudflare Workers, Deno, Bun, Node): https://github.com/specforge-dev/webhook-verify-edge
- Browser-local HMAC test header generator: https://specforge.dev/tools/hmac-verifier
- Live webhook signature debugger & replay inbox: https://replay.specforge.dev

## License

MIT
