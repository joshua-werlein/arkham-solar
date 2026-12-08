// AR-1 hardened fallback entry (deploy only on an approved rollback).
//
// Use it instead of `wrangler rollback` once the EmailBudgetLimiter migration
// (tag v1) is deployed: versions created before that migration cannot be
// assumed restorable, and pre-AR-1 handlers were unprotected.
//
// Deployed with the SAME wrangler.jsonc (same name, assets, bindings and
// migration lineage), overriding only the entry module:
//   npx wrangler deploy worker/fallback.js
// It keeps:
//   - the EmailBudgetLimiter export, so the binding, migration and stored
//     budget timestamps stay intact (never delete the class or its data);
//   - the exact static bundle in ./build, served by Workers Static Assets;
//   - the intended-hostname check (404 elsewhere) and method check.
// It sends no email and reads no request body: every form submission gets the
// same friendly 503 retry response (call/text number) that the full Worker
// returns when a control is unavailable. The site's forms show their own
// call/text message on any failure.
//
// Self-contained on purpose (only the Durable Object class is imported), so a
// defect in app.js cannot break the fallback.

export { EmailBudgetLimiter } from './limiter.js';

const DEFAULT_ALLOWED_HOSTS = ['arkhamsolar.com', 'www.arkhamsolar.com'];
const RETRY_LATER =
  "We couldn't send your request right now. Please try again in a few minutes, or call/text us at (715) 210-9610.";
const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

const reply = (data, status, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { ...HEADERS, ...extra } });

function allowedHosts(env) {
  const raw = typeof env.ALLOWED_HOSTS === 'string' ? env.ALLOWED_HOSTS : '';
  const list = raw.split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
  return new Set(list.length ? list : DEFAULT_ALLOWED_HOSTS);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    if (request.method !== 'POST') return reply({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    if (!allowedHosts(env).has(url.hostname.toLowerCase())) return reply({ error: 'Not found' }, 404);
    if (url.pathname !== '/api/contact' && url.pathname !== '/api/quote') return reply({ error: 'Not found' }, 404);

    console.warn(JSON.stringify({ event: 'unavailable', control: 'fallback_mode' }));
    return reply({ error: RETRY_LATER }, 503, { 'Retry-After': '300' });
  },
};
