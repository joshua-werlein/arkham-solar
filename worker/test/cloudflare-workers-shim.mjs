// Lets Node's test runner import Worker modules that use `cloudflare:workers`
// (same approach as KIL's tests/support/cloudflare-workers-shim.mjs).
// Only the DurableObject base class is needed; workerd behaviour is checked
// separately with `wrangler dev` (see docs/AR-1_SECURITY_HANDOFF_2026-12-06.md).
// Used via: node --import ./worker/test/cloudflare-workers-shim.mjs --test ...
import { register } from 'node:module';

const stub = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }';
const hooks = `
export async function resolve(specifier, context, next) {
  if (specifier === 'cloudflare:workers') {
    return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(stub)}), shortCircuit: true };
  }
  return next(specifier, context);
}`;
register('data:text/javascript,' + encodeURIComponent(hooks));
