#!/usr/bin/env node
// AR-1 release preflight. Exit 1 unless the repository is configured for the
// coordinated Turnstile + email-budget release.
//
//   node scripts/release-check.mjs            preflight only (reads local files)
//   node scripts/release-check.mjs --build    preflight, then `react-scripts build`,
//                                             then verify the bundle it just wrote
//                                             (this is `npm run build:release`)
//   node scripts/release-check.mjs --built    preflight, then verify ./build as it
//                                             is now (cannot prove it is fresh)
//
// The site key is resolved with CRA's own dotenv module and file order, so the
// check and the build cannot disagree. Anything that could make them disagree
// is refused instead of interpreted: local override files, a process
// environment value, BUILD_PATH, duplicate or unparseable definitions.
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const at = p => join(root, p);
const read = p => readFileSync(at(p), 'utf8');
const mode = process.argv.includes('--build') ? 'build' : process.argv.includes('--built') ? 'built' : 'preflight';

const errors = [];
const fail = () => {
  console.error('Release check FAILED:\n - ' + errors.join('\n - '));
  process.exit(1);
};

const KEY = 'REACT_APP_TURNSTILE_SITE_KEY';
const TEST_SITE_KEY = /^[123]x0{20,}[A-Z]{2}$/;
const TEST_SITE_KEY_IN_TEXT = /[123]x0{20,}[A-Z]{2}/;
const SITE_KEY_FORMAT = /^0x[0-9A-Za-z_-]{10,}$/;
// CRA's order for NODE_ENV=production (react-scripts/config/env.js).
const DOTENV_ORDER = ['.env.production.local', '.env.local', '.env.production', '.env'];
const COMMITTED = '.env.production';

// ---------------------------------------------------------------- CRA's dotenv
let dotenv;
try {
  const craRequire = createRequire(at('node_modules/react-scripts/package.json'));
  dotenv = craRequire('dotenv');
} catch {
  errors.push('react-scripts is not installed (run `npm ci` first); its dotenv parser is required.');
  fail();
}

// dotenv parses line by line (no multi-line values), so parsing each line on
// its own with the same module gives exactly the assignments CRA would see.
// The split is dotenv 10's own line separator.
function definitions(file, name) {
  const found = [];
  const unsupported = [];
  read(file)
    .split(/\r\n|\n|\r/)
    .forEach((line, i) => {
      const parsed = dotenv.parse(line);
      if (Object.prototype.hasOwnProperty.call(parsed, name)) found.push({ line: i + 1, value: parsed[name] });
      else if (!/^\s*#/.test(line) && line.toUpperCase().includes(name)) unsupported.push(i + 1);
    });
  return { found, unsupported };
}

// ---------------------------------------------------------------- site key
const present = DOTENV_ORDER.filter(f => existsSync(at(f)));
const overriding = present.filter(f => f.endsWith('.local'));
if (overriding.length) {
  errors.push(`${overriding.join(', ')} present: local dotenv files override ${COMMITTED} at build time; remove or rename them for the release build.`);
}
if (process.env[KEY] !== undefined) {
  errors.push(`${KEY} is set in the process environment, which overrides ${COMMITTED}; unset it so the committed key is built.`);
}

let effectiveKey = '';
const definedIn = [];
for (const file of present) {
  const { found, unsupported } = definitions(file, KEY);
  if (unsupported.length) {
    errors.push(`${file} line(s) ${unsupported.join(', ')} mention ${KEY} in syntax CRA's dotenv ignores (for example \`export\`); use exactly ${KEY}=0x...`);
  }
  if (found.length > 1) {
    errors.push(`${file} defines ${KEY} ${found.length} times (lines ${found.map(d => d.line).join(', ')}); define it exactly once.`);
  }
  if (found.length) definedIn.push(file);
  if (file === COMMITTED && found.length) effectiveKey = found[found.length - 1].value;
}
if (definedIn.some(f => f !== COMMITTED)) {
  errors.push(`${KEY} must be defined only in ${COMMITTED} (also found in ${definedIn.filter(f => f !== COMMITTED).join(', ')}).`);
}
if (!effectiveKey) errors.push(`${KEY} is empty or missing in ${COMMITTED}.`);
else if (TEST_SITE_KEY.test(effectiveKey)) errors.push(`${KEY} is a Cloudflare test key.`);
else if (!SITE_KEY_FORMAT.test(effectiveKey)) errors.push(`${KEY} does not look like a Turnstile site key (0x...).`);

// ---------------------------------------------------------------- build location
// CRA builds into BUILD_PATH (read after the dotenv files load), but wrangler
// deploys ./build. Any BUILD_PATH would make the verified and deployed
// artifacts differ, so it is refused wherever CRA could read it.
if (process.env.BUILD_PATH !== undefined) errors.push('BUILD_PATH is set in the process environment; unset it (wrangler deploys ./build).');
for (const file of present) {
  if (definitions(file, 'BUILD_PATH').found.length) errors.push(`${file} defines BUILD_PATH; remove it (wrangler deploys ./build).`);
}

// ---------------------------------------------------------------- wrangler.jsonc
// Minimal JSONC: drop // and /* */ comments outside strings, then trailing commas.
function parseJsonc(text) {
  let out = '';
  for (let i = 0, inStr = false; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === '\\') out += text[++i];
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

const cfg = parseJsonc(read('wrangler.jsonc'));
if (cfg.workers_dev !== false) errors.push('wrangler.jsonc: workers_dev must be false.');
if (cfg.preview_urls !== false) errors.push('wrangler.jsonc: preview_urls must be false.');
if (cfg.routes || cfg.route) errors.push('wrangler.jsonc: routes must not be declared (custom domains are managed in the dashboard).');
if (cfg.assets?.directory !== './build') errors.push('wrangler.jsonc: assets.directory must be ./build (the verified bundle).');
if (cfg.vars?.TURNSTILE_REQUIRED !== 'true') errors.push('wrangler.jsonc: vars.TURNSTILE_REQUIRED must be "true".');
for (const k of ['RESEND_API_KEY', 'TO_EMAIL', 'TURNSTILE_SECRET_KEY', 'ALLOWED_HOSTS', 'RESEND_API_URL']) {
  if (cfg.vars && k in cfg.vars) errors.push(`wrangler.jsonc: ${k} must not be a plain var.`);
}
if (!cfg.ratelimits?.some(r => r.name === 'FORM_RATE_LIMITER')) errors.push('wrangler.jsonc: FORM_RATE_LIMITER binding missing.');
if (!cfg.durable_objects?.bindings?.some(b => b.name === 'EMAIL_BUDGET' && b.class_name === 'EmailBudgetLimiter')) {
  errors.push('wrangler.jsonc: EMAIL_BUDGET Durable Object binding missing.');
}
if (!cfg.migrations?.some(m => m.new_sqlite_classes?.includes('EmailBudgetLimiter'))) {
  errors.push('wrangler.jsonc: SQLite migration for EmailBudgetLimiter missing.');
}

if (errors.length) fail();

// ---------------------------------------------------------------- build + verify
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)],
  );
}

// Proves ./build is one coherent CRA output that embeds the checked key and no
// Cloudflare test key. With `since`, also proves it was written by this run.
function verifyBuild(since) {
  const buildDir = at('build');
  const manifestPath = join(buildDir, 'asset-manifest.json');
  if (!existsSync(manifestPath)) {
    errors.push('build/asset-manifest.json is missing; run the build first.');
    return;
  }
  if (since !== undefined && statSync(manifestPath).mtimeMs < since) {
    errors.push('build/asset-manifest.json was not written by this build (stale artifact).');
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    errors.push('build/asset-manifest.json is not valid JSON.');
    return;
  }
  const rel = f => relative(buildDir, f).split(sep).join('/');
  const listed = new Set(Object.values(manifest.files || {}).map(p => String(p).replace(/^\//, '')));
  const jsFiles = filesUnder(join(buildDir, 'static', 'js')).filter(f => f.endsWith('.js'));
  const unlisted = jsFiles.filter(f => !listed.has(rel(f)));
  if (!jsFiles.length) errors.push('build/static/js has no bundles.');
  if (unlisted.length) errors.push(`build has JavaScript not produced by this build: ${unlisted.map(rel).join(', ')}.`);
  const missing = [...listed].filter(p => p.endsWith('.js') && !existsSync(join(buildDir, p)));
  if (missing.length) errors.push(`asset-manifest lists missing files: ${missing.join(', ')}.`);
  if (!jsFiles.some(f => readFileSync(f, 'utf8').includes(effectiveKey))) {
    errors.push('Built bundle does not contain the checked site key.');
  }
  const textFiles = filesUnder(buildDir).filter(f => /\.(js|html|json|map|txt|css)$/.test(f));
  const withTestKey = textFiles.filter(f => TEST_SITE_KEY_IN_TEXT.test(readFileSync(f, 'utf8')));
  if (withTestKey.length) errors.push(`Cloudflare test site key found in: ${withTestKey.map(rel).join(', ')}.`);
}

if (mode === 'build') {
  const started = Date.now() - 2000; // allow for coarse filesystem timestamps
  const bin = at('node_modules/react-scripts/bin/react-scripts.js');
  const result = spawnSync(process.execPath, [bin, 'build'], { cwd: root, stdio: 'inherit', env: process.env });
  if (result.status !== 0) {
    errors.push(`react-scripts build failed (exit ${result.status ?? result.signal}).`);
    fail();
  }
  verifyBuild(started);
} else if (mode === 'built') {
  verifyBuild();
}

if (errors.length) fail();
console.log(
  mode === 'build'
    ? 'Release check passed: fresh build/ verified (checked site key present, no test key).'
    : mode === 'built'
      ? 'Release check passed for build/ as it is now (freshness not proven; use npm run build:release).'
      : 'Release check passed.',
);
