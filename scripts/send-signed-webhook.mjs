#!/usr/bin/env node
import crypto from 'node:crypto';

function parseArgs(argv) {
  const args = {
    provider: 'polar',
    secret: process.env.WEBHOOK_SECRET || '',
    url: 'http://localhost:5678/webhook/verified-webhook',
    eventId: '',
    dryRun: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--provider' && argv[i + 1]) args.provider = argv[++i].toLowerCase();
    else if (arg === '--secret' && argv[i + 1]) args.secret = argv[++i];
    else if (arg === '--url' && argv[i + 1]) args.url = argv[++i];
    else if (arg === '--event-id' && argv[i + 1]) args.eventId = argv[++i];
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
  }
  return args;
}

function buildSignedRequest({ provider, secret, eventId }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const id = eventId || `evt_test_${nowSec}`;

  if (provider === 'polar') {
    const rawBody = JSON.stringify({ type: 'order.paid', id, data: { amount: 2900, currency: 'usd' } }, null, 2);
    const keyBytes = secret.startsWith('whsec_')
      ? Buffer.from(secret.slice(6), 'base64')
      : Buffer.from(secret, 'utf8');
    const sig = 'v1,' + crypto.createHmac('sha256', keyBytes).update(`${id}.${nowSec}.${rawBody}`).digest('base64');
    return {
      rawBody,
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': String(nowSec),
        'webhook-signature': sig
      }
    };
  }

  if (provider === 'stripe') {
    const rawBody = JSON.stringify({ id, type: 'customer.subscription.created', data: { object: { status: 'active' } } }, null, 2);
    const sig = crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${nowSec}.${rawBody}`).digest('hex');
    return {
      rawBody,
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': `t=${nowSec},v1=${sig}`
      }
    };
  }

  if (provider === 'github') {
    const rawBody = JSON.stringify({ action: 'published', release: { tag_name: 'v1.0.0' } }, null, 2);
    const sig = 'sha256=' + crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(rawBody).digest('hex');
    return {
      rawBody,
      headers: {
        'Content-Type': 'application/json',
        'x-github-event': 'release',
        'x-github-delivery': id,
        'x-hub-signature-256': sig
      }
    };
  }

  if (provider === 'lemonsqueezy') {
    const rawBody = JSON.stringify({ meta: { event_name: 'order_created', webhook_id: id }, data: { id: '1' } }, null, 2);
    const sig = crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(rawBody).digest('hex');
    return {
      rawBody,
      headers: {
        'Content-Type': 'application/json',
        'x-signature': sig
      }
    };
  }

  throw new Error(`Unsupported provider "${provider}". Use polar, stripe, github, or lemonsqueezy.`);
}

function shellSingleQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: node scripts/send-signed-webhook.mjs --provider polar|stripe|github|lemonsqueezy --secret <secret> [--url <webhookUrl>] [--event-id <id>] [--dry-run]'
    );
    return;
  }
  if (!args.secret) {
    console.error('Missing --secret (or WEBHOOK_SECRET env var).');
    process.exit(1);
  }

  const { rawBody, headers } = buildSignedRequest(args);

  if (args.dryRun) {
    const headerFlags = Object.entries(headers)
      .map(([k, v]) => `  -H ${shellSingleQuote(`${k}: ${v}`)}`)
      .join(' \\\n');
    console.log(
      `curl -i -X POST ${shellSingleQuote(args.url)} \\\n${headerFlags} \\\n  --data-raw ${shellSingleQuote(rawBody)}`
    );
    return;
  }

  const res = await fetch(args.url, {
    method: 'POST',
    headers,
    body: rawBody
  });
  const text = await res.text();
  console.log(`HTTP ${res.status} ${res.statusText}`);
  console.log(text);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
