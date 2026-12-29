import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workflowPath = path.resolve(__dirname, '../workflow.json');
const readmePath = path.resolve(__dirname, '../README.md');
const testScriptPath = path.resolve(__dirname, '../scripts/send-signed-webhook.mjs');
const require = createRequire(import.meta.url);

const SECRET_PATTERNS = [
  /sk_live_[A-Za-z0-9]{10,}/,
  /polar_at_[A-Za-z0-9]{10,}/,
  /ghp_[A-Za-z0-9]{10,}/,
  /whsec_[A-Za-z0-9+/=]{12,}/,
  /xoxb-[A-Za-z0-9-]{10,}/,
  /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/,
  /https:\/\/discord\.com\/api\/webhooks\/[0-9]+\/[A-Za-z0-9_-]+/
];

const PAID_LINK_PATTERNS = [
  /n8n-webhook-pack/i,
  /#pricing/i,
  /buy\.polar\.sh/i,
  /\$29|\$39|\$49|\$149/,
  /gumroad\.com/i,
  /paid pack|reliability pack/i
];

const EXPECTED_FUNCTIONAL_NODES = [
  ['Webhook Trigger', 'n8n-nodes-base.webhook', 2],
  ['Verify HMAC Signature', 'n8n-nodes-base.code', 2],
  ['Is Signature Valid?', 'n8n-nodes-base.if', 2],
  ['Respond 200 OK (Fast Ack)', 'n8n-nodes-base.respondToWebhook', 1.1],
  ['Respond 401 Unauthorized', 'n8n-nodes-base.respondToWebhook', 1.1],
  ['Check Idempotency Dedupe', 'n8n-nodes-base.code', 2],
  ['Is New Event?', 'n8n-nodes-base.if', 2],
  ['Drop Duplicate Delivery', 'n8n-nodes-base.noOp', 1],
  ['Route by Event Category', 'n8n-nodes-base.switch', 3.2],
  ['Log Billing Event (Google Sheets)', 'n8n-nodes-base.googleSheets', 4.5],
  ['Forward to Fulfillment API', 'n8n-nodes-base.httpRequest', 4.2],
  ['Format Security & DLQ Alert', 'n8n-nodes-base.set', 3.4],
  ['Log Security & DLQ Audit (Google Sheets)', 'n8n-nodes-base.googleSheets', 4.5],
  ['Notify Ops on Slack', 'n8n-nodes-base.slack', 2.2],
  ['Broadcast Alert to Discord', 'n8n-nodes-base.discord', 2],
  ['Open GitHub Incident Issue', 'n8n-nodes-base.github', 1.1]
];

const EXPECTED_STICKY_NOTES = [
  '1. Intake & Raw-Body Setup',
  '2. Signature Gate & Fast Ack',
  '3. Idempotency & 500-Event LRU',
  '4. Category Routing & Fulfillment',
  '5. Security 401 & DLQ Escalation'
];

const REQUIRED_FREE_URLS = [
  'https://specforge.dev/tools/hmac-verifier',
  'https://replay.specforge.dev'
];

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function runVerifyNode(jsCode, item, env, helpers) {
  const fn = new AsyncFunction('require', '$input', '$env', jsCode);
  return fn.call(helpers ? { helpers } : {}, require, { first: () => item }, env);
}

function runDedupeNode(jsCode, item, staticStore) {
  const fn = new Function('$input', '$getWorkflowStaticData', jsCode);
  return fn({ first: () => item }, () => staticStore);
}

function rectsOverlap(a, b) {
  return !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
}

test('workflow metadata, exact 16+5=21 node roster, zero credentials/secrets, and zero paid links', async () => {
  const raw = await readFile(workflowPath, 'utf8');
  const readme = await readFile(readmePath, 'utf8');

  for (const pat of SECRET_PATTERNS) {
    assert.equal(pat.test(raw), false, `Secret pattern ${pat} found in workflow.json`);
    assert.equal(pat.test(readme), false, `Secret pattern ${pat} found in README.md`);
  }
  for (const pat of PAID_LINK_PATTERNS) {
    assert.equal(pat.test(raw), false, `Paid/pricing pattern ${pat} found in workflow.json`);
    assert.equal(pat.test(readme), false, `Paid/pricing pattern ${pat} found in README.md`);
  }
  assert.equal(/httpbin\.org/i.test(raw), false, 'Placeholder URL must replace httpbin.org');
  assert.equal(/[—–]/.test(raw), false, 'Unexpected em-dash or en-dash in workflow JSON');
  assert.equal(/[—–]/.test(readme), false, 'Unexpected em-dash or en-dash in README.md');

  const wf = JSON.parse(raw);
  assert.equal(wf.active, false);
  assert.equal(wf.settings?.executionOrder, 'v1');
  assert.equal(wf.meta?.templateCredsSetupCompleted, false);
  assert.equal(wf.nodes.length, 21, `Expected 21 total nodes (16 + 5), found ${wf.nodes.length}`);

  const stickyNotes = wf.nodes.filter((n) => n.type === 'n8n-nodes-base.stickyNote');
  assert.equal(stickyNotes.length, 5, `Expected 5 Sticky Notes, found ${stickyNotes.length}`);
  assert.deepEqual(
    stickyNotes.map((n) => n.name),
    EXPECTED_STICKY_NOTES
  );

  const allNoteText = stickyNotes.map((n) => n.parameters?.content || '').join('\n');
  for (const url of REQUIRED_FREE_URLS) {
    assert.ok(allNoteText.includes(url), `Missing free testing URL in Sticky Notes: ${url}`);
  }

  const colors = new Set(stickyNotes.map((n) => n.parameters?.color));
  assert.equal(colors.size, 5, 'Expected 5 distinct Sticky Note color codes');

  const functionalNodes = wf.nodes.filter((n) => n.type !== 'n8n-nodes-base.stickyNote');
  assert.equal(functionalNodes.length, 16, `Expected 16 functional nodes, found ${functionalNodes.length}`);
  assert.deepEqual(
    functionalNodes.map((n) => [n.name, n.type, n.typeVersion]),
    EXPECTED_FUNCTIONAL_NODES
  );

  for (const node of wf.nodes) {
    assert.equal('credentials' in node, false, `Node ${node.name} must not contain a credentials object`);
  }

  const nodeIds = new Set();
  const nodeNames = new Set();
  for (const n of wf.nodes) {
    assert.ok(!nodeIds.has(n.id), `Duplicate node id: ${n.id}`);
    assert.ok(!nodeNames.has(n.name), `Duplicate node name: ${n.name}`);
    nodeIds.add(n.id);
    nodeNames.add(n.name);
    assert.ok(Array.isArray(n.position) && n.position.length === 2);
  }

  const httpNodes = functionalNodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest');
  assert.deepEqual(httpNodes.map((n) => n.name), ['Forward to Fulfillment API']);
});

test('native node configurations, placeholders, IF/Switch schemas, retry & error wiring', async () => {
  const wf = JSON.parse(await readFile(workflowPath, 'utf8'));
  const byName = new Map(wf.nodes.map((n) => [n.name, n]));

  const webhook = byName.get('Webhook Trigger');
  assert.equal(webhook.parameters?.options?.rawBody, true);
  assert.equal(webhook.parameters?.responseMode, 'responseNode');

  for (const ifName of ['Is Signature Valid?', 'Is New Event?']) {
    const node = byName.get(ifName);
    assert.ok(Array.isArray(node.parameters?.conditions?.conditions), `${ifName} must use v2 conditions array`);
    assert.equal(node.parameters.conditions.options?.version, 2, `${ifName} must declare version 2`);
  }

  const sw = byName.get('Route by Event Category');
  assert.equal(sw.parameters?.rules?.values?.length, 2, 'Switch must define 2 explicit rules (billing, fulfillment)');
  assert.deepEqual(
    sw.parameters.rules.values.map((r) => r.outputKey),
    ['billing', 'fulfillment']
  );
  assert.equal(sw.parameters?.options?.fallbackOutput, 'extra');
  assert.equal(sw.parameters?.options?.renameFallbackOutput, 'other');

  const fulfillment = byName.get('Forward to Fulfillment API');
  assert.equal(fulfillment.retryOnFail, true);
  assert.equal(fulfillment.maxTries, 3);
  assert.equal(fulfillment.waitBetweenTries, 5000);
  assert.equal(fulfillment.onError, 'continueErrorOutput');
  assert.ok(String(fulfillment.parameters?.url).includes('https://your-fulfillment-api.example.com/webhooks'));

  for (const [src, outputs] of Object.entries(wf.connections)) {
    assert.ok(byName.has(src), `Unknown connection source: ${src}`);
    for (const branches of Object.values(outputs)) {
      for (const branch of branches) {
        for (const edge of branch) {
          assert.ok(byName.has(edge.node), `Unknown connection target: ${edge.node}`);
        }
      }
    }
  }
});

test('canvas geometry: 220x100 functional clearance, zero overlapping Sticky Notes, and full enclosure', async () => {
  const wf = JSON.parse(await readFile(workflowPath, 'utf8'));
  const stickyNotes = wf.nodes.filter((n) => n.type === 'n8n-nodes-base.stickyNote');
  const functionalNodes = wf.nodes.filter((n) => n.type !== 'n8n-nodes-base.stickyNote');

  const noteRects = stickyNotes.map((n) => ({
    name: n.name,
    x: n.position[0],
    y: n.position[1],
    w: n.parameters.width,
    h: n.parameters.height
  }));
  for (let i = 0; i < noteRects.length; i++) {
    for (let j = i + 1; j < noteRects.length; j++) {
      assert.equal(rectsOverlap(noteRects[i], noteRects[j]), false, `Sticky Notes overlap: ${noteRects[i].name} and ${noteRects[j].name}`);
    }
  }

  for (let i = 0; i < functionalNodes.length; i++) {
    for (let j = i + 1; j < functionalNodes.length; j++) {
      const a = functionalNodes[i];
      const b = functionalNodes[j];
      const dx = Math.abs(a.position[0] - b.position[0]);
      const dy = Math.abs(a.position[1] - b.position[1]);
      assert.ok(dx >= 220 || dy >= 100, `Nodes too close: ${a.name} vs ${b.name}`);
    }
  }

  for (const node of functionalNodes) {
    const [nx, ny] = node.position;
    const enclosing = noteRects.find((r) => nx >= r.x && ny >= r.y && nx + 200 <= r.x + r.w && ny + 100 <= r.y + r.h);
    assert.ok(enclosing, `Functional node ${node.name} is not enclosed inside any Sticky Note`);
  }
});

test('Verify HMAC Signature validates Polar, Stripe, GitHub, and Lemon Squeezy, including n8n 2.x binary.data modes', async () => {
  const wf = JSON.parse(await readFile(workflowPath, 'utf8'));
  const codeNode = wf.nodes.find((n) => n.name === 'Verify HMAC Signature');
  const jsCode = codeNode.parameters.jsCode;

  const rawBody = '{\n  "type": "order.paid",\n  "id": "evt_test_1"\n}';
  const parsedBody = JSON.parse(rawBody);
  const expectedHash = crypto.createHash('sha256').update(rawBody, 'utf8').digest('hex');
  const nowSec = Math.floor(Date.now() / 1000);

  const missingEnv = await runVerifyNode(jsCode, { json: { headers: {}, rawBody, body: parsedBody } }, {});
  assert.equal(missingEnv[0].json.valid, false);
  assert.match(missingEnv[0].json.reason, /WEBHOOK_SECRET/);

  // Polar with inline base64 binary.data
  const polarRawKey = Buffer.from('unit_test_key_2026');
  const polarSecret = 'whsec_' + polarRawKey.toString('base64');
  const webhookId = 'msg_123';
  const polarSig = 'v1,' + crypto.createHmac('sha256', polarRawKey).update(`${webhookId}.${nowSec}.${rawBody}`).digest('base64');

  const polarInline = await runVerifyNode(
    jsCode,
    {
      json: { headers: { 'Webhook-Id': webhookId, 'Webhook-Timestamp': String(nowSec), 'Webhook-Signature': polarSig }, body: parsedBody },
      binary: { data: { data: Buffer.from(rawBody, 'utf8').toString('base64'), mimeType: 'application/json' } }
    },
    { WEBHOOK_SECRET: polarSecret }
  );
  assert.equal(polarInline[0].json.valid, true);
  assert.equal(polarInline[0].json.payloadHash, expectedHash);
  assert.equal(polarInline[0].json.category, 'billing');

  // Polar with filesystem-v2 helper
  const polarFs = await runVerifyNode(
    jsCode,
    {
      json: { headers: { 'Webhook-Id': webhookId, 'Webhook-Timestamp': String(nowSec), 'Webhook-Signature': polarSig }, body: parsedBody },
      binary: { data: { data: 'filesystem-v2', mimeType: 'application/json' } }
    },
    { WEBHOOK_SECRET: polarSecret },
    { getBinaryDataBuffer: async () => Buffer.from(rawBody, 'utf8') }
  );
  assert.equal(polarFs[0].json.valid, true);

  // Tamper & replay rejection
  const polarTamper = await runVerifyNode(
    jsCode,
    { json: { headers: { 'webhook-id': webhookId, 'webhook-timestamp': String(nowSec), 'webhook-signature': polarSig }, rawBody: rawBody + ' ', body: parsedBody } },
    { WEBHOOK_SECRET: polarSecret }
  );
  assert.equal(polarTamper[0].json.valid, false);

  const oldTs = nowSec - 600;
  const oldPolarSig = 'v1,' + crypto.createHmac('sha256', polarRawKey).update(`${webhookId}.${oldTs}.${rawBody}`).digest('base64');
  const polarExpired = await runVerifyNode(
    jsCode,
    { json: { headers: { 'webhook-id': webhookId, 'webhook-timestamp': String(oldTs), 'webhook-signature': oldPolarSig }, rawBody, body: parsedBody } },
    { WEBHOOK_SECRET: polarSecret }
  );
  assert.equal(polarExpired[0].json.valid, false);

  // Stripe
  const stripeSecret = 'stripe_unit_test_secret';
  const stripeBody = '{"id":"evt_sub_1","type":"customer.subscription.created"}';
  const stripeSig = `t=${nowSec},v1=` + crypto.createHmac('sha256', stripeSecret).update(`${nowSec}.${stripeBody}`).digest('hex');
  const stripePass = await runVerifyNode(
    jsCode,
    { json: { headers: { 'Stripe-Signature': stripeSig }, rawBody: stripeBody, body: JSON.parse(stripeBody) } },
    { WEBHOOK_SECRET: stripeSecret }
  );
  assert.equal(stripePass[0].json.valid, true);
  assert.equal(stripePass[0].json.provider, 'stripe');

  // GitHub
  const ghSecret = 'gh_unit_test_secret';
  const ghBody = '{"action":"published"}';
  const ghSig = 'sha256=' + crypto.createHmac('sha256', ghSecret).update(ghBody).digest('hex');
  const ghPass = await runVerifyNode(
    jsCode,
    { json: { headers: { 'X-Hub-Signature-256': ghSig, 'X-GitHub-Event': 'release' }, rawBody: ghBody, body: JSON.parse(ghBody) } },
    { WEBHOOK_SECRET: ghSecret }
  );
  assert.equal(ghPass[0].json.valid, true);
  assert.equal(ghPass[0].json.category, 'fulfillment');

  // Lemon Squeezy
  const lsSecret = 'ls_unit_test_secret';
  const lsBody = '{"meta":{"event_name":"order_created","webhook_id":"ls_99"},"data":{"id":"1"}}';
  const lsSig = crypto.createHmac('sha256', lsSecret).update(lsBody).digest('hex');
  const lsPass = await runVerifyNode(
    jsCode,
    { json: { headers: { 'X-Signature': lsSig }, rawBody: lsBody, body: JSON.parse(lsBody) } },
    { WEBHOOK_SECRET: lsSecret }
  );
  assert.equal(lsPass[0].json.valid, true);
  assert.equal(lsPass[0].json.provider, 'lemonsqueezy');
});

test('Check Idempotency Dedupe drops duplicates and enforces 500-event LRU cap', async () => {
  const wf = JSON.parse(await readFile(workflowPath, 'utf8'));
  const dedupeNode = wf.nodes.find((n) => n.name === 'Check Idempotency Dedupe');
  const jsCode = dedupeNode.parameters.jsCode;

  const store = {};
  const first = runDedupeNode(jsCode, { json: { provider: 'polar', eventId: 'evt_1', payloadHash: 'h1' } }, store);
  assert.equal(first[0].json.isDuplicate, false);
  assert.equal(first[0].json.cacheSize, 1);

  const dup = runDedupeNode(jsCode, { json: { provider: 'polar', eventId: 'evt_1', payloadHash: 'h1' } }, store);
  assert.equal(dup[0].json.isDuplicate, true);

  for (let i = 2; i <= 505; i++) {
    runDedupeNode(jsCode, { json: { provider: 'stripe', eventId: `evt_${i}`, payloadHash: `h${i}` } }, store);
  }
  assert.equal(store.seenEvents.length, 500);
  const evicted = runDedupeNode(jsCode, { json: { provider: 'polar', eventId: 'evt_1', payloadHash: 'h1' } }, store);
  assert.equal(evicted[0].json.isDuplicate, false);
});

test('scripts/send-signed-webhook.mjs --dry-run generates valid signed curl commands for all 4 providers', async () => {
  const cases = [
    ['polar', 'whsec_dGVzdF9rZXlfMTIzNDU2', 'webhook-signature: v1,'],
    ['stripe', 'stripe_secret_test', 'stripe-signature: t='],
    ['github', 'github_secret_test', 'x-hub-signature-256: sha256='],
    ['lemonsqueezy', 'ls_secret_test', 'x-signature: ']
  ];
  for (const [provider, secret, expectedHeader] of cases) {
    const { stdout } = await execFileAsync(process.execPath, [
      testScriptPath,
      '--provider',
      provider,
      '--secret',
      secret,
      '--dry-run'
    ]);
    assert.ok(stdout.includes('curl -i -X POST'), `${provider} dry-run should output curl command`);
    assert.ok(stdout.includes(expectedHeader), `${provider} dry-run missing header ${expectedHeader}`);
  }
});

test('postgres-dedupe drop-in is valid, atomic, credential-free, and README covers Postgres + Meta/Instagram gotcha', async () => {
  const pgDir = path.resolve(__dirname, '../postgres-dedupe');
  const sql = await readFile(path.join(pgDir, 'schema.sql'), 'utf8');
  const pgNodesRaw = await readFile(path.join(pgDir, 'n8n-postgres-dedupe-nodes.json'), 'utf8');
  const pgReadme = await readFile(path.join(pgDir, 'README.md'), 'utf8');
  const rootReadme = await readFile(readmePath, 'utf8');

  for (const [label, content] of [
    ['schema.sql', sql],
    ['n8n-postgres-dedupe-nodes.json', pgNodesRaw],
    ['postgres-dedupe/README.md', pgReadme]
  ]) {
    for (const pat of SECRET_PATTERNS) {
      assert.equal(pat.test(content), false, `Secret pattern ${pat} found in ${label}`);
    }
    for (const pat of PAID_LINK_PATTERNS) {
      assert.equal(pat.test(content), false, `Paid/pricing pattern ${pat} found in ${label}`);
    }
    assert.equal(/[—–]/.test(content), false, `Unexpected em-dash or en-dash in ${label}`);
  }

  assert.match(sql, /CREATE TABLE IF NOT EXISTS webhook_dedupe/i);
  assert.match(sql, /INSERT INTO webhook_dedupe/i);
  assert.match(sql, /ON CONFLICT\s*\(dedupe_key\)/i);
  assert.match(sql, /RETURNING dedupe_key/i);

  const pgWf = JSON.parse(pgNodesRaw);
  assert.equal(pgWf.active, false);
  assert.equal(pgWf.meta?.templateCredsSetupCompleted, false);
  assert.equal(pgWf.nodes.length, 2);
  for (const n of pgWf.nodes) {
    assert.equal('credentials' in n, false, `Node ${n.name} must not bundle credentials`);
  }
  const claimNode = pgWf.nodes.find((n) => n.name === 'Claim Event ID (Postgres)');
  assert.ok(claimNode, 'Missing Claim Event ID (Postgres) node');
  assert.equal(claimNode.alwaysOutputData, true);
  assert.match(claimNode.parameters?.query || '', /INSERT INTO webhook_dedupe/i);
  assert.match(claimNode.parameters?.query || '', /ON CONFLICT\s*\(dedupe_key\)/i);
  assert.match(claimNode.parameters?.query || '', /RETURNING dedupe_key/i);
  assert.ok(claimNode.parameters?.options?.queryReplacement, 'Query must use parameterized queryReplacement');

  assert.ok(rootReadme.includes('postgres-dedupe/'), 'Root README must link postgres-dedupe/');
  assert.match(rootReadme, /Instagram/i, 'Root README must document Instagram/Meta secret gotcha');
  assert.match(rootReadme, /x-hub-signature-256/i, 'Root README must reference x-hub-signature-256');
});
