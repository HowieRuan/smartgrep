#!/usr/bin/env node
/**
 * smartgrep v1.1 test suite.
 * No framework, no dependencies. Every test is isolated in a temp workspace.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractSymbols, buildIndex, verifyIndex, readIndex } from '../scripts/lib/symbol-index.mjs';
import { planScope } from '../scripts/lib/planner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const CLI = path.join(ROOT, 'scripts', 'smartgrep.mjs');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smartgrep-v11-tests-'));
let failures = 0;
let passed = 0;

function assert(condition, message) { if (!condition) throw new Error(message); }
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
function makeRoot(name, files = {}) {
  const root = path.join(tmpRoot, name);
  fs.mkdirSync(root, { recursive: true });
  writeTree(root, files);
  return root;
}
function run(args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 60000, windowsHide: true,
    env: { ...process.env, ...extraEnv },
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}
function runJson(args, extraEnv = {}) {
  const result = run([...args, '--json'], extraEnv);
  let json = null;
  try { json = JSON.parse(result.stdout); } catch { /* leave null */ }
  return { ...result, json };
}

const fixture = makeRoot('fixture', {
  'src/parser.py': 'import os\n\ndef parse_config(path):\n    """Read config."""\n    return open(path).read()\n\ndef helper():\n    pass\n',
  'src/util.js': 'export function grepHelper(a) {\n  return a;\n}\nconst needle = 1;\n',
  'src/deep/nested/thing.ts': 'export const needle = "deep";\nexport function findNeedle() { return needle; }\n',
  'tests/test_parser.py': 'from src.parser import parse_config\n\ndef test_parse():\n    assert parse_config("a")\n',
  'node_modules/dep/index.js': '// needle must never be searched\nmodule.exports = {};\n',
  'dist/bundle.js': 'needle should be excluded from dist\n',
  'dist/thing.min.js': 'needle should be excluded from min\n',
  'package-lock.json': '{"needle": "excluded lockfile"}\n',
  'README.md': '# Fixture\nThis fixture mentions needle once.\n',
  'docs/guide.md': 'Guide: needle appears here too.\n',
  'binary-ish.png': 'needle',
  'literal.txt': 'a.b literal and axb regex-ish\n',
});

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ---------------------------------------------------------------------------
// Baseline behaviour + regressions fixed in v1.1
// ---------------------------------------------------------------------------

test('version and help advertise v1.1 verbs', () => {
  eq(run(['version']).stdout.trim(), '1.1.0', 'version output');
  const help = run(['help']).stdout;
  for (const word of ['smartgrep', '--path', 'plan', 'index', '--explain', '--offset']) assert(help.includes(word), `help mentions ${word}`);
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
  assert(!json.partial && json.complete, 'small fixture is complete');
});

test('positive includes cannot re-enable denied dirs or minified files', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture, '--include', '*.js']);
  const rels = json.files.map((f) => f.rel);
  assert(rels.includes('src/util.js'), 'normal js included');
  assert(!rels.some((rel) => rel.startsWith('dist/')), 'dist stays denied');
  assert(!rels.some((rel) => rel.includes('node_modules')), 'node_modules stays denied');
});

test('plain-name exclude removes both a file and a directory', () => {
  const root = makeRoot('exclude-file', { 'src/a.txt': 'needle\n', 'foo.txt': 'needle\n', 'sub/foo.txt': 'needle\n' });
  const { json } = runJson(['search', 'needle', '--path', root, '--exclude', 'foo.txt']);
  eq(json.files.map((f) => f.rel), ['src/a.txt'], 'file-name exclude applied at every depth');
});

test('ranking puts basename matches and code ahead of docs/tests', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture]);
  const order = json.files.map((f) => f.rel);
  assert(order.indexOf('src/util.js') < order.indexOf('README.md'), `code before doc: ${JSON.stringify(order)}`);
});

test('no matches is success with an actionable hint', () => {
  const result = run(['search', 'zzz-no-such-token-zzz', '--path', fixture]);
  eq(result.status, 0, 'exit 0');
  assert(result.stdout.includes('0 files') && result.stdout.includes('hint:'), 'reports zero + hint');
});

test('--include restricts the whitelist', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture, '--include', '*.ts']);
  eq(json.files.map((f) => f.rel), ['src/deep/nested/thing.ts'], 'only .ts file');
});

test('plain-text pattern takes the literal fast path', () => {
  writeTree(fixture, { 'literal-a.txt': 'parse_config is literal\n', 'literal-b.txt': 'parseXconfig is regex-ish\n' });
  const strict = runJson(['search', 'parse_config', '--path', fixture, '--include', 'literal-*.txt']);
  eq(strict.json.files.map((f) => f.rel), ['literal-a.txt'], 'plain text matched literally');
  const explicit = runJson(['search', 'a.b', '--literal', '--path', fixture, '--include', 'literal-*.txt']);
  eq(explicit.json.counts.files, 0, '--literal treats dots literally');
});

test('--mode files returns no content lines', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture, '--mode', 'files']);
  assert(json.files.length > 0, 'has files');
  assert(json.files.every((f) => f.lines.length === 0), 'no lines in files mode');
});

test('invalid regex and invalid file type are typed errors', () => {
  const regex = runJson(['search', '([', '--path', fixture]);
  eq(regex.status, 2, 'regex exit 2');
  eq(regex.json.error.code, 'EINVALIDPATTERN', 'regex error code');
  const type = runJson(['search', 'x', '--path', fixture, '--type', 'definitely-not-a-type']);
  eq(type.status, 2, 'type exit 2');
  eq(type.json.error.code, 'EINVALIDTYPE', 'type error code');
});

test('missing path is reported, not silently empty', () => {
  const { status, json } = runJson(['search', 'x', '--path', path.join(tmpRoot, 'does-not-exist')]);
  eq(status, 2, 'exit 2');
  eq(json.error.code, 'EBADPATH', 'EBADPATH');
});

test('camelCase flags are accepted', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture, '--maxFiles', '2', '--maxPerFile', '1']);
  assert(json.files.length <= 2, 'maxFiles honoured');
  assert(json.files.every((f) => f.lines.filter((l) => !l.context).length <= 1), 'maxPerFile honoured');
});

test('token budget bounds the rendered result', () => {
  const { json } = runJson(['search', 'needle', '--path', fixture, '--budget', '200', '--max-files', '50']);
  assert(json.tokensEst <= 260, `tokensEst ${json.tokensEst} respects budget 200 with slack`);
  assert(json.files.length >= 1, 'at least one file shown');
});

test('files verb supports OR groups and ripgrep globs', () => {
  const or = runJson(['files', 'parser|util', '--path', fixture]);
  assert(or.json.files.some((f) => f.rel === 'src/parser.py'), 'parser group matched');
  assert(or.json.files.some((f) => f.rel === 'src/util.js'), 'util group matched');
  const glob = runJson(['files', '*.{py,js}', '--glob', '*.{py,js}', '--path', fixture]);
  assert(glob.json.files.length >= 3, 'brace glob delegated to ripgrep');
  assert(glob.json.files.every((f) => /\.(py|js)$/.test(f.rel)), 'glob suffix filter');
});

test('single-file search works in auto and files modes', () => {
  const file = path.join(fixture, 'src', 'parser.py');
  const auto = runJson(['search', 'parse_config', '--path', file]);
  eq(auto.json.counts.files, 1, 'single file found');
  assert(auto.json.files[0].lines.length > 0, 'single file has lines');
  const files = runJson(['search', 'parse_config', '--path', file, '--mode', 'files']);
  eq(files.json.counts.files, 1, 'single file files-mode found');
  assert(files.json.files[0].lines.length === 0, 'single file files-mode has no lines');
});

test('CRLF sources parse without bogus path entries', () => {
  const root = makeRoot('crlf', { 'a.txt': 'alpha\r\nneedle one\r\nneedle two\r\n' });
  const { json } = runJson(['search', 'needle', '--path', root]);
  eq(json.counts.files, 1, 'one real file');
  eq(json.counts.matches, 2, 'two matches');
  eq(json.files[0].rel, 'a.txt', 'no match text leaked into path');
});

test('full-scan disables the size cap while thorough keeps it', () => {
  const root = makeRoot('large-file', { 'big.txt': 'needle\n' + 'x'.repeat(3 * 1024 * 1024) });
  const normal = runJson(['search', 'needle', '--path', root]);
  eq(normal.json.counts.files, 0, 'default 2M cap skips 3MB file');
  const full = runJson(['search', 'needle', '--path', root, '--full-scan']);
  eq(full.json.counts.files, 1, 'full-scan reads 3MB file');
  const thorough = runJson(['search', 'needle', '--path', root, '--thorough']);
  eq(thorough.json.counts.files, 0, 'thorough does not imply full-scan');
});

test('exact per-file count is not mislabeled as capped', () => {
  const root = makeRoot('counts', { 'five.txt': 'needle\n'.repeat(5), 'six.txt': 'needle\n'.repeat(6) });
  const { json } = runJson(['search', 'needle', '--path', root, '--mode', 'count']);
  const five = json.files.find((f) => f.rel === 'five.txt');
  const six = json.files.find((f) => f.rel === 'six.txt');
  assert(five && !five.countCapped && five.count === 5, 'exactly five is not capped');
  assert(six && six.countCapped && six.count === 5, 'six is capped at five');
});

test('multiline files mode strips content from JSON', () => {
  const root = makeRoot('multiline', { 'a.txt': 'BEGIN\nmiddle\nEND\n' });
  const { json } = runJson(['search', 'BEGIN[\\s\\S]*?END', '--path', root, '--multiline', '--mode', 'files']);
  eq(json.counts.files, 1, 'multiline match found');
  assert(json.files[0].lines.length === 0, 'files mode has no lines');
});

test('offset pagination and explainable score parts work', () => {
  const first = runJson(['search', 'needle', '--path', fixture, '--explain', '--max-files', '1']);
  assert(first.json.files[0].scoreParts, 'score parts present');
  const sum = Object.values(first.json.files[0].scoreParts).reduce((a, b) => a + b, 0);
  eq(sum, first.json.files[0].score, 'score parts sum to score');
  const second = runJson(['search', 'needle', '--path', fixture, '--offset', '1', '--max-files', '1']);
  assert(second.json.coverage.offsetFiles === 1, 'offset recorded');
  assert(second.json.files[0].rel !== first.json.files[0].rel, 'offset changes first result');
});

test('CJK tokens participate in path ranking', () => {
  const root = makeRoot('cjk', {
    '配置解析.py': '配置解析 needle\n',
    'docs/other.md': 'needle\n',
  });
  const { json } = runJson(['search', '配置解析', '--path', root]);
  eq(json.files[0].rel, '配置解析.py', 'CJK basename wins');
});

test('candidate cap is exact, partial, and not an unreadable error', () => {
  const root = makeRoot('cap', {});
  for (let i = 0; i < 40; i += 1) writeTree(root, { [`d${i % 5}/f${i}.txt`]: 'needle\n'.repeat(3) });
  const { json } = runJson(['search', 'needle', '--path', root, '--max-candidates', '2', '--max-files', '5']);
  assert(json.partial && !json.complete, 'flagged partial');
  eq(json.partialReason, 'candidate budget reached (pattern matched many files)', 'candidate reason');
  eq(json.counts.files, 2, 'candidate cap exact');
  eq(json.errors, 0, 'budget kill is not an unreadable error');
  assert(json.files.every((f) => f.count > 0), 'no zero-match candidates');
});

test('mtime sort stats beyond the old 250-candidate prefix', () => {
  const root = makeRoot('mtime', {});
  for (let i = 0; i < 280; i += 1) {
    const rel = `f${String(i).padStart(3, '0')}.txt`;
    writeTree(root, { [rel]: 'needle\n' });
    const when = new Date(Date.now() - (280 - i) * 1000);
    fs.utimesSync(path.join(root, rel), when, when);
  }
  const { json } = runJson(['search', 'needle', '--path', root, '--sort', 'mtime', '--max-files', '5']);
  eq(json.files[0].rel, 'f279.txt', 'newest file first beyond 250');
});

// ---------------------------------------------------------------------------
// Config / init / planner
// ---------------------------------------------------------------------------

test('config defaults are loaded and CLI flags override them', () => {
  const root = makeRoot('config', {
    'a.txt': 'needle\n',
    '.smartgrep/config.json': JSON.stringify({ version: 1, search: { maxFiles: 1, budget: 500 }, exclude: ['data'] }),
    'data/b.txt': 'needle\n',
    'c.txt': 'needle\n',
  });
  const configured = runJson(['search', 'needle', '--path', root]);
  eq(configured.json.files.length, 1, 'config maxFiles applied');
  assert(!configured.json.files.some((f) => f.rel.startsWith('data/')), 'config exclude applied');
  const overridden = runJson(['search', 'needle', '--path', root, '--max-files', '5']);
  eq(overridden.json.files.length, 2, 'CLI maxFiles overrides config');
});

test('thorough and full-scan keep their promised timeout over config', () => {
  const root = makeRoot('timeout-config', {
    'a.txt': 'needle\n',
    '.smartgrep/config.json': JSON.stringify({ version: 1, search: { timeoutMs: 1000 } }),
  });
  const thorough = runJson(['search', 'needle', '--path', root, '--thorough']);
  eq(thorough.json.coverage.limits.timeoutMs, 25000, 'thorough timeout survives config');
  const full = runJson(['search', 'needle', '--path', root, '--full-scan']);
  eq(full.json.coverage.limits.timeoutMs, 25000, 'full-scan timeout survives config');
});

test('invalid config fails loudly before search', () => {
  const root = makeRoot('bad-config', { '.smartgrep/config.json': '{"search":{"timeoutMs":-1}}' });
  const { status, json } = runJson(['search', 'x', '--path', root]);
  eq(status, 2, 'exit 2');
  eq(json.error.code, 'EBADCONFIG', 'EBADCONFIG');
});

test('init creates templates and never clobbers existing files', () => {
  const root = makeRoot('init', {});
  const first = runJson(['init', '--path', root]);
  assert(first.json && first.json.created && first.json.created.length === 2, `config + ignore created (status=${first.status} stdout=${first.stdout} stderr=${first.stderr})`);
  writeTree(root, { '.smartgrep/config.json': '{"version":1,"search":{"maxFiles":7}}' });
  const second = runJson(['init', '--path', root]);
  assert(second.json && second.json.created, `second init json missing (status=${second.status} stdout=${second.stdout} stderr=${second.stderr})`);
  eq(second.json.created.length, 0, 'nothing created second time');
  assert(second.json.skipped.length === 2, 'existing files kept');
  assert(JSON.parse(fs.readFileSync(path.join(root, '.smartgrep/config.json'), 'utf8')).search.maxFiles === 7, 'content unchanged');
});

test('planner recommends a code scope over tests without reading content', () => {
  const root = makeRoot('planner', {
    'package.json': '{}',
    'src/a.py': 'def parse_config():\n    pass\n',
    'src/b.js': 'export function helper() {}\n',
    'tests/test_a.py': 'def test_parse_config():\n    pass\n',
  });
  const { json } = runJson(['plan', 'parse_config', '--path', root]);
  eq(json.recommendedRel, 'src', 'src recommended');
  eq(json.coverage.contentReads, 0, 'planner never reads content');
  assert(json.command.includes('smartgrep search'), 'next command provided');
  assert(json.command.includes(root), 'next command uses the absolute requested root');
  assert(json.coverage.complete, 'listing complete');
});

test('planner treats a .git file as a project marker (linked worktree)', () => {
  const root = makeRoot('planner-worktree', {
    '.git': 'gitdir: /tmp/example\n',
    'src/a.py': 'def alpha():\n    pass\n',
  });
  const { json } = runJson(['plan', 'alpha', '--path', root]);
  eq(json.recommendedRel, '.', 'linked worktree root recommended');
  eq(json.confidence, 'high', 'project marker confidence');
});

test('nearest project config is inherited by nested paths', () => {
  const root = makeRoot('inherit', {
    'package.json': '{}',
    '.smartgrep/config.json': JSON.stringify({ version: 1, search: { maxFiles: 1 } }),
    'src/a.txt': 'needle\n',
    'src/b.txt': 'needle\n',
  });
  const { json } = runJson(['search', 'needle', '--path', path.join(root, 'src')]);
  eq(json.files.length, 1, 'parent project config inherited');
});

// ---------------------------------------------------------------------------
// Symbol index
// ---------------------------------------------------------------------------

test('symbol extraction separates definitions from calls/comments', () => {
  const symbols = extractSymbols('// def fake():\ndef real():\n    pass\nreal()\nclass Thing:\n    pass\n', 'a.py');
  assert(symbols.some((s) => s.name === 'real' && s.kind === 'function'), 'real function found');
  assert(!symbols.some((s) => s.name === 'fake'), 'comment ignored');
  assert(symbols.some((s) => s.name === 'Thing' && s.kind === 'class'), 'class found');
});

test('sym cold build, warm reuse, kind and max work', () => {
  const root = makeRoot('sym', {
    'a.py': 'def alpha():\n    pass\ndef alphabet():\n    pass\n',
    'b.js': 'export function beta() {}\nclass Widget {}\n',
  });
  const cold = runJson(['sym', 'alpha', '--path', root]);
  eq(cold.json.counts.symbols, 1, 'cold symbol found');
  assert(cold.json.coverage.built, 'cold build reported');
  const warm = runJson(['sym', 'alpha', '--path', root]);
  eq(warm.json.counts.symbols, 1, 'warm symbol found');
  assert(!warm.json.coverage.built, 'warm index reused');
  const kind = runJson(['sym', 'Widget', '--path', root, '--kind', 'class']);
  eq(kind.json.counts.symbols, 1, 'kind filter works');
  const max = runJson(['sym', 'alpha', '--path', root, '--max', '1']);
  eq(max.json.counts.symbols, 1, 'max applied');
  assert(!max.json.truncated, 'exact limit is not called truncated');
  const prefix = runJson(['sym', 'alpha', '--path', root, '--prefix', '--max', '1']);
  assert(prefix.json.truncated, 'prefix result beyond max is truncated');
});

test('sym --no-index falls back to live search', () => {
  const root = makeRoot('sym-fallback', { 'a.py': 'def alpha():\n    pass\nalpha()\n' });
  const { json } = runJson(['sym', 'alpha', '--path', root, '--no-index']);
  eq(json.verb, 'sym', 'verb preserved');
  assert(json.index && json.index.used === false, 'fallback reported');
  assert(json.files.length > 0, 'live results returned');
});

test('index build/status/verify are real and read-only status writes nothing', () => {
  const root = makeRoot('index-verbs', { 'a.py': 'def alpha():\n    pass\n' });
  const build = runJson(['index', 'build', '--path', root]);
  assert(build.json.ok && build.json.index.files === 1, 'index build works');
  const file = path.join(root, '.smartgrep/index/symbols.json.gz');
  const before = fs.statSync(file).mtimeMs;
  const status = runJson(['index', 'status', '--path', root]);
  assert(status.json.index && status.json.index.symbols >= 1, 'status reads index');
  eq(fs.statSync(file).mtimeMs, before, 'status does not rewrite index');
  const verify = runJson(['index', 'verify', '--path', root]);
  assert(verify.json.verification.fresh, 'sha256 verify fresh');
});

test('index update detects added, modified and deleted files', () => {
  const root = makeRoot('index-mutation', { 'a.py': 'def alpha():\n    pass\n' });
  runJson(['index', 'build', '--path', root]);
  writeTree(root, { 'b.py': 'def beta():\n    pass\n' });
  fs.appendFileSync(path.join(root, 'a.py'), '\ndef gamma():\n    pass\n');
  fs.unlinkSync(path.join(root, 'a.py'));
  writeTree(root, { 'a.py': 'def delta():\n    pass\n' });
  const update = runJson(['index', 'update', '--path', root]);
  assert(update.json.ok, 'update ok');
  const alpha = runJson(['sym', 'alpha', '--path', root]);
  eq(alpha.json.counts.symbols, 0, 'deleted symbol pruned');
  const beta = runJson(['sym', 'beta', '--path', root]);
  eq(beta.json.counts.symbols, 1, 'new file indexed');
  const delta = runJson(['sym', 'delta', '--path', root]);
  eq(delta.json.counts.symbols, 1, 'replacement file indexed');
});

test('corrupt index is reported and rebuilt', () => {
  const root = makeRoot('index-corrupt', { 'a.py': 'def alpha():\n    pass\n' });
  runJson(['index', 'build', '--path', root]);
  fs.writeFileSync(path.join(root, '.smartgrep/index/symbols.json.gz'), 'not gzip');
  const status = runJson(['index', 'status', '--path', root]);
  assert(status.json.error, 'corruption reported');
  const sym = runJson(['sym', 'alpha', '--path', root]);
  eq(sym.json.counts.symbols, 1, 'rebuilt automatically');
  assert(sym.json.coverage.recovered, 'recovery reported');
});

test('index verify hashes raw bytes for non-UTF-8 sources', () => {
  const root = makeRoot('index-bytes', {});
  fs.writeFileSync(path.join(root, 'a.py'), Buffer.from('def alpha():\n    pass\n# \xff\n', 'latin1'));
  const build = runJson(['index', 'build', '--path', root]);
  assert(build.json.ok, 'index builds non-UTF-8 source');
  const verify = runJson(['index', 'verify', '--path', root]);
  assert(verify.json.verification.fresh, 'raw-byte SHA-256 matches immediately after build');
});

test('index verify reports policy mismatch', () => {
  const root = makeRoot('index-policy', { 'a.py': 'def alpha():\n    pass\n' });
  runJson(['index', 'build', '--path', root]);
  const verify = runJson(['index', 'verify', '--path', root, '--hidden']);
  assert(!verify.json.verification.fresh, 'policy mismatch is not fresh');
  eq(verify.json.verification.reason, 'policy-mismatch', 'policy reason reported');
});

test('index verify catches same-size mtime-restored changes via SHA-256', () => {
  const root = makeRoot('index-hash', { 'a.py': 'def alpha():\n    pass\n' });
  runJson(['index', 'build', '--path', root]);
  const file = path.join(root, 'a.py');
  const st = fs.statSync(file);
  writeTree(root, { 'a.py': 'def omega():\n    pass\n' });
  fs.utimesSync(file, st.atime, st.mtime);
  const verify = runJson(['index', 'verify', '--path', root]);
  assert(!verify.json.verification.fresh, 'hash verification detects restored mtime');
  assert(verify.json.verification.changedFiles.includes('a.py'), 'changed file listed');
});

test('sym falls back when the index cache cannot be written', () => {
  const root = makeRoot('index-readonly', { 'a.py': 'def alpha():\n    pass\n' });
  writeTree(root, { '.smartgrep/index': 'not a directory' });
  const sym = runJson(['sym', 'alpha', '--path', root]);
  assert(sym.json && sym.json.ok, 'sym still succeeds via live fallback');
  assert((sym.json.index && sym.json.index.used === false) || (sym.json.coverage && sym.json.coverage.persisted === false), 'fallback or unsaved in-memory index reported');
  const build = runJson(['index', 'build', '--path', root]);
  assert(build.json && build.json.ok === false, 'explicit index build reports persistence failure');
});

test('index unit build refuses incomplete coverage', () => {
  const root = makeRoot('index-coverage', { 'a.py': 'def alpha():\n    pass\n' });
  const files = [path.join(root, 'a.py'), path.join(root, 'missing.py')];
  const built = buildIndex({ root, files, maxFileSize: 512 * 1024, maxFiles: 10, timeoutMs: 5000 });
  assert(!built.ok, 'missing file makes build incomplete');
});

// ---------------------------------------------------------------------------
// Output safety / truth
// ---------------------------------------------------------------------------

test('human output strips terminal control sequences', () => {
  const root = makeRoot('controls', { 'a.txt': 'needle \u001b[31mRED\u001b[0m\n' });
  const result = run(['search', 'needle', '--path', root]);
  assert(!result.stdout.includes('\u001b'), 'ANSI stripped');
  assert(result.stdout.includes('RED'), 'text preserved');
});

test('search/plan/status do not write workspace config or index', () => {
  const root = makeRoot('readonly', { 'a.py': 'def alpha():\n    pass\n' });
  runJson(['index', 'build', '--path', root]);
  const snapshot = () => {
    const out = {};
    for (const rel of ['.smartgrep/config.json', '.smartgrep/index/symbols.json.gz']) {
      const file = path.join(root, rel);
      out[rel] = fs.existsSync(file) ? fs.statSync(file).mtimeMs : null;
    }
    return out;
  };
  const before = snapshot();
  runJson(['search', 'alpha', '--path', root]);
  runJson(['plan', 'alpha', '--path', root]);
  runJson(['index', 'status', '--path', root]);
  eq(snapshot(), before, 'read-only verbs write nothing');
});

test('doctor reports config, index and planner', () => {
  const result = run(['doctor', '--path', fixture]);
  eq(result.status, 0, 'exit 0');
  for (const text of ['ripgrep:', 'workspace kind:', 'config:', 'symbol index:', 'planner:']) assert(result.stdout.includes(text), `doctor mentions ${text}`);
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
