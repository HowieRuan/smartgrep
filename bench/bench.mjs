#!/usr/bin/env node
/**
 * bench.mjs — measure smartgrep against the "naive agent wrapper" baseline.
 *
 * Baseline models what a typical agent grep tool does:
 *   rg --no-config --json --regexp=<pattern> [--glob=…] -- <path>
 * with a 30 s hard timeout, a 20 MB stdout cap, and no ranking / exclusion /
 * budget logic — the shape of several agent CLIs' grep tools.
 *
 * smartgrep is run exactly as an agent would run it:
 *   node scripts/smartgrep.mjs search <pattern> --path <path> --json
 * with its default 10 s wall-clock budget.
 *
 * Metrics per scenario: wall ms · status · result files · matches · output
 * bytes · estimated tokens · partial flag.
 *
 * Workspaces are configured through the environment so the benchmark stays
 * reproducible on any machine:
 *
 *   SMARTGREP_BENCH_ROOT      multi-project workspace to search (default: cwd)
 *   SMARTGREP_BENCH_DOCS      a large documentation/notes tree (optional)
 *   SMARTGREP_BENCH_PACKAGE   a large installed package tree (optional)
 *
 * Example:
 *   SMARTGREP_BENCH_ROOT=$HOME/projects SMARTGREP_BENCH_DOCS=$HOME/notes \
 *     node bench/bench.mjs
 *
 * Usage: node bench/bench.mjs [--json] [--only name1,name2]
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const CLI = path.join(ROOT, 'scripts', 'smartgrep.mjs');

const BASELINE_TIMEOUT_MS = 30000;
const BASELINE_MAX_BYTES = 20 * 1024 * 1024;
const BASELINE_MAX_MATCHES = 250;

const WS = process.env.SMARTGREP_BENCH_ROOT || process.cwd();
const DOCS = process.env.SMARTGREP_BENCH_DOCS || null;
const PKG = process.env.SMARTGREP_BENCH_PACKAGE || null;

function resolveRg() {
  if (process.env.SMARTGREP_RG && fs.existsSync(process.env.SMARTGREP_RG)) return process.env.SMARTGREP_RG;
  const cacheFile = path.join(os.tmpdir(), 'smartgrep', 'rg-cache.json');
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (cached.bin && fs.existsSync(cached.bin)) return cached.bin;
  } catch { /* ignore */ }
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules', '@vscode', 'ripgrep-win32-x64', 'bin', 'rg.exe'),
    'C:\\Program Files\\Git\\usr\\bin\\rg.exe',
    '/usr/bin/rg',
    '/usr/local/bin/rg',
    '/opt/homebrew/bin/rg',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('ripgrep not found for baseline; install rg first or set SMARTGREP_RG');
}

const RG = resolveRg();

function spawnCapture(bin, args, { timeoutMs, maxBytes, cwd, maxMatches = BASELINE_MAX_MATCHES }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(bin, args, { cwd, windowsHide: true });
    let retained = '';
    let pending = '';
    let rawBytes = 0;
    let matchCount = 0;
    let headCapped = false;
    let byteCapped = false;
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      rawBytes += Buffer.byteLength(chunk, 'utf8');
      pending += chunk;
      let idx;
      while ((idx = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, idx);
        pending = pending.slice(idx + 1);
        retained += line + '\n';
        if (line.startsWith('{"type":"match"')) matchCount += 1;
        if (matchCount >= maxMatches) {
          headCapped = true;
          try { child.kill(); } catch { /* ignore */ }
          return;
        }
      }
      if (rawBytes > maxBytes) {
        byteCapped = true;
        try { child.kill(); } catch { /* ignore */ }
      }
    });
    child.stderr.on('data', () => {});
    child.on('error', () => { clearTimeout(timer); resolve({ ms: Date.now() - started, status: 'spawn-error', stdout: retained, rawBytes, bytes: retained.length, capped: true }); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (!headCapped && !byteCapped && pending) retained += pending;
      resolve({
        ms: Date.now() - started,
        status: signal ? 'killed' : code === 0 ? 'ok' : code === 1 ? 'no-match' : 'error',
        stdout: retained,
        rawBytes,
        bytes: Buffer.byteLength(retained, 'utf8'),
        capped: headCapped || byteCapped,
        headCapped,
      });
    });
  });
}

async function runBaseline(scenario) {
  const args = ['--no-config', '--json', `--regexp=${scenario.pattern}`];
  if (scenario.include) args.push(`--glob=${scenario.include}`);
  args.push('--', scenario.path);
  const capture = await spawnCapture(RG, args, {
    timeoutMs: BASELINE_TIMEOUT_MS,
    maxBytes: BASELINE_MAX_BYTES,
    cwd: scenario.path,
  });
  const files = new Set();
  let matches = 0;
  for (const line of capture.stdout.split('\n')) {
    if (!line.startsWith('{"type":"match"')) continue;
    matches += 1;
    if (files.size < 500) {
      try { files.add(JSON.parse(line).data.path.text); } catch { /* ignore */ }
    }
    if (matches >= BASELINE_MAX_MATCHES) break;
  }
  return {
    tool: 'baseline',
    ms: capture.ms,
    status: capture.headCapped ? 'head-capped' : capture.capped ? 'output-capped' : capture.status,
    files: files.size,
    matches,
    bytes: capture.bytes,
    rawBytes: capture.rawBytes,
    tokensEst: Math.ceil(capture.bytes / 4.2),
    partial: capture.status === 'killed' || capture.capped,
  };
}

async function runSmartgrep(scenario) {
  const args = [CLI, 'search', scenario.pattern, '--path', scenario.path, '--json'];
  if (scenario.include) args.push('--include', scenario.include);
  const started = Date.now();
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: scenario.path, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
    child.on('error', (error) => resolve({ code: -1, stdout: '', stderr: String(error), ms: Date.now() - started }));
  });
  let parsed = null;
  try { parsed = JSON.parse(result.stdout); } catch { /* ignore */ }
  if (!parsed || !parsed.ok) {
    return {
      tool: 'smartgrep', ms: result.ms, status: `error(${result.code})`, files: 0, matches: 0,
      bytes: result.stdout.length, tokensEst: 0, partial: false,
      error: (parsed && parsed.error && parsed.error.message) || result.stderr.trim().slice(0, 200),
    };
  }
  return {
    tool: 'smartgrep',
    ms: result.ms,
    status: parsed.partial ? 'partial' : 'ok',
    files: parsed.counts.files,
    matches: parsed.counts.matches,
    bytes: result.stdout.length,
    tokensEst: parsed.tokensEst,
    partial: parsed.partial,
  };
}

// ---------------------------------------------------------------------------
// Scenarios: rare/dense patterns over a big workspace, plus a small project
// ---------------------------------------------------------------------------

function buildScenarios() {
  const scenarios = [
    {
      name: 'meta-workspace·rare-literal',
      note: 'whole multi-project workspace, rare literal',
      path: WS,
      pattern: 'deprecated',
    },
    {
      name: 'meta-workspace·case-insensitive',
      note: 'same workspace, case-insensitive regex',
      path: WS,
      pattern: '(?i)deprecated',
    },
    {
      name: 'meta-workspace·dense-word',
      note: 'very common token (match-dense output)',
      path: WS,
      pattern: 'function',
    },
    {
      name: 'docs-tree·regex',
      note: 'large notes/docs tree, alternation regex',
      path: DOCS || WS,
      pattern: 'TODO|FIXME|HACK',
    },
    {
      name: 'project·literal',
      note: 'small project directory (fixed process cost dominates)',
      path: ROOT,
      pattern: 'rankCandidates',
    },
  ];
  if (PKG && fs.existsSync(PKG)) {
    scenarios.splice(4, 0, {
      name: 'package-tree·literal',
      note: 'large installed package tree (dependency noise)',
      path: PKG,
      pattern: 'dependencies',
    });
  }
  return scenarios;
}

const SCENARIOS = buildScenarios();

function pad(text, width) {
  const str = String(text);
  return str.length >= width ? str : str + ' '.repeat(width - str.length);
}

async function main() {
  const argv = process.argv.slice(2);
  const only = argv.includes('--only') ? (argv[argv.indexOf('--only') + 1] || '').split(',').filter(Boolean) : null;
  const jsonMode = argv.includes('--json');
  const results = [];

  for (const scenario of SCENARIOS) {
    if (only && !only.some((prefix) => scenario.name.startsWith(prefix))) continue;
    process.stderr.write(`\n▶ ${scenario.name} — ${scenario.note}\n  root: ${scenario.path}\n`);
    process.stderr.write('  baseline…\n');
    const baseline = await runBaseline(scenario);
    process.stderr.write(`  baseline: ${baseline.ms}ms ${baseline.status} files=${baseline.files} matches=${baseline.matches} bytes=${baseline.bytes}\n`);
    process.stderr.write('  smartgrep…\n');
    const smart = await runSmartgrep(scenario);
    process.stderr.write(`  smartgrep: ${smart.ms}ms ${smart.status} files=${smart.files} matches=${smart.matches} tokens≈${smart.tokensEst}\n`);
    results.push({ scenario: scenario.name, note: scenario.note, root: scenario.path, baseline, smartgrep: smart });
  }

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify({
      generatedAt: new Date().toISOString(),
      machine: `${os.platform()} ${os.arch()} ${os.cpus().length}cpu`,
      node: process.version,
      results,
    }, null, 2)}\n`);
    return;
  }

  const header = ['scenario', 'baseline', 'smartgrep', 'speedup', 'baseline tokens', 'smartgrep tokens'];
  const rows = [header];
  for (const result of results) {
    const b = result.baseline;
    const s = result.smartgrep;
    const speedup = s.ms > 0 ? `${(b.ms / s.ms).toFixed(1)}×` : '—';
    rows.push([
      result.scenario,
      `${b.ms}ms ${b.status}`,
      `${s.ms}ms ${s.status}`,
      speedup,
      String(b.tokensEst),
      String(s.tokensEst),
    ]);
  }
  const widths = header.map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  const printRow = (row) => `| ${row.map((cell, i) => pad(cell, widths[i])).join(' | ')} |`;
  process.stdout.write(`${printRow(rows[0])}\n${printRow(widths.map((w) => '-'.repeat(w)))}\n`);
  for (const row of rows.slice(1)) process.stdout.write(`${printRow(row)}\n`);

  process.stdout.write('\nBaseline: `rg --json`, 30 s timeout, 20 MB cap, first 250 match records — the shape of several agent CLIs\' grep tools.\n');
  process.stdout.write('smartgrep: default invocation (10 s budget, ranked, budgeted output).\n');
}

main().catch((error) => {
  process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
  process.exitCode = 1;
});
