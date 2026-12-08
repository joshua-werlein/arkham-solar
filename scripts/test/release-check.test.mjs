// Regression tests for scripts/release-check.mjs (AR-1 release preflight).
// Each case runs the real script in a temporary copy of the repository layout
// with the real dotenv package (the one react-scripts loads) and a stub
// react-scripts builder, so the --build orchestration is tested without a
// full CRA build. The real end-to-end build is exercised by `npm run build:release`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, rmSync, utimesSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const dotenvDir = dirname(createRequire(join(repo, 'node_modules/react-scripts/package.json')).resolve('dotenv/package.json'));

const KEY = '0x4AAAAAAAsyntheticReleaseKey01';
const OTHER = '0x4BBBBBBBsyntheticOtherKey002';
const TEST_KEY = '1x00000000000000000000AA';

// Stub builder: behaves like `react-scripts build` according to FAKE_BUILD.
const FAKE_BUILDER = `
const fs = require('fs'), path = require('path');
const mode = process.env.FAKE_BUILD || 'good';
const key = process.env.FAKE_KEY || '';
if (mode === 'fail') process.exit(1);
if (mode === 'none') process.exit(0);
const out = path.join(process.cwd(), process.env.BUILD_PATH || 'build');
if (mode !== 'keep') fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'static/js'), { recursive: true });
fs.writeFileSync(path.join(out, 'static/js/main.abc123.js'), 'var k="' + key + '";');
const files = { 'main.js': '/static/js/main.abc123.js', 'index.html': '/index.html' };
if (mode === 'testkey') {
  fs.writeFileSync(path.join(out, 'static/js/9.def456.chunk.js'), 'var t="${TEST_KEY}";');
  files['static/js/9.def456.chunk.js'] = '/static/js/9.def456.chunk.js';
}
fs.writeFileSync(path.join(out, 'index.html'), '<html></html>');
fs.writeFileSync(path.join(out, 'asset-manifest.json'), JSON.stringify({ files, entrypoints: ['static/js/main.abc123.js'] }));
`;

function sandbox({ envProduction = `REACT_APP_TURNSTILE_SITE_KEY=${KEY}\n`, files = {}, wrangler } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ar1-release-check-'));
  mkdirSync(join(dir, 'scripts'));
  cpSync(join(repo, 'scripts/release-check.mjs'), join(dir, 'scripts/release-check.mjs'));
  writeFileSync(join(dir, 'wrangler.jsonc'), wrangler ?? readRepo('wrangler.jsonc'));
  cpSync(dotenvDir, join(dir, 'node_modules/dotenv'), { recursive: true });
  mkdirSync(join(dir, 'node_modules/react-scripts/bin'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/react-scripts/package.json'), '{"name":"react-scripts","version":"0.0.0-stub"}');
  writeFileSync(join(dir, 'node_modules/react-scripts/bin/react-scripts.js'), FAKE_BUILDER);
  if (envProduction !== null) writeFileSync(join(dir, '.env.production'), envProduction);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

function readRepo(p) {
  return createRequire(import.meta.url)('node:fs').readFileSync(join(repo, p), 'utf8');
}

function run(dir, args = [], env = {}) {
  const base = { ...process.env };
  delete base.REACT_APP_TURNSTILE_SITE_KEY;
  delete base.BUILD_PATH;
  const r = spawnSync(process.execPath, [join(dir, 'scripts/release-check.mjs'), ...args], {
    cwd: dir,
    env: { ...base, FAKE_KEY: KEY, ...env },
    encoding: 'utf8',
  });
  rmSync(dir, { recursive: true, force: true });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const passes = (r, msg) => assert.equal(r.code, 0, `${msg}\n${r.out}`);
const fails = (r, pattern, msg) => {
  assert.equal(r.code, 1, `${msg} should fail\n${r.out}`);
  assert.match(r.out, pattern, msg);
};

test('a single committed real-format key passes; CRLF and quotes parse as CRA does', () => {
  passes(run(sandbox()), 'plain');
  passes(run(sandbox({ envProduction: `# comment\r\nREACT_APP_TURNSTILE_SITE_KEY=${KEY}\r\n` })), 'CRLF');
  passes(run(sandbox({ envProduction: `REACT_APP_TURNSTILE_SITE_KEY="${KEY}"\n` })), 'double quotes');
  passes(run(sandbox({ envProduction: `# REACT_APP_TURNSTILE_SITE_KEY=${TEST_KEY}\nREACT_APP_TURNSTILE_SITE_KEY=${KEY}\n` })), 'commented line ignored');
});

test('empty, missing, test and malformed keys fail', () => {
  fails(run(sandbox({ envProduction: 'REACT_APP_TURNSTILE_SITE_KEY=\n' })), /empty or missing/, 'empty');
  fails(run(sandbox({ envProduction: null })), /empty or missing/, 'no .env.production');
  fails(run(sandbox({ envProduction: `REACT_APP_TURNSTILE_SITE_KEY=${TEST_KEY}\n` })), /test key/, 'test key');
  fails(run(sandbox({ envProduction: 'REACT_APP_TURNSTILE_SITE_KEY=$OTHER_VAR\n' })), /does not look like/, 'expansion');
  fails(run(sandbox({ envProduction: `REACT_APP_TURNSTILE_SITE_KEY=" ${KEY}"\n` })), /does not look like/, 'quoted whitespace');
});

test('duplicate definitions fail, whichever value is last', () => {
  fails(run(sandbox({ envProduction: `REACT_APP_TURNSTILE_SITE_KEY=${KEY}\nREACT_APP_TURNSTILE_SITE_KEY=${TEST_KEY}\n` })), /2 times/, 'real then test');
  fails(run(sandbox({ envProduction: `REACT_APP_TURNSTILE_SITE_KEY=${KEY}\nREACT_APP_TURNSTILE_SITE_KEY=${OTHER}\n` })), /2 times/, 'two real-looking');
  fails(run(sandbox({ files: { '.env': `REACT_APP_TURNSTILE_SITE_KEY=${OTHER}\n` } })), /only in \.env\.production/, 'also in .env');
});

test('syntax CRA dotenv ignores is refused instead of interpreted', () => {
  fails(run(sandbox({ envProduction: `export REACT_APP_TURNSTILE_SITE_KEY=${KEY}\n` })), /syntax CRA's dotenv ignores/, 'export');
  fails(run(sandbox({ envProduction: `REACT_APP_TURNSTILE_SITE_KEY=${KEY}\nexport REACT_APP_TURNSTILE_SITE_KEY=${OTHER}\n` })), /syntax CRA's dotenv ignores/, 'export after real');
  fails(run(sandbox({ envProduction: `react_app_turnstile_site_key=${KEY}\n` })), /syntax CRA's dotenv ignores/, 'lower case');
  fails(run(sandbox({ envProduction: `REACT_APP_TURNSTILE_SITE_KEY: ${KEY}\n` })), /syntax CRA's dotenv ignores/, 'colon');
});

test('local override files and process environment overrides fail', () => {
  fails(run(sandbox({ files: { '.env.local': '' } })), /\.env\.local present/, '.env.local (even empty)');
  fails(run(sandbox({ files: { '.env.production.local': `REACT_APP_TURNSTILE_SITE_KEY=${KEY}\n` } })), /\.env\.production\.local/, '.env.production.local');
  fails(run(sandbox(), [], { REACT_APP_TURNSTILE_SITE_KEY: KEY }), /process environment/, 'same key in env');
  fails(run(sandbox(), [], { REACT_APP_TURNSTILE_SITE_KEY: '' }), /process environment/, 'empty env value');
});

test('BUILD_PATH is refused in the environment and in every dotenv file CRA reads', () => {
  fails(run(sandbox(), [], { BUILD_PATH: 'build' }), /BUILD_PATH is set/, 'env, even "build"');
  fails(run(sandbox({ envProduction: `REACT_APP_TURNSTILE_SITE_KEY=${KEY}\nBUILD_PATH=out\n` })), /\.env\.production defines BUILD_PATH/, '.env.production');
  fails(run(sandbox({ files: { '.env': 'BUILD_PATH=out\n' } })), /\.env defines BUILD_PATH/, '.env');
});

test('wrangler.jsonc must deploy ./build with the AR-1 controls', () => {
  const cfg = readRepo('wrangler.jsonc');
  fails(run(sandbox({ wrangler: cfg.replace('"./build"', '"./dist"') })), /assets\.directory/, 'assets dir');
  fails(run(sandbox({ wrangler: cfg.replace('"workers_dev": false', '"workers_dev": true') })), /workers_dev/, 'workers_dev');
  fails(run(sandbox({ wrangler: cfg.replace('"TURNSTILE_REQUIRED": "true"', '"TURNSTILE_REQUIRED": "false"') })), /TURNSTILE_REQUIRED/, 'turnstile');
});

test('--build verifies the bundle the build just wrote', () => {
  passes(run(sandbox(), ['--build']), 'fresh good build');
  fails(run(sandbox(), ['--build'], { FAKE_BUILD: 'fail' }), /react-scripts build failed/, 'build failure');
  fails(run(sandbox(), ['--build'], { FAKE_BUILD: 'testkey' }), /test site key found/, 'test key chunk');
  fails(run(sandbox(), ['--build'], { FAKE_KEY: OTHER }), /does not contain the checked site key/, 'different key built');
  fails(run(sandbox(), ['--build'], { FAKE_KEY: '' }), /does not contain the checked site key/, 'no key built');
});

test('--build rejects stale or mixed artifacts', () => {
  // A previous good build that the current build did not rewrite.
  const stale = sandbox({
    files: {
      'build/static/js/main.abc123.js': `var k="${KEY}";`,
      'build/asset-manifest.json': JSON.stringify({ files: { 'main.js': '/static/js/main.abc123.js' } }),
    },
  });
  const old = new Date(Date.now() - 3600_000);
  utimesSync(join(stale, 'build/asset-manifest.json'), old, old);
  fails(run(stale, ['--build'], { FAKE_BUILD: 'none' }), /stale artifact/, 'not rewritten');

  // Leftover JavaScript from an earlier build next to fresh output.
  const mixed = sandbox({ files: { 'build/static/js/old.999.chunk.js': `var k="${KEY}";` } });
  fails(run(mixed, ['--build'], { FAKE_BUILD: 'keep' }), /not produced by this build/, 'leftover chunk');
});

test('--built checks the current build/ and fails without one', () => {
  fails(run(sandbox(), ['--built']), /asset-manifest\.json is missing/, 'no build');
  const built = sandbox({
    files: {
      'build/static/js/main.abc123.js': `var k="${KEY}";`,
      'build/asset-manifest.json': JSON.stringify({ files: { 'main.js': '/static/js/main.abc123.js' } }),
    },
  });
  const r = run(built, ['--built']);
  passes(r, 'existing build');
  assert.match(r.out, /freshness not proven/);
});

test('sandboxes are removed', () => {
  const dir = sandbox();
  run(dir);
  assert.equal(existsSync(dir), false);
});
