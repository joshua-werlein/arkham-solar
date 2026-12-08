// AR-1 regression tests. Synthetic fixtures only; the mail provider and
// Turnstile are mocked, so no real email or network request is made.
// Run with the cloudflare:workers shim: npm run test:worker
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker, { MAX_BODY_BYTES, QUOTE_OPTIONS, RETRY_LATER } from '../app.js';
import fallback from '../fallback.js';
import { EmailBudgetLimiter, POLICIES, limiterKey } from '../limiter.js';

const HOST = 'https://www.arkhamsolar.com';
const realFetch = globalThis.fetch;
let calls;
let providerResponse;
let siteverifyResponse;
let logs;
const realWarn = console.warn;

function limiter(limit) {
  const counts = new Map();
  return {
    keys: counts,
    async limit({ key }) {
      const n = (counts.get(key) || 0) + 1;
      counts.set(key, n);
      return { success: n <= limit };
    },
  };
}

// Runs the real EmailBudgetLimiter class against Node's SQLite, emulating the
// Durable Object storage surface it uses (sql.exec().one(), alarms, deleteAll).
function fakeStorage() {
  const db = new DatabaseSync(':memory:');
  let alarm = null;
  return {
    get alarm() { return alarm; },
    sql: {
      exec(query, ...binds) {
        const stmt = db.prepare(query);
        if (/^\s*select/i.test(query)) {
          const rows = stmt.all(...binds);
          return { one: () => rows[0], toArray: () => rows };
        }
        stmt.run(...binds);
        return { one: () => undefined, toArray: () => [] };
      },
    },
    async setAlarm(t) { alarm = t; },
    async getAlarm() { return alarm; },
    async deleteAlarm() { alarm = null; },
    async deleteAll() { db.exec('DROP TABLE IF EXISTS hits'); db.exec('DROP TABLE IF EXISTS meta'); },
  };
}

function budgetNamespace() {
  const objects = new Map();
  return {
    objects,
    idFromName: name => `id:${name}`,
    get(id) {
      if (!objects.has(id)) objects.set(id, new EmailBudgetLimiter({ storage: fakeStorage() }, {}));
      return objects.get(id);
    },
  };
}

function makeEnv(overrides = {}) {
  return {
    RESEND_API_KEY: 'test-key-not-real',
    TO_EMAIL: 'inbox@example.test',
    FROM_EMAIL: 'Website <website@example.test>',
    FORM_RATE_LIMITER: limiter(5),
    EMAIL_BUDGET: budgetNamespace(),
    TURNSTILE_SECRET_KEY: 'test-secret-not-real',
    TURNSTILE_REQUIRED: 'true',
    ASSETS: { fetch: async () => new Response('asset', { status: 200 }) },
    ...overrides,
  };
}

function post(path, body, { host = HOST, headers = {}, raw } = {}) {
  const payload = raw !== undefined ? raw : JSON.stringify(body);
  return new Request(`${host}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: host,
      'Sec-Fetch-Site': 'same-origin',
      'CF-Connecting-IP': '203.0.113.7',
      ...headers,
    },
    body: payload,
  });
}

const contact = { name: 'Test Person', email: 'person@example.test', phone: '(555) 000-0000', subject: 'Hello', message: 'Line one\nLine two', company: '', turnstileToken: 'tok' };
const quote = {
  projectType: 'Residential Solar', propertyType: 'Single Family Home', monthlyBill: '$100 – $250', roofAge: '',
  timeline: '1–3 months', budget: 'Under $15,000', notes: 'Some <b>notes</b>', name: 'Test Person',
  email: 'person@example.test', phone: '', address: '1 Test St', preferredContact: 'email', turnstileToken: 'tok-quote',
};

beforeEach(() => {
  calls = [];
  logs = [];
  providerResponse = () => new Response(JSON.stringify({ id: 'synthetic' }), { status: 200 });
  // Real Turnstile echoes the widget's action; fixtures use the token to say which form.
  siteverifyResponse = init =>
    new Response(JSON.stringify({ success: true, hostname: 'www.arkhamsolar.com', action: init.body.get('response') === 'tok-quote' ? 'quote' : 'contact' }));
  console.warn = (...a) => logs.push(a.join(' '));
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith('https://api.resend.com/')) return providerResponse();
    if (String(url).startsWith('https://challenges.cloudflare.com/')) return siteverifyResponse(init);
    throw new Error(`unexpected fetch ${url}`);
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
});

const sends = () => calls.filter(c => c.url.startsWith('https://api.resend.com/'));

test('valid contact submission sends one escaped email', async () => {
  const res = await worker.fetch(post('/api/contact', contact), makeEnv());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(sends().length, 1);
  const sent = JSON.parse(sends()[0].init.body);
  assert.equal(sent.reply_to, 'person@example.test');
  assert.deepEqual(sent.to, ['inbox@example.test']);
  assert.equal(sent.subject, 'Website Contact: Hello');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
});

test('valid quote submission escapes HTML and maps project type ids', async () => {
  const res = await worker.fetch(post('/api/quote', { ...quote, projectType: 'energy-storage' }), makeEnv());
  assert.equal(res.status, 200);
  const sent = JSON.parse(sends()[0].init.body);
  assert.match(sent.subject, /^Quote Request: Energy Storage — Test Person$/);
  assert.ok(sent.html.includes('Some &lt;b&gt;notes&lt;/b&gt;'));
  assert.ok(!sent.html.includes('<b>notes'));
});

test('honeypot returns success without sending', async () => {
  const res = await worker.fetch(post('/api/contact', { ...contact, company: 'bot' }), makeEnv());
  assert.equal(res.status, 200);
  assert.equal(sends().length, 0);
});

test('non-POST, unknown route and alternate hosts are rejected', async () => {
  const env = makeEnv();
  assert.equal((await worker.fetch(new Request(`${HOST}/api/contact`), env)).status, 405);
  assert.equal((await worker.fetch(post('/api/other', contact), env)).status, 404);
  for (const host of ['https://arkham-solar.example.workers.dev', 'https://abc123-arkham-solar.example.workers.dev', 'https://evil.test']) {
    const res = await worker.fetch(post('/api/contact', contact, { host }), env);
    assert.equal(res.status, 404, host);
  }
  assert.equal(sends().length, 0);
});

test('apex host is allowed', async () => {
  const res = await worker.fetch(post('/api/contact', contact, { host: 'https://arkhamsolar.com' }), makeEnv());
  assert.equal(res.status, 200);
});

test('cross-origin, missing origin and cross-site fetch metadata are rejected', async () => {
  const env = makeEnv();
  const cases = [
    { Origin: 'https://evil.test' },
    { Origin: 'https://arkhamsolar.com' }, // different allowed host than request host
    { Origin: 'http://www.arkhamsolar.com' },
    { Origin: 'null' },
    { 'Sec-Fetch-Site': 'cross-site' },
  ];
  for (const headers of cases) {
    const res = await worker.fetch(post('/api/contact', contact, { headers }), env);
    assert.equal(res.status, 403, JSON.stringify(headers));
  }
  const req = post('/api/contact', contact);
  req.headers.delete('Origin');
  assert.equal((await worker.fetch(req, env)).status, 403);
  assert.equal(sends().length, 0);
});

test('non-JSON content type is rejected', async () => {
  const res = await worker.fetch(post('/api/contact', contact, { headers: { 'Content-Type': 'text/plain' } }), makeEnv());
  assert.equal(res.status, 415);
});

test('oversized declared body is rejected before reading', async () => {
  let read = false;
  const req = new Request(`${HOST}/api/contact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: HOST, 'Content-Length': String(MAX_BODY_BYTES + 1) },
    body: new ReadableStream({ pull(c) { read = true; c.close(); } }, { highWaterMark: 0 }),
    duplex: 'half',
  });
  const res = await worker.fetch(req, makeEnv());
  assert.equal(res.status, 413);
  assert.equal(read, false);
});

test('oversized streamed body without Content-Length is cut off', async () => {
  let pulled = 0;
  const chunk = new Uint8Array(8 * 1024).fill(0x20);
  const req = new Request(`${HOST}/api/contact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: HOST },
    body: new ReadableStream({ pull(c) { pulled++; c.enqueue(chunk); } }), // endless stream
    duplex: 'half',
  });
  const res = await worker.fetch(req, makeEnv());
  assert.equal(res.status, 413);
  assert.ok(pulled <= MAX_BODY_BYTES / chunk.byteLength + 2, `pulled ${pulled}`);
  assert.equal(sends().length, 0);
});

test('malformed, non-object and invalid UTF-8 bodies are rejected', async () => {
  const env = makeEnv();
  for (const raw of ['{', '[]', 'null', '"x"', new Uint8Array([0x7b, 0xff, 0x7d])]) {
    const res = await worker.fetch(post('/api/contact', null, { raw }), env);
    assert.equal(res.status, 400);
  }
});

test('field validation rejects bad types, lengths, controls and enums', async () => {
  const env = makeEnv({ FORM_RATE_LIMITER: limiter(1000) });
  const bad = [
    ['/api/contact', { ...contact, name: '' }],
    ['/api/contact', { ...contact, message: '   ' }],
    ['/api/contact', { ...contact, email: 'not-an-email' }],
    ['/api/contact', { ...contact, email: 'a@b.c\r\nBcc: x@y.z' }],
    ['/api/contact', { ...contact, email: `${'a'.repeat(65)}@example.test` }],
    ['/api/contact', { ...contact, name: { $ne: 1 } }],
    ['/api/contact', { ...contact, name: ['a'] }],
    ['/api/contact', { ...contact, name: 'x'.repeat(101) }],
    ['/api/contact', { ...contact, subject: 'Hi\r\nInjected' }],
    ['/api/contact', { ...contact, message: 'x'.repeat(5001) }],
    ['/api/contact', { ...contact, message: 'nul\u0000byte' }],
    ['/api/quote', { ...quote, projectType: 'Hacked' }],
    ['/api/quote', { ...quote, budget: '$1' }],
    ['/api/quote', { ...quote, preferredContact: 'fax' }],
    ['/api/quote', { ...quote, address: 'x'.repeat(201) }],
    ['/api/quote', { ...quote, name: undefined }],
  ];
  for (const [path, body] of bad) {
    const res = await worker.fetch(post(path, body), env);
    assert.equal(res.status, 400, `${path} ${JSON.stringify(body).slice(0, 80)}`);
  }
  assert.equal(sends().length, 0);
});

test('optional quote fields may be empty', async () => {
  const minimal = { name: 'Test Person', email: 'person@example.test', preferredContact: 'email', projectType: '', turnstileToken: 'tok-quote' };
  const res = await worker.fetch(post('/api/quote', minimal), makeEnv());
  assert.equal(res.status, 200);
});

test('per-location pre-filter returns 429 before the body is read', async () => {
  const env = makeEnv({ FORM_RATE_LIMITER: limiter(2) });
  const big = JSON.stringify({ ...contact, message: 'x'.repeat(100) });
  assert.equal((await worker.fetch(post('/api/contact', null, { raw: big }), env)).status, 200);
  assert.equal((await worker.fetch(post('/api/contact', null, { raw: big, headers: { 'CF-Connecting-IP': '203.0.113.8' } }), env)).status, 200);
  assert.equal((await worker.fetch(post('/api/contact', null, { raw: big }), env)).status, 200);
  let read = false;
  const req = new Request(`${HOST}/api/contact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: HOST, 'CF-Connecting-IP': '203.0.113.7' },
    body: new ReadableStream({ pull(c) { read = true; c.close(); } }, { highWaterMark: 0 }),
    duplex: 'half',
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('Retry-After'), '60');
  assert.equal(read, false);
  assert.match((await res.json()).error, /try again/);
  // Keys use the client key (IPv6 /64), never the raw address.
  assert.ok([...env.FORM_RATE_LIMITER.keys.keys()].every(k => /^contact:v[46]:/.test(k)));
});

test('authoritative per-client budget: 3 sends per 10 minutes, then 429 with Retry-After', async () => {
  const env = makeEnv({ FORM_RATE_LIMITER: limiter(1000) });
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await worker.fetch(post('/api/contact', contact), env)).status);
  assert.deepEqual(statuses, [200, 200, 200, 429]);
  // The budget is shared by both forms.
  const res = await worker.fetch(post('/api/quote', quote), env);
  assert.equal(res.status, 429);
  const retry = Number(res.headers.get('Retry-After'));
  assert.ok(retry > 500 && retry <= 600, String(retry));
  assert.equal(sends().length, 3);
  // Another client is unaffected.
  assert.equal((await worker.fetch(post('/api/contact', contact, { headers: { 'CF-Connecting-IP': '198.51.100.1' } }), env)).status, 200);
  // Logs carry no IP or submitted content.
  assert.ok(logs.every(l => !l.includes('203.0.113.7') && !l.includes('person@example.test')));
});

test('IPv6 clients share one budget per /64', async () => {
  const env = makeEnv({ FORM_RATE_LIMITER: limiter(1000) });
  const statuses = [];
  for (let i = 1; i <= 4; i++) {
    const ip = `2001:db8:1:2::${i.toString(16)}`;
    statuses.push((await worker.fetch(post('/api/contact', contact, { headers: { 'CF-Connecting-IP': ip } }), env)).status);
  }
  assert.deepEqual(statuses, [200, 200, 200, 429]);
  assert.equal(limiterKey('2001:db8:1:2::9'), 'v6:2001:db8:1:2::/64');
  assert.equal(limiterKey('2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd'), 'v6:2001:db8:1:2::/64');
  assert.equal(limiterKey('203.0.113.7'), 'v4:203.0.113.7');
  assert.equal(limiterKey(''), 'v4:unknown');
});

test('authoritative global budget: 20 sends per hour site-wide, then 503 retry', async () => {
  const env = makeEnv({ FORM_RATE_LIMITER: limiter(1000) });
  const statuses = [];
  for (let i = 0; i < 22; i++) {
    statuses.push((await worker.fetch(post('/api/contact', contact, { headers: { 'CF-Connecting-IP': `198.51.100.${i}` } }), env)).status);
  }
  assert.deepEqual(statuses, [...Array(20).fill(200), 503, 503]);
  assert.equal(sends().length, 20);
  assert.equal(POLICIES.global[0].limit, 20);
});

test('budget windows roll: hourly cap reopens after an hour, daily cap holds at 60', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 6, 12) });
  try {
    const env = makeEnv({ FORM_RATE_LIMITER: limiter(10_000) });
    let ip = 0;
    const send = async () =>
      (await worker.fetch(post('/api/contact', contact, { headers: { 'CF-Connecting-IP': `10.0.${ip >> 8}.${ip++ & 255}` } }), env)).status;
    const accepted = [];
    for (let hour = 0; hour < 4; hour++) {
      let ok = 0;
      for (let i = 0; i < 21; i++) if ((await send()) === 200) ok++;
      accepted.push(ok);
      mock.timers.tick(60 * 60_000 + 1);
    }
    assert.deepEqual(accepted, [20, 20, 20, 0]);
    mock.timers.tick(21 * 60 * 60_000); // first hour now outside the 24 h window
    assert.equal(await send(), 200);
  } finally {
    mock.timers.reset();
  }
});

test('per-client window reopens after 10 minutes and the alarm wipes idle objects', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 6, 12) });
  try {
    const obj = new EmailBudgetLimiter({ storage: fakeStorage() }, {});
    for (let i = 0; i < 3; i++) assert.deepEqual(await obj.hit('client'), { ok: true });
    const denied = await obj.hit('client');
    assert.equal(denied.ok, false);
    assert.equal(denied.retryAfter, 600);
    mock.timers.tick(10 * 60_000 + 1);
    assert.deepEqual(await obj.hit('client'), { ok: true });
    mock.timers.tick(24 * 60 * 60_000 + 1);
    await obj.alarm();
    assert.equal(obj.ctx.storage.alarm, null);
    assert.deepEqual(await obj.hit('client'), { ok: true }); // table recreated after deleteAll
    assert.deepEqual(await obj.hit('bogus'), { ok: false, error: 'unknown scope' });
  } finally {
    mock.timers.reset();
  }
});

test('client objects keep timestamps only for their own 10-minute window', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 6, 12) });
  try {
    const client = new EmailBudgetLimiter({ storage: fakeStorage() }, {});
    await client.hit('client');
    assert.equal(client.ctx.storage.alarm, Date.now() + 10 * 60_000);
    mock.timers.tick(10 * 60_000 + 1);
    await client.alarm();
    assert.equal(client.ctx.storage.alarm, null, 'client object wiped after 10 minutes, not 24 hours');

    const global = new EmailBudgetLimiter({ storage: fakeStorage() }, {});
    await global.hit('global');
    mock.timers.tick(60 * 60_000 + 1);
    await global.alarm();
    assert.equal(global.ctx.storage.alarm, Date.now() - (60 * 60_000 + 1) + 24 * 60 * 60_000, 'global keeps 24 h');
    assert.equal(global.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM hits').one().n, 1);
  } finally {
    mock.timers.reset();
  }
});

test('missing, failing, slow or malformed limiters fail closed with a retry response', async () => {
  const hang = () => new Promise(() => {});
  const brokenNs = hit => ({ idFromName: n => n, get: () => ({ hit }) });
  const cases = [
    ['no pre-filter binding', { FORM_RATE_LIMITER: undefined }],
    ['pre-filter throws', { FORM_RATE_LIMITER: { limit: async () => { throw new Error('x'); } } }],
    ['pre-filter malformed', { FORM_RATE_LIMITER: { limit: async () => ({}) } }],
    ['no budget binding', { EMAIL_BUDGET: undefined }],
    ['budget throws', { EMAIL_BUDGET: brokenNs(async () => { throw new Error('x'); }) }],
    ['budget malformed', { EMAIL_BUDGET: brokenNs(async () => ({ ok: 'yes' })) }],
    ['budget unknown scope', { EMAIL_BUDGET: brokenNs(async () => ({ ok: false, error: 'unknown scope' })) }],
  ];
  for (const [label, overrides] of cases) {
    const res = await worker.fetch(post('/api/contact', contact), makeEnv(overrides));
    assert.equal(res.status, 503, label);
    assert.equal(res.headers.get('Retry-After'), '60', label);
    assert.match((await res.json()).error, /try again in a few minutes.*\(715\) 210-9610/, label);
  }
  assert.equal(sends().length, 0);
  assert.ok(logs.some(l => l.includes('"control":"form_rate_limiter"')));
  assert.ok(logs.some(l => l.includes('"control":"email_budget"')));

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = worker.fetch(post('/api/contact', contact), makeEnv({ EMAIL_BUDGET: brokenNs(hang) }));
    for (let i = 0; i < 20; i++) { await new Promise(r => setImmediate(r)); mock.timers.tick(200); }
    assert.equal((await pending).status, 503, 'budget timeout');
  } finally {
    mock.timers.reset();
  }
  assert.equal(sends().length, 0);
});

test('provider quota and outage return a generic 503 without leaking detail', async () => {
  for (const make of [
    () => new Response(JSON.stringify({ name: 'daily_quota_exceeded', message: 'secret detail person@example.test' }), { status: 429 }),
    () => new Response('<html>oops</html>', { status: 500 }),
    () => { throw new TypeError('network'); },
  ]) {
    logs = [];
    providerResponse = make;
    const res = await worker.fetch(post('/api/contact', contact), makeEnv());
    assert.equal(res.status, 503);
    const text = await res.text();
    assert.ok(!text.includes('quota') && !text.includes('secret') && !text.includes('network'));
    assert.ok(logs.every(l => !l.includes('secret detail') && !l.includes('person@example.test')));
  }
});

test('provider send uses a timeout signal', async () => {
  await worker.fetch(post('/api/contact', contact), makeEnv());
  assert.ok(sends()[0].init.signal instanceof AbortSignal);
});

test('missing email configuration returns 503 without calling the provider', async () => {
  const res = await worker.fetch(post('/api/contact', contact), makeEnv({ RESEND_API_KEY: undefined }));
  assert.equal(res.status, 503);
  assert.equal(sends().length, 0);
});

test('Turnstile is mandatory: token required, verified, hostname and action checked', async () => {
  const env = makeEnv({ FORM_RATE_LIMITER: limiter(1000) });
  const withToken = { ...contact, turnstileToken: 'tok', company: '' };
  const fresh = i => ({ headers: { 'CF-Connecting-IP': `198.51.100.${i}` } });
  assert.equal((await worker.fetch(post('/api/contact', { ...contact, turnstileToken: undefined }, fresh(1)), env)).status, 403);
  assert.equal((await worker.fetch(post('/api/contact', { ...contact, turnstileToken: 'x'.repeat(2049) }, fresh(2)), env)).status, 403);
  assert.equal((await worker.fetch(post('/api/contact', withToken, fresh(3)), env)).status, 200);

  const verify = calls.find(c => c.url.startsWith('https://challenges.cloudflare.com/'));
  assert.equal(verify.init.body.get('secret'), 'test-secret-not-real');
  assert.equal(verify.init.body.get('response'), 'tok');
  assert.equal(verify.init.body.get('remoteip'), '198.51.100.3');

  siteverifyResponse = () => new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }));
  assert.equal((await worker.fetch(post('/api/contact', withToken, fresh(4)), env)).status, 403);
  siteverifyResponse = () => new Response(JSON.stringify({ success: true, hostname: 'evil.test' }));
  assert.equal((await worker.fetch(post('/api/contact', withToken, fresh(5)), env)).status, 403);
  siteverifyResponse = () => new Response(JSON.stringify({ success: true }));
  assert.equal((await worker.fetch(post('/api/contact', withToken, fresh(6)), env)).status, 403, 'hostname required');
  siteverifyResponse = () => new Response(JSON.stringify({ success: true, hostname: 'www.arkhamsolar.com', action: 'quote' }));
  assert.equal((await worker.fetch(post('/api/contact', withToken, fresh(7)), env)).status, 403, 'action mismatch');
  assert.equal((await worker.fetch(post('/api/quote', quote, fresh(8)), env)).status, 200, 'action match');
  siteverifyResponse = () => new Response(JSON.stringify({ success: true, hostname: 'www.arkhamsolar.com' }));
  assert.equal((await worker.fetch(post('/api/contact', withToken, fresh(10)), env)).status, 403, 'action required');

  siteverifyResponse = () => { throw new TypeError('down'); };
  const down = await worker.fetch(post('/api/contact', withToken, fresh(9)), env);
  assert.equal(down.status, 503);
  assert.equal(down.headers.get('Retry-After'), '60');

  assert.equal(sends().length, 2);
  // Failed verification never consumes the email budget.
  assert.equal(env.EMAIL_BUDGET.objects.size, 3); // two clients + global
});

test('Turnstile service errors are retryable 503s; visitor failures stay 403; neither sends or spends budget', async () => {
  const env = makeEnv({ FORM_RATE_LIMITER: limiter(1000) });
  const withToken = { ...contact, turnstileToken: 'tok', company: '' };
  let i = 20;
  const status = async () => {
    const res = await worker.fetch(post('/api/contact', withToken, { headers: { 'CF-Connecting-IP': `198.51.100.${i++}` } }), env);
    return { code: res.status, retry: res.headers.get('Retry-After'), body: await res.json() };
  };
  const service = [
    ['HTTP 500 with success:false body', () => new Response(JSON.stringify({ success: false, 'error-codes': ['internal-error'] }), { status: 500 })],
    ['HTTP 502 non-JSON', () => new Response('<html>bad gateway</html>', { status: 502 })],
    ['HTTP 200 non-JSON', () => new Response('not json')],
    ['HTTP 200 JSON null', () => new Response('null')],
    ['HTTP 200 success not boolean', () => new Response(JSON.stringify({ success: 'true', hostname: 'www.arkhamsolar.com', action: 'contact' }))],
    ['HTTP 200 HTTP-429-like rate limit', () => new Response(JSON.stringify({ success: false }), { status: 429 })],
    ['internal-error', () => new Response(JSON.stringify({ success: false, 'error-codes': ['internal-error'] }))],
    ['invalid-input-secret', () => new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-secret'] }))],
    ['missing-input-secret', () => new Response(JSON.stringify({ success: false, 'error-codes': ['missing-input-secret'] }))],
    ['bad-request', () => new Response(JSON.stringify({ success: false, 'error-codes': ['bad-request'] }))],
  ];
  for (const [name, respond] of service) {
    siteverifyResponse = respond;
    const r = await status();
    assert.equal(r.code, 503, name);
    assert.equal(r.retry, '60', name);
    assert.match(r.body.error, /call\/text us/, name);
  }
  const visitor = [
    ['invalid-input-response', ['invalid-input-response']],
    ['timeout-or-duplicate', ['timeout-or-duplicate']],
    ['missing-input-response', ['missing-input-response']],
    ['unknown code', ['something-new']],
    ['no codes', undefined],
  ];
  for (const [name, codes] of visitor) {
    siteverifyResponse = () => new Response(JSON.stringify({ success: false, ...(codes ? { 'error-codes': codes } : {}) }));
    assert.equal((await status()).code, 403, name);
  }
  assert.equal(sends().length, 0, 'no email for any Turnstile failure');
  assert.equal(env.EMAIL_BUDGET.objects.size, 0, 'no budget object touched');
  assert.ok(logs.some(l => l.includes('turnstile_siteverify')));
  assert.ok(!logs.some(l => l.includes('tok') || l.includes('198.51.100')), 'no token or IP logged');
});

test('Turnstile required without a secret fails closed; optional when not required', async () => {
  const res = await worker.fetch(post('/api/contact', contact), makeEnv({ TURNSTILE_SECRET_KEY: undefined }));
  assert.equal(res.status, 503);
  assert.ok(logs.some(l => l.includes('turnstile_secret')));
  const relaxed = makeEnv({ TURNSTILE_SECRET_KEY: undefined, TURNSTILE_REQUIRED: 'false' });
  assert.equal((await worker.fetch(post('/api/contact', { ...contact, turnstileToken: undefined }), relaxed)).status, 200);
  assert.equal(sends().length, 1);
  assert.ok(!calls.some(c => c.url.startsWith('https://challenges.cloudflare.com/')));
});

test('Turnstile test secrets are refused on production hosts', async () => {
  const env = makeEnv({ TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' });
  const res = await worker.fetch(post('/api/contact', contact), env);
  assert.equal(res.status, 503);
  assert.ok(logs.some(l => l.includes('turnstile_test_secret_in_production')));
  assert.equal(sends().length, 0);
});

test('static asset requests pass through to ASSETS', async () => {
  const res = await worker.fetch(new Request(`${HOST}/about`), makeEnv());
  assert.equal(await res.text(), 'asset');
});

test('local development hosts work only when ALLOWED_HOSTS opts in (with Turnstile test keys)', async () => {
  const local = 'http://localhost:8787';
  const testSecret = { TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' };
  assert.equal((await worker.fetch(post('/api/contact', contact, { host: local }), makeEnv(testSecret))).status, 404);
  // Test secrets answer with a placeholder hostname; accepted only off production hosts.
  siteverifyResponse = () => new Response(JSON.stringify({ success: true, hostname: 'example.com', action: 'test' }));
  const env = makeEnv({ ...testSecret, ALLOWED_HOSTS: 'localhost' });
  assert.equal((await worker.fetch(post('/api/contact', contact, { host: local }), env)).status, 200);
});

test('mock mail URL override is honoured only on loopback', async () => {
  const mockUrl = 'http://127.0.0.1:8798/emails';
  const seen = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push(String(url));
    if (String(url) === mockUrl) return new Response('{"id":"mock"}');
    return prev(url, init);
  };
  const local = 'http://localhost:8787';
  siteverifyResponse = () => new Response(JSON.stringify({ success: true, hostname: 'example.com' }));
  const localEnv = makeEnv({ ALLOWED_HOSTS: 'localhost', RESEND_API_URL: mockUrl, TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA' });
  assert.equal((await worker.fetch(post('/api/contact', contact, { host: local }), localEnv)).status, 200);
  assert.ok(seen.includes(mockUrl));

  seen.length = 0;
  // Real Turnstile echoes the widget's action; fixtures use the token to say which form.
  siteverifyResponse = init =>
    new Response(JSON.stringify({ success: true, hostname: 'www.arkhamsolar.com', action: init.body.get('response') === 'tok-quote' ? 'quote' : 'contact' }));
  for (const override of [mockUrl, 'https://attacker.example/emails', 'http://10.0.0.1/emails']) {
    seen.length = 0;
    const env = makeEnv({ RESEND_API_URL: override });
    assert.equal((await worker.fetch(post('/api/contact', contact), env)).status, 200);
    assert.ok(seen.includes('https://api.resend.com/emails') && !seen.includes(override), override);
  }
});

test('legitimate submissions pass every layer and produce exactly one mocked email each', async () => {
  const env = makeEnv();
  const a = await worker.fetch(post('/api/contact', contact), env);
  const b = await worker.fetch(post('/api/quote', quote, { headers: { 'CF-Connecting-IP': '2001:db8::1' } }), env);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(sends().length, 2);
  const [c, q] = sends().map(x => JSON.parse(x.init.body));
  assert.equal(c.from, 'Website <website@example.test>');
  assert.equal(c.reply_to, 'person@example.test');
  assert.match(c.html, /Line one\nLine two/);
  assert.match(q.subject, /^Quote Request: Residential Solar — Test Person$/);
  for (const label of ['Project Type', 'Property Type', 'Monthly Bill', 'Timeline', 'Budget', 'Address', 'Contact via']) {
    assert.ok(q.html.includes(label), label);
  }
  assert.ok(!c.html.includes('tok') && !q.html.includes('turnstileToken'), 'token is not emailed');
  assert.equal(sends()[0].init.headers.Authorization, 'Bearer test-key-not-real');
});

test('worker option allowlists match the quote form options', () => {
  const src = readFileSync(new URL('../../src/pages/Quote.js', import.meta.url), 'utf8');
  const options = [...src.matchAll(/<option>([^<]+)<\/option>/g)].map(m => m[1]);
  const allowed = new Set([
    ...QUOTE_OPTIONS.propertyType, ...QUOTE_OPTIONS.monthlyBill, ...QUOTE_OPTIONS.timeline, ...QUOTE_OPTIONS.budget,
  ]);
  assert.ok(options.length >= 20);
  for (const o of options) assert.ok(allowed.has(o), `worker allowlist missing "${o}"`);
  for (const [id, label] of Object.entries(QUOTE_OPTIONS.projectType)) {
    assert.ok(src.includes(`id: '${id}'`) && src.includes(`label: '${label}'`), id);
  }
});

test('entry module exports only the handler and the Durable Object class (workerd requirement)', async () => {
  const entry = await import('../index.js');
  assert.deepEqual(Object.keys(entry).sort(), ['EmailBudgetLimiter', 'default']);
  assert.equal(typeof entry.default.fetch, 'function');
  assert.equal(typeof entry.EmailBudgetLimiter.prototype.hit, 'function');
});

// ---------------------------------------------------------------- fallback (worker/fallback.js)

test('fallback entry keeps the Durable Object export and exports nothing else', async () => {
  const entry = await import('../fallback.js');
  assert.deepEqual(Object.keys(entry).sort(), ['EmailBudgetLimiter', 'default']);
  assert.equal(entry.EmailBudgetLimiter, EmailBudgetLimiter, 'same class as the main entry (migration lineage)');
});

test('fallback returns the friendly retry response and never reads the body, verifies or sends', async () => {
  const env = makeEnv();
  let bodyRead = false;
  const body = new ReadableStream({ pull() { bodyRead = true; } }, { highWaterMark: 0 });
  for (const path of ['/api/contact', '/api/quote']) {
    const res = await fallback.fetch(new Request(`${HOST}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: HOST }, body, duplex: 'half',
    }), env);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('Retry-After'), '300');
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.equal(res.headers.get('Content-Security-Policy'), "default-src 'none'; frame-ancestors 'none'");
    assert.deepEqual(await res.json(), { error: RETRY_LATER });
  }
  assert.equal(bodyRead, false);
  assert.equal(calls.length, 0, 'no siteverify or provider calls');
  assert.equal(env.EMAIL_BUDGET.objects.size, 0, 'budget untouched');
});

test('fallback keeps hostname, route and method denial and serves static assets', async () => {
  const env = makeEnv();
  const status = async (path, init = {}, host = HOST) => (await fallback.fetch(new Request(`${host}${path}`, init), env)).status;
  assert.equal(await status('/api/contact', { method: 'POST' }, 'https://arkham-solar.example.workers.dev'), 404);
  assert.equal(await status('/api/other', { method: 'POST' }), 404);
  assert.equal(await status('/api/contact'), 405);
  assert.equal(await status('/'), 200);
  assert.equal(await (await fallback.fetch(new Request(`${HOST}/quote`), env)).text(), 'asset');
});
