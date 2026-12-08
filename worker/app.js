// Cloudflare Worker implementation (entry: index.js): serves the static site and handles form submissions via Resend.
//
// /api/* request pipeline (AR-1 hardening), cheapest checks first:
//   method -> intended hostname -> route -> Origin/Fetch-Metadata -> Content-Type
//   -> declared size -> per-location pre-filter -> bounded body read -> JSON parse
//   -> honeypot -> field validation -> Turnstile -> authoritative per-client and
//   global email budget (Durable Objects) -> provider send (with timeout).
// Every limiter and Turnstile fails closed: if a control is missing, errors or
// times out, nothing is sent and the visitor gets a 503 retry response.
// Submitted content and client IPs are never logged.

import { limiterKey } from './limiter.js';

export const MAX_BODY_BYTES = 32 * 1024;
const PROVIDER_TIMEOUT_MS = 10_000;
const TURNSTILE_TIMEOUT_MS = 5_000;
const LIMITER_TIMEOUT_MS = 3_000;
const RESEND_URL = 'https://api.resend.com/emails';
const MAX_KEYS = 40;

// Hostnames allowed to reach /api/*. workers.dev and preview URLs are denied.
// Override with the ALLOWED_HOSTS var (comma-separated) only for local development.
export const DEFAULT_ALLOWED_HOSTS = ['arkhamsolar.com', 'www.arkhamsolar.com'];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

const API_SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { ...API_SECURITY_HEADERS, ...extra } });

const GENERIC_FAILURE = 'Failed to send. Please try again or call us.';
export const RETRY_LATER =
  "We couldn't send your request right now. Please try again in a few minutes, or call/text us at (715) 210-9610.";
const TOO_MANY =
  'Too many submissions. Please wait a few minutes and try again, or call/text us at (715) 210-9610.';

class HttpError extends Error {
  constructor(status, message, headers) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

const log = (event, detail = {}) => console.warn(JSON.stringify({ event, ...detail }));

// ---------------------------------------------------------------- ingress

export function allowedHosts(env) {
  const raw = typeof env.ALLOWED_HOSTS === 'string' ? env.ALLOWED_HOSTS : '';
  const list = raw.split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
  return new Set(list.length ? list : DEFAULT_ALLOWED_HOSTS);
}

function checkOrigin(request, url, hosts) {
  const site = request.headers.get('Sec-Fetch-Site');
  if (site && site !== 'same-origin') throw new HttpError(403, 'Forbidden');

  const origin = request.headers.get('Origin');
  if (!origin) throw new HttpError(403, 'Forbidden');
  let o;
  try {
    o = new URL(origin);
  } catch {
    throw new HttpError(403, 'Forbidden');
  }
  const secure = o.protocol === 'https:' || (o.protocol === 'http:' && LOCAL_HOSTS.has(o.hostname));
  if (!secure || !hosts.has(o.hostname) || o.host !== url.host) throw new HttpError(403, 'Forbidden');
}

function checkContentType(request) {
  const type = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new HttpError(415, 'Unsupported content type');
}

function checkDeclaredLength(request) {
  const declared = request.headers.get('Content-Length');
  if (declared === null) return;
  if (!/^\d+$/.test(declared)) throw new HttpError(400, 'Invalid request');
  if (Number(declared) > MAX_BODY_BYTES) throw new HttpError(413, 'Request too large');
}

// Reads at most MAX_BODY_BYTES regardless of Content-Length (handles chunked bodies).
export async function readBoundedBody(request, limit = MAX_BODY_BYTES) {
  if (!request.body) throw new HttpError(400, 'Invalid request');
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, 'Request too large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(400, 'Invalid request');
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid request');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > MAX_KEYS) {
    throw new HttpError(400, 'Invalid request');
  }
  return body;
}

// ---------------------------------------------------------------- abuse limits

const unavailable = (control, retryAfter = 60) => {
  log('control_unavailable', { control });
  return new HttpError(503, RETRY_LATER, { 'Retry-After': String(retryAfter) });
};
const tooMany = retryAfter =>
  new HttpError(429, TOO_MANY, { 'Retry-After': String(Math.max(1, Math.min(86_400, Math.ceil(retryAfter) || 60))) });

// Layer 1 — per-location pre-filter (Workers Rate Limiting binding). Cheap and
// checked before the body is read, but per-location and fixed-window, so it is
// not authoritative. Required: a missing binding or error fails closed.
async function preFilter(env, routeName, ip) {
  const binding = env.FORM_RATE_LIMITER;
  if (!binding || typeof binding.limit !== 'function') throw unavailable('form_rate_limiter');
  let outcome;
  try {
    outcome = await binding.limit({ key: `${routeName}:${limiterKey(ip)}` });
  } catch {
    throw unavailable('form_rate_limiter');
  }
  if (!outcome || typeof outcome.success !== 'boolean') throw unavailable('form_rate_limiter');
  if (!outcome.success) {
    log('rate_limited', { layer: 'location', route: routeName });
    throw tooMany(60);
  }
}

// Layer 2 — authoritative email budget (Durable Objects, exact across
// locations). Per-client first, then the site-wide budget. Required: a missing
// binding, error, timeout or unexpected answer fails closed.
async function budgetHit(env, name, scope) {
  const ns = env.EMAIL_BUDGET;
  if (!ns || typeof ns.idFromName !== 'function') throw unavailable('email_budget');
  let timer;
  try {
    const stub = ns.get(ns.idFromName(name));
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), LIMITER_TIMEOUT_MS);
    });
    const r = await Promise.race([stub.hit(scope), timeout]);
    if (r && r.ok === true) return;
    if (r && r.ok === false && Number.isFinite(r.retryAfter)) {
      log('rate_limited', { layer: scope === 'global' ? 'global_budget' : 'client_budget' });
      throw scope === 'global'
        ? new HttpError(503, RETRY_LATER, { 'Retry-After': String(Math.min(86_400, Math.ceil(r.retryAfter))) })
        : tooMany(r.retryAfter);
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
  } finally {
    clearTimeout(timer);
  }
  throw unavailable('email_budget');
}

async function reserveEmailBudget(env, ip) {
  await budgetHit(env, `client:${limiterKey(ip)}`, 'client');
  await budgetHit(env, 'global', 'global');
}

// Cloudflare's documented Turnstile test secrets (always pass / fail / spent).
const TEST_SECRET = /^[123]x0{30,}AA$/;
// siteverify error codes that mean the service or our own configuration
// failed, not the visitor: retry later (503) instead of "verification failed".
const TURNSTILE_SERVICE_ERRORS = new Set(['internal-error', 'missing-input-secret', 'invalid-input-secret', 'bad-request']);

// Turnstile is mandatory when TURNSTILE_REQUIRED is "true" (production) or a
// secret is configured. Required without a secret fails closed.
async function verifyTurnstile(env, token, ip, hosts, url, action) {
  const secret = env.TURNSTILE_SECRET_KEY;
  const required = env.TURNSTILE_REQUIRED === 'true';
  if (!secret) {
    if (required) throw unavailable('turnstile_secret');
    return;
  }
  const testSecret = TEST_SECRET.test(secret);
  if (testSecret && DEFAULT_ALLOWED_HOSTS.includes(url.hostname.toLowerCase())) {
    throw unavailable('turnstile_test_secret_in_production');
  }
  if (typeof token !== 'string' || !token || token.length > 2048) throw new HttpError(403, 'Verification failed');
  const form = new FormData();
  form.append('secret', secret);
  form.append('response', token);
  if (ip) form.append('remoteip', ip);
  let outcome;
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    });
    // An HTTP error from siteverify is a service failure, not a visitor verdict.
    if (!res.ok) throw new Error('siteverify status');
    outcome = await res.json();
  } catch {
    throw unavailable('turnstile_siteverify');
  }
  if (!outcome || typeof outcome !== 'object' || typeof outcome.success !== 'boolean') {
    throw unavailable('turnstile_siteverify');
  }
  if (outcome.success !== true) {
    // Service or configuration faults are retryable (503); anything else,
    // including unknown codes, is treated as a failed challenge (403).
    const codes = Array.isArray(outcome['error-codes']) ? outcome['error-codes'] : [];
    if (codes.some(c => TURNSTILE_SERVICE_ERRORS.has(c))) throw unavailable('turnstile_siteverify');
    throw new HttpError(403, 'Verification failed');
  }
  // Test secrets answer with a placeholder hostname/action; real secrets must
  // match both exactly (the widgets always send action "contact" or "quote").
  if (!testSecret) {
    if (!outcome.hostname || !hosts.has(String(outcome.hostname).toLowerCase())) throw new HttpError(403, 'Verification failed');
    if (outcome.action !== action) throw new HttpError(403, 'Verification failed');
  }
}

// ---------------------------------------------------------------- validation

// Built from escapes so the source stays ASCII (U+2028/2029 are line terminators).
const SINGLE_LINE_BAD = new RegExp('[\u0000-\u001f\u007f\u2028\u2029]');
const MULTI_LINE_BAD = new RegExp('[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]');
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export const QUOTE_OPTIONS = {
  projectType: {
    'residential-solar': 'Residential Solar',
    'commercial-solar': 'Commercial Solar',
    construction: 'Construction',
    'energy-storage': 'Energy Storage',
    'solar-construction': 'Solar + Construction',
    maintenance: 'Maintenance & Monitoring',
    consultation: 'Energy Consultation',
    other: 'Other / Unsure',
  },
  propertyType: ['Single Family Home', 'Multi-Family', 'Commercial Building', 'Industrial / Warehouse', 'Farm / Agricultural', 'Other'],
  monthlyBill: ['Under $100', '$100 – $250', '$250 – $500', '$500 – $1,000', 'Over $1,000'],
  timeline: ['As soon as possible', '1–3 months', '3–6 months', '6–12 months', 'Just exploring'],
  budget: ['Under $15,000', '$15,000 – $30,000', '$30,000 – $75,000', '$75,000 – $200,000', 'Over $200,000'],
  preferredContact: ['email', 'phone', 'either'],
};

const invalid = () => new HttpError(400, 'Missing required fields');

function str(body, key, { max, required = false, multiline = false }) {
  const v = body[key];
  if (v === undefined || v === null || v === '') {
    if (required) throw invalid();
    return '';
  }
  if (typeof v !== 'string') throw invalid();
  const s = v.trim();
  if (!s) {
    if (required) throw invalid();
    return '';
  }
  if (s.length > max || (multiline ? MULTI_LINE_BAD : SINGLE_LINE_BAD).test(s)) throw invalid();
  return s;
}

function email(body) {
  const s = str(body, 'email', { max: 254, required: true });
  if (!EMAIL_RE.test(s) || s.split('@')[0].length > 64) throw invalid();
  return s;
}

function oneOf(body, key, allowed) {
  const s = str(body, key, { max: 100 });
  if (s && !allowed.includes(s)) throw invalid();
  return s;
}

export function validateContact(body) {
  return {
    name: str(body, 'name', { max: 100, required: true }),
    email: email(body),
    phone: str(body, 'phone', { max: 40 }),
    subject: str(body, 'subject', { max: 150 }),
    message: str(body, 'message', { max: 5000, required: true, multiline: true }),
  };
}

export function validateQuote(body) {
  const types = QUOTE_OPTIONS.projectType;
  const rawType = str(body, 'projectType', { max: 100 });
  let projectType = '';
  if (rawType) {
    projectType = types[rawType] || (Object.values(types).includes(rawType) ? rawType : null);
    if (!projectType) throw invalid();
  }
  return {
    projectType,
    propertyType: oneOf(body, 'propertyType', QUOTE_OPTIONS.propertyType),
    monthlyBill: oneOf(body, 'monthlyBill', QUOTE_OPTIONS.monthlyBill),
    roofAge: str(body, 'roofAge', { max: 50 }),
    timeline: oneOf(body, 'timeline', QUOTE_OPTIONS.timeline),
    budget: oneOf(body, 'budget', QUOTE_OPTIONS.budget),
    notes: str(body, 'notes', { max: 5000, multiline: true }),
    name: str(body, 'name', { max: 100, required: true }),
    email: email(body),
    phone: str(body, 'phone', { max: 40 }),
    address: str(body, 'address', { max: 200 }),
    preferredContact: oneOf(body, 'preferredContact', QUOTE_OPTIONS.preferredContact),
  };
}

// ---------------------------------------------------------------- email

// Local acceptance tests may point at a mock mail server, but only on loopback:
// the override is ignored unless both the request and the target are localhost.
function resendUrl(env, url) {
  const override = env.RESEND_API_URL;
  if (!override || !LOCAL_HOSTS.has(url.hostname)) return RESEND_URL;
  try {
    const u = new URL(override);
    if (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname)) return u.href;
  } catch {
    /* fall through */
  }
  return RESEND_URL;
}

async function sendEmail(env, url, { subject, html, replyTo }) {
  if (!env.RESEND_API_KEY || !env.TO_EMAIL || !env.FROM_EMAIL) {
    log('email_not_configured');
    throw new HttpError(503, RETRY_LATER);
  }
  let res;
  try {
    res = await fetch(resendUrl(env, url), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: env.FROM_EMAIL,
        to: [env.TO_EMAIL],
        reply_to: replyTo,
        subject,
        html,
      }),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
  } catch {
    log('email_provider_unreachable');
    throw new HttpError(503, RETRY_LATER);
  }
  if (!res.ok) {
    // Provider error bodies can echo recipient or sender data; log only status and error name.
    let name = 'unknown';
    try {
      const detail = await res.json();
      if (detail && typeof detail.name === 'string') name = detail.name.slice(0, 64);
    } catch {
      /* ignore */
    }
    log('email_provider_error', { status: res.status, name });
    throw new HttpError(503, RETRY_LATER);
  }
}

const row = (label, value) =>
  value
    ? `<tr><td style="padding:6px 12px 6px 0;color:#666;font-size:13px;text-transform:uppercase;letter-spacing:1px;vertical-align:top;white-space:nowrap;">${label}</td><td style="padding:6px 0;color:#111;font-size:15px;">${esc(value)}</td></tr>`
    : '';

function contactEmail(f) {
  return {
    subject: `Website Contact: ${f.subject ? f.subject.slice(0, 100) : f.name}`,
    replyTo: f.email,
    html: `
      <h2 style="font-family:sans-serif;color:#111;">New Contact Message — arkhamsolar.com</h2>
      <table style="font-family:sans-serif;border-collapse:collapse;">
        ${row('Name', f.name)}
        ${row('Email', f.email)}
        ${row('Phone', f.phone)}
        ${row('Subject', f.subject)}
      </table>
      <p style="font-family:sans-serif;color:#111;font-size:15px;line-height:1.6;white-space:pre-wrap;border-top:1px solid #ddd;padding-top:12px;">${esc(f.message)}</p>
      <p style="font-family:sans-serif;color:#999;font-size:12px;">Reply to this email to respond directly to the customer.</p>`,
  };
}

function quoteEmail(f) {
  return {
    subject: `Quote Request: ${f.projectType || 'General'} — ${f.name.slice(0, 60)}`,
    replyTo: f.email,
    html: `
      <h2 style="font-family:sans-serif;color:#111;">New Quote Request — arkhamsolar.com</h2>
      <table style="font-family:sans-serif;border-collapse:collapse;">
        ${row('Project Type', f.projectType)}
        ${row('Property Type', f.propertyType)}
        ${row('Monthly Bill', f.monthlyBill)}
        ${row('Roof Age', f.roofAge)}
        ${row('Timeline', f.timeline)}
        ${row('Budget', f.budget)}
        ${row('Name', f.name)}
        ${row('Email', f.email)}
        ${row('Phone', f.phone)}
        ${row('Address', f.address)}
        ${row('Contact via', f.preferredContact)}
      </table>
      ${f.notes ? `<p style="font-family:sans-serif;color:#111;font-size:15px;line-height:1.6;white-space:pre-wrap;border-top:1px solid #ddd;padding-top:12px;"><strong>Notes:</strong><br/>${esc(f.notes)}</p>` : ''}
      <p style="font-family:sans-serif;color:#999;font-size:12px;">Reply to this email to respond directly to the customer.</p>`,
  };
}

const ROUTES = {
  '/api/contact': { name: 'contact', validate: validateContact, build: contactEmail },
  '/api/quote': { name: 'quote', validate: validateQuote, build: quoteEmail },
};

// ---------------------------------------------------------------- handler

async function handleApi(request, env, url) {
  if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed', { Allow: 'POST' });

  const hosts = allowedHosts(env);
  if (!hosts.has(url.hostname.toLowerCase())) throw new HttpError(404, 'Not found');

  const route = ROUTES[url.pathname];
  if (!route) throw new HttpError(404, 'Not found');

  checkOrigin(request, url, hosts);
  checkContentType(request);
  checkDeclaredLength(request);

  const ip = request.headers.get('CF-Connecting-IP') || '';
  await preFilter(env, route.name, ip);

  const body = await readBoundedBody(request);

  // Honeypot: real users never fill this field.
  if (body.company) return json({ ok: true });

  const fields = route.validate(body);
  await verifyTurnstile(env, body.turnstileToken, ip, hosts, url, route.name);
  await reserveEmailBudget(env, ip);

  await sendEmail(env, url, route.build(fields));
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        if (err instanceof HttpError) return json({ error: err.message }, err.status, err.headers);
        log('unhandled_error', { name: err && err.name });
        return json({ error: GENERIC_FAILURE }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
