#!/usr/bin/env node
/**
 * compare.mjs — immutable v1.0 vs v1.1 benchmark.
 *
 * Unlike bench/bench.mjs (naive rg wrapper vs current), this compares two
 * smartgrep CLIs on identical inputs and reports process-cold / OS-warm
 * medians and p95. Each measured invocation is a new process.
 *
 * Required:
 *   SMARTGREP_OLD_CLI=/path/to/v1.0/scripts/smartgrep.mjs
 * Optional:
 *   SMARTGREP_NEW_CLI=/path/to/v1.1/scripts/smartgrep.mjs
 *   SMARTGREP_BENCH_SCOPE=<small project to search>   (default: this repo)
 *   SMARTGREP_BENCH_LARGE_ROOT=<large workspace>      (enables large scenario)
 *   SMARTGREP_BENCH_LABEL=<anonymous label>           (default: "workspace")
 *   SMARTGREP_BENCH_RUNS=<n>                          (default: 5)
 *
 * Example:
 *   SMARTGREP_OLD_CLI=../smartgrep-v1.0/scripts/smartgrep.mjs \
 *   SMARTGREP_BENCH_SCOPE=. SMARTGREP_BENCH_RUNS=5 node bench/compare.mjs
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const OLD_CLI = process.env.SMARTGREP_OLD_CLI || path.join(ROOT, '..', '_tmp', 'smartgrep-v1.0', 'scripts', 'smartgrep.mjs');
const NEW_CLI = process.env.SMARTGREP_NEW_CLI || path.join(ROOT, 'scripts', 'smartgrep.mjs');
const RUNS = Math.max(1, Number(process.env.SMARTGREP_BENCH_RUNS || 5));
const SCOPE = process.env.SMARTGREP_BENCH_SCOPE || ROOT;
const LARGE_ROOT = process.env.SMARTGREP_BENCH_LARGE_ROOT || null;
const LABEL = process.env.SMARTGREP_BENCH_LABEL || 'workspace';

if (!fs.existsSync(OLD_CLI)) {
  process.stderr.write(`v1.0 CLI not found: ${OLD_CLI}\nSet SMARTGREP_OLD_CLI to a v1.0.0 checkout/worktree.\n`);
  process.exit(2);
}

function runCli(cli, args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [cli, ...args], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeoutMs);
    child.on('error', (error) => { clearTimeout(timer); resolve({ ms: Date.now() - started, code: -1, stdout, stderr: String(error) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ms: Date.now() - started, code, stdout, stderr }); });
  });
}

function parseJson(result) {
  try { return JSON.parse(result.stdout); } catch { return null; }
}

function stats(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] || 0;
  return { median: at(0.5), p95: at(0.95), min: sorted[0] || 0, max: sorted[sorted.length - 1] || 0 };
}

async function measureSearch(root, pattern, targetSuffix) {
  const rows = { v1_0: [], v1_1: [] };
  for (let i = 0; i < RUNS + 2; i += 1) {
    for (const [label, cli] of [['v1_0', OLD_CLI], ['v1_1', NEW_CLI]]) {
      const result = await runCli(cli, ['search', pattern, '--path', root, '--json']);
      const json = parseJson(result);
      if (i >= 2) {
        rows[label].push({
          ms: result.ms,
          bytes: Buffer.byteLength(result.stdout, 'utf8'),
          tokens: json ? json.tokensEst : 0,
          files: json ? json.counts.files : 0,
          partial: json ? !!json.partial : true,
          complete: json ? !!json.complete : null,
          targetHit: targetSuffix && json ? (json.files || []).some((f) => f.path.replace(/\\/g, '/').endsWith(targetSuffix)) : null,
        });
      }
    }
  }
  return rows;
}

function makeSymbolFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smartgrep-bench-symbols-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"symbol-bench","version":"1.0.0"}\n');
  for (let i = 0; i < 1000; i += 1) {
    const n = String(i).padStart(4, '0');
    fs.writeFileSync(path.join(root, 'src', `mod_${n}.js`),
      `export function symbol_${n}(a) { return a; }\nexport class Class_${n} {}\nexport const value_${n} = 1;\n`);
  }
  return root;
}

async function measureSymbols() {
  const root = makeSymbolFixture();
  const rows = { v1_0: [], v1_1_cold: [], v1_1_warm: [] };
  let coldJson = null;
  let warmJson = null;
  let oldJson = null;
  try {
    for (let i = 0; i < RUNS + 2; i += 1) {
      const oldResult = await runCli(OLD_CLI, ['sym', 'symbol_0500', '--path', root, '--json']);
      const oldParsed = parseJson(oldResult);
      if (i >= 2) rows.v1_0.push({ ms: oldResult.ms, bytes: Buffer.byteLength(oldResult.stdout, 'utf8'), tokens: oldParsed ? oldParsed.tokensEst : 0 });
      if (i === 0) oldJson = oldParsed;

      if (i === 0) {
        const coldResult = await runCli(NEW_CLI, ['sym', 'symbol_0500', '--path', root, '--json']);
        coldJson = parseJson(coldResult);
        rows.v1_1_cold.push({ ms: coldResult.ms, bytes: Buffer.byteLength(coldResult.stdout, 'utf8'), tokens: coldJson ? coldJson.tokensEst : 0, built: !!(coldJson && coldJson.coverage && coldJson.coverage.built) });
      }
      const warmResult = await runCli(NEW_CLI, ['sym', 'symbol_0500', '--path', root, '--json']);
      const warmParsed = parseJson(warmResult);
      if (i >= 2) rows.v1_1_warm.push({ ms: warmResult.ms, bytes: Buffer.byteLength(warmResult.stdout, 'utf8'), tokens: warmParsed ? warmParsed.tokensEst : 0 });
      if (i === 0) warmJson = warmParsed;
    }
    const indexFile = path.join(root, '.smartgrep', 'index', 'symbols.json.gz');
    const indexBytes = fs.existsSync(indexFile) ? fs.statSync(indexFile).size : 0;
    return { root, rows, coldJson, warmJson, oldJson, indexBytes };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function measurePlanner() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smartgrep-bench-plan-'));
  try {
    fs.mkdirSync(path.join(root, 'alpha', 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'beta'), { recursive: true });
    fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'alpha', 'package.json'), '{}\n');
    fs.writeFileSync(path.join(root, 'beta', 'pyproject.toml'), '[project]\nname="beta"\n');
    for (let i = 0; i < 50; i += 1) fs.writeFileSync(path.join(root, 'alpha', 'src', `a${i}.js`), `export function alpha_${i}() {}\n`);
    for (let i = 0; i < 30; i += 1) fs.writeFileSync(path.join(root, 'beta', `b${i}.py`), `def beta_${i}():\n    pass\n`);
    for (let i = 0; i < 20; i += 1) fs.writeFileSync(path.join(root, 'notes', `n${i}.md`), '# note\n');
    const runs = [];
    let last = null;
    for (let i = 0; i < RUNS + 2; i += 1) {
      const result = await runCli(NEW_CLI, ['plan', 'alpha', '--path', root, '--json']);
      const json = parseJson(result);
      if (i >= 2) runs.push(result.ms);
      last = json;
    }
    return { root, runs, last };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function mdStats(values) {
  const s = stats(values);
  return `${Math.round(s.median)}ms / p95 ${Math.round(s.p95)}ms`;
}

async function main() {
  const argv = process.argv.slice(2);
  const jsonMode = argv.includes('--json');
  const report = { generatedAt: new Date().toISOString(), label: LABEL, runs: RUNS, node: process.version, scenarios: {} };

  process.stderr.write('▶ small project search (process-cold, OS-warm)\n');
  const small = await measureSearch(SCOPE, 'rankCandidates', 'scripts/smartgrep.mjs');
  report.scenarios.smallSearch = small;

  let symbols = null;
  if (!argv.includes('--no-symbols')) {
    process.stderr.write('▶ 1000-file symbol fixture (cold build + warm lookups)\n');
    symbols = await measureSymbols();
    report.scenarios.symbols = {
      rows: symbols.rows,
      indexBytes: symbols.indexBytes,
      cold: symbols.coldJson ? { symbols: symbols.coldJson.counts.symbols, built: symbols.coldJson.coverage.built, complete: symbols.coldJson.complete } : null,
      warm: symbols.warmJson ? { symbols: symbols.warmJson.counts.symbols, built: symbols.warmJson.coverage.built, complete: symbols.warmJson.complete } : null,
      oldFound: symbols.oldJson ? (symbols.oldJson.files || []).some((f) => (f.lines || []).some((l) => l.text.includes('symbol_0500'))) : false,
    };
  }

  let planner = null;
  if (!argv.includes('--no-planner')) {
    process.stderr.write('▶ planner fixture (metadata only)\n');
    planner = await measurePlanner();
    report.scenarios.planner = {
      runs: planner.runs,
      recommendedRel: planner.last ? planner.last.recommendedRel : null,
      contentReads: planner.last ? planner.last.coverage.contentReads : null,
      complete: planner.last ? planner.last.coverage.complete : null,
    };
  }

  let large = null;
  if (LARGE_ROOT) {
    process.stderr.write(`▶ large workspace search (${LABEL})\n`);
    large = await measureSearch(LARGE_ROOT, 'function', null);
    report.scenarios.largeSearch = large;
  }

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const lines = [];
  lines.push(`# smartgrep v1.0 vs v1.1 — ${LABEL}`);
  lines.push('');
  lines.push(`Process-cold / OS-warm; ${RUNS} measured runs after 2 warmups; each run is a new Node process.`);
  lines.push('');
  lines.push('## Small project search');
  lines.push('');
  lines.push('| version | median / p95 | output bytes (median) | tokens (median) | complete | target found |');
  lines.push('|---|---|---|---|---|---|');
  for (const [label, key] of [['v1.0', 'v1_0'], ['v1.1', 'v1_1']]) {
    const rows = small[key];
    const ms = rows.map((r) => r.ms);
    const bytes = rows.map((r) => r.bytes);
    const tokens = rows.map((r) => r.tokens);
    lines.push(`| ${label} | ${mdStats(ms)} | ${Math.round(stats(bytes).median)} | ${Math.round(stats(tokens).median)} | ${rows.every((r) => r.complete) ? 'yes' : rows.some((r) => r.complete === false) ? 'no' : 'n/a'} | ${rows.every((r) => r.targetHit) ? 'yes' : 'no'} |`);
  }
  if (symbols) {
    lines.push('');
    lines.push('## Symbol lookup (1000 generated JS files)');
    lines.push('');
    lines.push('| version/state | median / p95 | notes |');
    lines.push('|---|---|---|');
    lines.push(`| v1.0 occurrence search | ${mdStats(symbols.rows.v1_0.map((r) => r.ms))} | baseline |`);
    lines.push(`| v1.1 cold index build | ${mdStats(symbols.rows.v1_1_cold.map((r) => r.ms))} | built=${symbols.coldJson && symbols.coldJson.coverage.built} |`);
    lines.push(`| v1.1 warm index | ${mdStats(symbols.rows.v1_1_warm.map((r) => r.ms))} | built=${symbols.warmJson && symbols.warmJson.coverage.built} |`);
    lines.push('');
    lines.push(`Index size: ${symbols.indexBytes} bytes. Ground truth: v1.0 found definition=${report.scenarios.symbols.oldFound}; v1.1 cold symbols=${symbols.coldJson && symbols.coldJson.counts.symbols}; warm symbols=${symbols.warmJson && symbols.warmJson.counts.symbols}.`);
  }
  if (planner) {
    lines.push('');
    lines.push('## Planner (100 generated files, 3 candidate scopes)');
    lines.push('');
    lines.push(`- median / p95: ${mdStats(planner.runs)}`);
    lines.push(`- recommended: ${planner.last && planner.last.recommendedRel}`);
    lines.push(`- content reads: ${planner.last && planner.last.coverage.contentReads}`);
  }
  if (large) {
    lines.push('');
    lines.push('## Large workspace search');
    lines.push('');
    lines.push('| version | median / p95 | tokens (median) | partial |');
    lines.push('|---|---|---|---|');
    for (const [label, key] of [['v1.0', 'v1_0'], ['v1.1', 'v1_1']]) {
      const rows = large[key];
      lines.push(`| ${label} | ${mdStats(rows.map((r) => r.ms))} | ${Math.round(stats(rows.map((r) => r.tokens)).median)} | ${rows.filter((r) => r.partial).length}/${rows.length} |`);
    }
  }
  lines.push('');
  lines.push('Interpretation: warm symbol speedup is the index value; cold build is reported separately. Small-project overhead is a regression gate, not something to hide.');
  process.stdout.write(`${lines.join('\n')}\n`);
}

main().catch((error) => { process.stderr.write(`${error && error.stack ? error.stack : error}\n`); process.exitCode = 1; });
