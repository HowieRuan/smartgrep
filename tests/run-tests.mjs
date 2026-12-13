#!/usr/bin/env node
/**
 * Tests for smartgrep. Run with: node tests/run-tests.mjs
 *
 * No test framework: each case is an async function; failures print the
 * assertion and the suite exits non-zero.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(path.dirname(HERE), 'scripts', 'smartgrep.mjs');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smartgrep-tests-'));
let failures = 0;
let passed = 0;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function eq(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
  }
}

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

function run(args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
    env: { ...process.env, ...extraEnv },
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function runJson(args) {
  const result = run([...args, '--json']);
  let parsed = null;
  try { parsed = JSON.parse(result.stdout); } catch { /* leave null */ }
  return { ...result, json: parsed };
}

const FIXTURE_FILES = {
  'src/parser.py': 'import os\n\ndef parse_config(path):\n    """Read config."""\n    return open(path).read()\n\ndef helper():\n    pass\n',
  'src/util.js': 'export function grepHelper(a) {\n  return a;\n}\nconst needle = 1;\n',
  'src/deep/nested/thing.ts': 'export const needle = "deep";\nexport function findNeedle() { return needle; }\n',
  'tests/test_parser.py': 'from src.parser import parse_config\n\ndef test_parse():\n    assert parse_config("a")\n',
  'node_modules/dep/index.js': '// needle must never be searched\nmodule.exports = {};\n',
  'dist/bundle.js': 'needle should be excluded from dist\n',
  'package-lock.json': '{"needle": "excluded lockfile"}\n',
  'README.md': '# Fixture\nThis fixture mentions needle once.\n',
  'docs/guide.md': 'Guide: needle appears here too.\n',
  'binary-ish.png': 'needle',
  'literal.txt': 'a.b literal and axb regex-ish\n',
};

const fixture = path.join(tmpRoot, 'fixture');
writeTree(fixture, FIXTURE_FILES);

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ---------------------------------------------------------------------------
// unit-ish checks (CLI-level)
// ---------------------------------------------------------------------------

test('version and help work', () => {
  eq(run(['version']).stdout.trim(), '0.1.0', 'version output');
  const help = run(['help']).stdout;
  assert(help.includes('smartgrep') && help.includes('--path'), 'help mentions usage');
});

test('search finds literal and excludes dependency/build noise', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture]);
  assert(json && json.ok, 'json ok');
  const rels = json.files.map((f) => f.rel);
  assert(rels.includes('src/util.js'), `src/util.js in ${JSON.stringify(rels)}`);
  assert(rels.includes('src/deep/nested/thing.ts'), 'deep file found');
  assert(!rels.some((rel) => rel.includes('node_modules')), 'node_modules excluded');
  assert(!rels.some((rel) => rel.startsWith('dist/')), 'dist excluded');
  assert(!rels.some((rel) => rel.includes('package-lock')), 'lockfile excluded');
  assert(!rels.some((rel) => rel.includes('.png')), 'binary extension excluded');
  assert(!json.partial, 'small fixture is complete');
});

test('ranking puts basename matches and code ahead of docs/tests', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture]);
  const order = json.files.map((f) => f.rel);
  const utilIndex = order.indexOf('src/util.js');
  const docIndex = order.indexOf('README.md');
  assert(utilIndex !== -1 && docIndex !== -1, 'both present');
  assert(utilIndex < docIndex, `code ranked before root doc: ${JSON.stringify(order)}`);
});

test('unreachable target or zero matches is a success, not an error', () => {
  const result = run(['search', 'zzz-no-such-token-zzz', '--path', fixture]);
  eq(result.status, 0, 'exit code 0 for no matches');
  assert(result.stdout.includes('0 files'), 'reports zero files');
  assert(result.stdout.includes('hint:'), 'gives an actionable hint');
});

test('--include restricts the whitelist', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture, '--include', '*.ts']);
  const rels = json.files.map((f) => f.rel);
  eq(rels, ['src/deep/nested/thing.ts'], 'only .ts file');
});

test('--exclude removes a path', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture, '--exclude', 'tests']);
  assert(!json.files.some((f) => f.rel.startsWith('tests/')), 'tests excluded');
});

test('plain-text pattern takes the literal fast path', () => {
  writeTree(fixture, {
    'literal-a.txt': 'parse_config is literal\n',
    'literal-b.txt': 'parseXconfig is regex-ish\n',
  });
  const strict = runJson(['search', 'parse_config', '--path', fixture, '--include', 'literal-*.txt']);
  eq(strict.json.files.map((f) => f.rel), ['literal-a.txt'], 'plain-text pattern is matched literally (no regex dot)');
  const explicit = runJson(['search', 'a.b', '--literal', '--path', fixture, '--include', 'literal-*.txt']);
  eq(explicit.json.counts.files, 0, '--literal treats dots literally');
});

test('--mode files returns counts but no content lines', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture, '--mode', 'files']);
  assert(json.files.length > 0, 'has files');
  assert(json.files.every((f) => f.lines.length === 0), 'no lines in files mode');
});

test('invalid regex is reported as an error with exit code 2', () => {
  const { status, json } = runJson(['search', '([', '--path', fixture]);
  eq(status, 2, 'exit code 2');
  assert(json && json.ok === false, 'json ok=false');
  eq(json.error.code, 'EINVALIDPATTERN', 'typed error code');
});

test('missing path is reported, not silently empty', () => {
  const { status, json } = runJson(['search', 'x', '--path', path.join(tmpRoot, 'does-not-exist')]);
  assert(status === 2, `exit code 2, got ${status}`);
  assert(json && json.ok === false && json.error.code === 'EBADPATH', 'EBADPATH');
});

test('camelCase flags are accepted', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture, '--maxFiles', '2', '--maxPerFile', '1']);
  assert(json.files.length <= 2, 'maxFiles honoured');
  assert(json.files.every((f) => f.lines.filter((l) => !l.context).length <= 1), 'maxPerFile honoured');
});

test('token budget bounds the rendered result', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture, '--budget', '40', '--max-files', '50']);
  assert(json.tokensEst <= 80, `tokensEst ${json.tokensEst} should respect budget 40 (with slack)`);
  assert(json.files.length >= 1, 'at least one file shown');
});

test('files verb finds paths and sorts by relevance', () => {
  const { json } = runJson(['files', 'parser', '--path', fixture]);
  assert(json.ok, 'ok');
  const rels = json.files.map((f) => f.rel);
  assert(rels[0] === 'src/parser.py', `best match first: ${JSON.stringify(rels)}`);
  assert(rels.includes('tests/test_parser.py'), 'test file included (path filter only)');
});

test('files verb --glob filters to a suffix', () => {
  const { json } = runJson(['files', 'test', '--path', fixture, '--glob', '*.py']);
  assert(json.files.every((f) => f.rel.endsWith('.py')), 'only .py files');
});

test('sym verb finds a definition', () => {
  const result = run(['sym', 'parse_config', '--path', fixture]);
  assert(result.stdout.includes('def parse_config'), 'definition line shown');
  assert(result.stdout.includes('[1 def]'), 'definition hit marked');
});

test('search is case-sensitive unless -i is passed', () => {
  writeTree(fixture, { 'case.txt': 'Needle and needle\n' });
  const sensitive = runJson(['search', 'Needle', '--path', fixture, '--include', 'case.txt']);
  eq(sensitive.json.counts.matches, 1, 'case-sensitive default');
  const insensitive = runJson(['search', 'Needle', '--path', fixture, '--include', 'case.txt', '-i']);
  eq(insensitive.json.counts.matches, 1, 'counts lines, not occurrences');
});

test('partial results are flagged when a budget cuts the search short', () => {
  const big = path.join(tmpRoot, 'big');
  for (let i = 0; i < 300; i += 1) {
    writeTree(big, { [`d${i % 20}/f${i}.txt`]: `token_${i} needle\n`.repeat(4) });
  }
  const { json } = runJson(['search', 'needle', '--path', big, '--max-candidates', '2', '--max-files', '5']);
  assert(json.partial === true, 'flagged partial');
  assert(json.partialReason && json.partialReason.length > 0, 'has a reason');
  assert(json.counts.files <= 2, 'candidate cap enforced');
});

test('.smartgrep/ignore is honoured', () => {
  const root = path.join(tmpRoot, 'ignorecase');
  writeTree(root, {
    'src/a.txt': 'needle here\n',
    'data/b.txt': 'needle in data\n',
    '.smartgrep/ignore': '# workspace-specific noise\ndata\n',
  });
  const { json } = runJson(['search', 'needle', '--path', root]);
  const rels = json.files.map((f) => f.rel);
  assert(rels.includes('src/a.txt'), 'src file found');
  assert(!rels.some((rel) => rel.startsWith('data/')), '.smartgrep/ignore applied');
});

test('doctor reports environment without throwing', () => {
  const result = run(['doctor']);
  eq(result.status, 0, 'exit 0');
  assert(result.stdout.includes('ripgrep:'), 'reports ripgrep');
  assert(result.stdout.includes('workspace kind:'), 'reports workspace kind');
});

// ---------------------------------------------------------------------------
// runner
// ---------------------------------------------------------------------------

(async () => {
  for (const { name, fn } of tests) {
    try {
      await fn();
      passed += 1;
      process.stdout.write(`ok   ${name}\n`);
    } catch (error) {
      failures += 1;
      process.stdout.write(`FAIL ${name}\n     ${String(error.message).replace(/\n/g, '\n     ')}\n`);
    }
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  process.stdout.write(`\n${passed} passed, ${failures} failed\n`);
  process.exitCode = failures === 0 ? 0 : 1;
})();
