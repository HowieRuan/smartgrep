#!/usr/bin/env node
/**
 * smartgrep — an agent-first code search CLI over ripgrep.
 *
 * Why this exists. A plain `rg --json <pattern> <workspace>` breaks in exactly
 * the situations coding agents hit most:
 *
 *   - multi-GB workspaces where scanning everything costs 20-60s;
 *   - dependency/build/data directories that produce no useful hits;
 *   - one unreadable file (lock, broken junction) making ripgrep exit 2, which
 *     a naive wrapper turns into "grep failed" and throws away every match;
 *   - match-dense patterns whose output is orders of magnitude larger than the
 *     model's context window, and which also make ripgrep itself slow;
 *   - `--json` overhead paid on every record even when only file names matter.
 *
 * smartgrep fixes those at the layer where they are cheap to fix:
 *
 *   1. SEARCH SPACE first. Default deny-list globs (VCS/build/vendor/dependency
 *      dirs, lockfiles, source maps, minified bundles, binary/media/data
 *      extensions) plus a `--max-filesize` stat filter. On a 30GB/190k-file
 *      workspace this alone cuts the content corpus to <1GB and avoids the
 *      per-file open cost of ~25GB of PDFs, databases and caches.
 *   2. ONE ripgrep pass, streamed. Records are parsed line-by-line as they
 *      arrive; the child process is stopped the moment enough candidates have
 *      been collected, the byte budget is spent, or the wall-clock deadline
 *      passes. Partial output is kept and reported honestly (`partial: true`)
 *      instead of a timeout that returns nothing.
 *   3. RANKING tuned for agents: path/basename relevance, code-vs-doc,
 *      definition-hit boost, penalties for tests/generated/vendored/deep
 *      paths, recency — so the 30 files that fit the budget are the *useful*
 *      ones rather than the first 30 in directory order.
 *   4. BUDGETED OUTPUT: grouped by file, one header per file, truncated lines,
 *      token budget, and hints that teach the next command.
 *
 * Zero dependencies. Node >= 18 and any ripgrep binary (auto-detected, or set
 * SMARTGREP_RG=/path/to/rg).
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import {
  discoverWorkspaceConfig, applyWorkspaceConfig, initWorkspace,
  configPath, CONFIG_VERSION,
} from './lib/config.mjs';
import { planScope } from './lib/planner.mjs';

const VERSION = '1.1.0';
const IS_WIN = process.platform === 'win32';

let symbolIndexModulePromise = null;
async function getSymbolIndexModule() {
  if (!symbolIndexModulePromise) symbolIndexModulePromise = import('./lib/symbol-index.mjs');
  return symbolIndexModulePromise;
}

// Policy hashes need determinism, not cryptography; keeping this tiny hash in
// the entry module avoids loading crypto/zlib on ordinary search invocations.
function stableHash(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// ---------------------------------------------------------------------------
// Language / noise tables
// ---------------------------------------------------------------------------

const CODE_EXT = new Set((
  'js mjs cjs jsx ts tsx mts cts vue svelte astro py pyi pyw rb php go rs java kt kts scala ' +
  'c h cc cpp cxx hpp hh hxx cs fs fsx vb m mm swift dart lua pl pm r jl clj cljs cljc ex exs ' +
  'erl hrl hs elm ml mli zig nim v sh bash zsh fish ps1 psm1 bat cmd sql graphql gql proto ' +
  'tf hcl sol asm s S groovy gradle make cmake dockerfile'
).split(/\s+/));

const DOC_EXT = new Set(('md mdx markdown txt rst adoc asciidoc org tex latex bib rtf').split(/\s+/));

const CONFIG_EXT = new Set((
  'json jsonc json5 jsonl yaml yml toml ini cfg conf config env properties xml csv tsv ' +
  'lock gitignore gitattributes editorconfig npmrc nvmrc'
).split(/\s+/));

/** Binary / media / archive / data extensions: never worth model tokens. */
const BINARY_EXT = (
  'pdf png jpg jpeg gif webp bmp ico tif tiff heic heif avif psd ai eps svg ' +
  'woff woff2 ttf otf eot ' +
  'mp3 mp4 m4a wav flac ogg oga webm mov avi mkv m4v wmv ' +
  'zip tar gz tgz bz2 xz 7z rar jar war ear iso dmg pkg deb rpm msi appimage ' +
  'exe dll so dylib bin dat class pyc pyo o a lib obj pdb node wasm ' +
  'db sqlite sqlite3 duckdb mdb accdb ' +
  'parquet feather arrow npy npz pkl pickle joblib h5 hdf5 mat pt pth ckpt safetensors onnx ' +
  'nii nii_gz dicom dcm stl fbx blend glb gltf ' +
  'cif mol sdf mol2 fasta fa fna fq fastq bam sam cram vcf bcf bed bigwig bw'
).split(/\s+/);

/** Directory names that are dependency/build/VCS/cache noise for any codebase. */
const NOISE_DIRS = (
  'node_modules .git .hg .svn .bzr ' +
  '.venv venv env virtualenv .tox .nox __pycache__ site-packages .eggs ' +
  '.mypy_cache .pytest_cache .ruff_cache .pyre .hypothesis .ipynb_checkpoints ' +
  'dist build out target .next .nuxt .turbo .cache .parcel-cache coverage .nyc_output ' +
  '.gradle .mvn bin obj cmake-build-debug cmake-build-release DerivedData Pods ' +
  '.pnpm-store .yarn .bun bower_components jspm_packages ' +
  '.terraform .serverless .aws-sam .svelte-kit .angular .dart_tool .pub-cache ' +
  '.vs .idea .vscode .fleet .history .npm .cargo .rustup .conda ' +
  'vendor third_party third-party extern deps ' +
  '.ssh .gnupg ' +
  'storybook-static playwright-report test-results blob-report ' +
  '.sass-cache .tmp .temp tmp temp logs log ' +
  '.browser-profiles .playwright .puppeteer .wwebjs_auth .wwebjs_cache ' +
  '.Trash .trash .Spotlight-V100 .fseventsd ' +
  '$RECYCLE.BIN'
).split(/\s+/).filter(Boolean);

const LOCKFILES = (
  'package-lock.json npm-shrinkwrap.json yarn.lock pnpm-lock.yaml bun.lockb ' +
  'Cargo.lock poetry.lock uv.lock Pipfile.lock composer.lock Gemfile.lock ' +
  'go.sum mix.lock packages.lock.json flock.lock'
).split(/\s+/);

/** Marker files that identify a directory as a project root. */
const PROJECT_MARKERS = (
  '.git package.json pyproject.toml setup.py requirements.txt Cargo.toml go.mod ' +
  'pom.xml build.gradle build.gradle.kts CMakeLists.txt Makefile composer.json ' +
  'Gemfile mix.exs pubspec.yaml deno.json dune-project'
).split(/\s+/);

const DEF_KEYWORDS = (
  'def class function func fn interface type struct enum impl const let var ' +
  'module namespace macro sub proc prototype record union trait object protocol ' +
  'template typename typedef val defn defmacro defprotocol deftype'
).split(/\s+/);

const TEST_PATH_RE = /(^|[\\/])(tests?|__tests__|specs?|testing|fixtures?|mocks?|stubs?|examples?|samples?|e2e|__mocks__)([\\/]|$)/i;
const GENERATED_PATH_RE = /(^|[\\/_.-])(generated|autogen|\.min\.|\.bundle\.|vendored|third[_-]?party|dist|build|out)([\\/_.-]|$)/i;

const REGEX_META_RE = /[\\^$.|?*+()[\]{}]/;

const DEFAULT_LIMITS = {
  candidateFiles: 300,
  records: 4000,
  bytes: 12 * 1024 * 1024,
};
const THOROUGH_LIMITS = {
  candidateFiles: 2000,
  records: 20000,
  bytes: 48 * 1024 * 1024,
};

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function nowMs() { return Number(process.hrtime.bigint() / 1000000n); }
function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
function isDebug() { return !!process.env.SMARTGREP_DEBUG; }
function debug(...args) { if (isDebug()) process.stderr.write(`[smartgrep] ${args.join(' ')}\n`); }
function uniq(arr) { return Array.from(new Set(arr)); }

function parseSize(text) {
  if (text == null) return undefined;
  const match = String(text).trim().match(/^(\d+(?:\.\d+)?)\s*([kmgt]?)b?$/i);
  if (!match) return undefined;
  const mult = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }[match[2].toLowerCase()];
  return Math.round(Number(match[1]) * mult);
}

function parseNumber(text, fallback) {
  if (text == null) return fallback;
  const n = Number(text);
  return Number.isFinite(n) ? n : fallback;
}

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
}

/** Truncate to at most n UTF-16 units without splitting a surrogate pair. */
function truncate(text, n) {
  if (typeof text !== 'string') return '';
  if (text.length <= n) return text;
  let cut = text.slice(0, n);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut} …[+${text.length - n}]`;
}

function byteLen(text) { return Buffer.byteLength(text, 'utf8'); }

/** Strip terminal-control sequences from human-facing output (JSON keeps data). */
function sanitizeDisplay(text) {
  return String(text)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

/** Rough token estimate: CJK costs more per byte than Latin code. */
function estimateTokens(text) {
  const bytes = byteLen(text);
  const cjk = (text.match(/[\u3000-\u9fff\uf900-\ufaff]/g) || []).length;
  return Math.ceil((bytes - cjk * 2) / 4.2 + cjk / 1.2);
}

function relTo(root, absPath) {
  const rel = path.relative(root, absPath);
  if (!rel) return '.';
  if (rel.startsWith('..' + path.sep) || rel === '..') return absPath;
  return rel;
}

function normalizeSlashes(p) { return IS_WIN ? p.replace(/\\/g, '/') : p; }

function shellQuote(value) {
  const text = String(value);
  return IS_WIN ? `'${text.replace(/'/g, "''")}'` : `'${text.replace(/'/g, "'\\''")}'`;
}

function globBaseName(pattern) {
  const norm = normalizeSlashes(pattern);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function hasProjectMarker(dir) {
  for (const marker of PROJECT_MARKERS) {
    try { if (fs.existsSync(path.join(dir, marker))) return marker; } catch { /* ignore */ }
  }
  return null;
}

function extOf(file) {
  const base = path.basename(file).toLowerCase();
  if (base.startsWith('.') && base.indexOf('.', 1) === -1) return base.slice(1);
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx + 1) : '';
}

/** Fail loudly on a typo'd path instead of returning "0 matches". */
function assertPathExists(target) {
  try {
    const st = fs.statSync(target);
    if (st.isDirectory() || st.isFile()) return st;
  } catch { /* fall through */ }
  throw new CliError(`path does not exist: ${target}`, 'EBADPATH', 2);
}

/**
 * Normalise `--path` into a search root + target. A file target must run with
 * its parent as cwd (spawn needs a directory) and the file name as the operand.
 */
function prepareTarget(opts) {
  const stat = assertPathExists(opts.path);
  opts.pathIsFile = stat.isFile();
  opts.root = opts.pathIsFile ? path.dirname(opts.path) : opts.path;
  opts.searchTarget = opts.pathIsFile ? path.basename(opts.path) : '.';
  return stat;
}

function humanBytes(n) {
  if (n == null) return '?';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)}GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)}MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${n}B`;
}

class CliError extends Error {
  constructor(message, code, exitCode = 2) {
    super(message);
    this.name = 'CliError';
    this.code = code || 'ERROR';
    this.exitCode = exitCode;
  }
}

// ---------------------------------------------------------------------------
// ripgrep discovery (cached; a probe costs ~250ms on slow-AV machines)
// ---------------------------------------------------------------------------

let rgCache;
let interrupted = false;

function tryRgCandidate(candidate) {
  if (!candidate) return null;
  try {
    if (!fs.statSync(candidate).isFile()) return null;
  } catch { return null; }
  const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (probe.error || probe.status !== 0) return null;
  return { bin: candidate, version: (probe.stdout || '').split('\n')[0].trim() };
}

function candidateVersionPath(base) {
  for (const name of ['bin/rg.exe', 'bin/rg', 'rg.exe', 'rg']) {
    const candidate = path.join(base, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function expandPlatformPackageDirs(scopeDir) {
  const out = [];
  try {
    for (const entry of fs.readdirSync(scopeDir)) {
      if (/^ripgrep/i.test(entry)) out.push(path.join(scopeDir, entry));
    }
  } catch { /* ignore */ }
  return out;
}

function rgCacheDir() {
  return IS_WIN
    ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'smartgrep', 'cache')
    : path.join(os.homedir(), '.cache', 'smartgrep');
}

function safeRegularFile(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    if (!IS_WIN && typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    return st;
  } catch { return null; }
}

function ensurePrivateDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (!IS_WIN && typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    return true;
  } catch { return false; }
}

function readRgCache(file) {
  const st = safeRegularFile(file);
  if (!st) return null;
  try {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!cached || typeof cached.bin !== 'string' || !path.isAbsolute(cached.bin)) return null;
    const binSt = fs.statSync(cached.bin);
    if (!binSt.isFile()) return null;
    if (cached.binSize != null && cached.binSize !== binSt.size) return null;
    if (cached.binMtimeMs != null && cached.binMtimeMs !== binSt.mtimeMs) return null;
    return cached;
  } catch { return null; }
}

function writeRgCache(file, hit) {
  try {
    if (!path.isAbsolute(hit.bin)) return;
    const binSt = fs.statSync(hit.bin);
    const payload = { ...hit, binSize: binSt.size, binMtimeMs: binSt.mtimeMs };
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    try { fs.renameSync(tmp, file); } catch { fs.copyFileSync(tmp, file); fs.unlinkSync(tmp); }
  } catch { /* cache is best effort */ }
}

/** Locate a ripgrep binary without requiring the caller to install one. */
function resolveRg() {
  if (rgCache) return rgCache;

  const cacheDir = rgCacheDir();
  const cacheFile = path.join(cacheDir, 'rg-cache.json');
  const cached = ensurePrivateDir(cacheDir) ? readRgCache(cacheFile) : null;

  const accept = (hit, source) => {
    rgCache = hit;
    if (source !== 'cache' && ensurePrivateDir(cacheDir)) writeRgCache(cacheFile, hit);
    return hit;
  };

  if (process.env.SMARTGREP_RG) {
    const hit = tryRgCandidate(process.env.SMARTGREP_RG);
    if (hit) return accept(hit, 'env');
  }
  if (cached && cached.bin) {
    // The cache lives in a private per-user directory, is not a symlink, and
    // binds the binary's size+mtime. Changed/missing binaries are re-probed.
    return accept({ bin: cached.bin, version: cached.version || 'ripgrep' }, 'cache');
  }

  // PATH — respects a user-installed rg.
  for (const name of IS_WIN ? ['rg.exe', 'rg'] : ['rg']) {
    const probe = spawnSync(name, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (!probe.error && probe.status === 0) {
      const which = spawnSync(IS_WIN ? 'where' : 'which', [name], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      const bin = (which.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || name;
      return accept({ bin, version: (probe.stdout || '').split('\n')[0].trim() }, 'path');
    }
  }

  // Derive global node_modules from the running Node binary (no npm subprocess):
  // this is where many agent CLIs / editors ship their own ripgrep copy.
  const globalRoots = uniq([
    path.join(path.dirname(process.execPath), 'node_modules'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules'),
    path.join(path.dirname(process.execPath), 'lib', 'node_modules'),
  ]);
  const candidates = [];

  const scanVscodeScope = (base) => {
    for (const pkgDir of expandPlatformPackageDirs(path.join(base, '@vscode'))) {
      const hit = candidateVersionPath(pkgDir);
      if (hit) candidates.push(hit);
    }
  };
  const scanNestedScopes = (root) => {
    // One level down: <global>/<package>/node_modules/@vscode/... is common for
    // CLI tools that vendor their own editor-grade ripgrep.
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('@')) {
        let subs = [];
        try { subs = fs.readdirSync(path.join(root, entry.name)); } catch { continue; }
        for (const sub of subs) scanVscodeScope(path.join(root, entry.name, sub, 'node_modules'));
      } else {
        scanVscodeScope(path.join(root, entry.name, 'node_modules'));
      }
    }
  };
  const scanCodexVendor = (root) => {
    const codexBase = path.join(root, '@openai', 'codex', 'node_modules', '@openai');
    try {
      for (const pkg of fs.readdirSync(codexBase)) {
        if (!/codex-(win32|linux|darwin)/.test(pkg)) continue;
        const vendor = path.join(codexBase, pkg, 'vendor');
        const triples = fs.existsSync(vendor) ? fs.readdirSync(vendor) : [];
        for (const triple of triples) {
          const rgBin = path.join(vendor, triple, 'path', IS_WIN ? 'rg.exe' : 'rg');
          if (fs.existsSync(rgBin)) candidates.push(rgBin);
        }
      }
    } catch { /* ignore */ }
  };

  for (const root of globalRoots) {
    scanVscodeScope(root);
    scanNestedScopes(root);
    scanCodexVendor(root);
  }
  // Local project dependencies (running inside a checkout that vendors rg).
  let probeDir = process.cwd();
  for (let depth = 0; depth < 5; depth += 1) {
    scanVscodeScope(path.join(probeDir, 'node_modules'));
    const parent = path.dirname(probeDir);
    if (parent === probeDir) break;
    probeDir = parent;
  }
  if (IS_WIN) candidates.push('C:\\Program Files\\Git\\usr\\bin\\rg.exe');
  candidates.push('/usr/bin/rg', '/usr/local/bin/rg', '/opt/homebrew/bin/rg');

  for (const candidate of candidates) {
    const hit = tryRgCandidate(candidate);
    if (hit) return accept(hit, 'scan');
  }

  // Slowest fallback: shell out to npm for its global root.
  const npmInvocation = IS_WIN
    ? [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm root -g']]
    : ['npm', ['root', '-g']];
  const npmRoot = spawnSync(npmInvocation[0], npmInvocation[1], { encoding: 'utf8', timeout: 8000, windowsHide: true });
  if (npmRoot.status === 0 && npmRoot.stdout) {
    const root = npmRoot.stdout.trim();
    scanVscodeScope(root);
    scanNestedScopes(root);
    for (const candidate of candidates) {
      const hit = tryRgCandidate(candidate);
      if (hit) return accept(hit, 'scan');
    }
  }

  throw new CliError(
    'smartgrep could not find a ripgrep binary.\n'
      + '  Install ripgrep (https://github.com/BurntSushi/ripgrep#installation) or set SMARTGREP_RG=/path/to/rg.',
    'ENOENT_RG', 3,
  );
}

// ---------------------------------------------------------------------------
// rg process runner: streaming, byte cap, deadline; partial data is kept
// ---------------------------------------------------------------------------

/**
 * Run ripgrep and resolve with whatever it produced. The process is killed when
 * `shouldStop()` turns true, when the byte budget is exceeded, or at the
 * deadline — every one of those cases resolves normally so the caller can use
 * the partial result (the whole point: a timeout must not erase matches).
 *
 * @param {string[]} args ripgrep argv, excluding the binary
 * @param {object} opts {timeoutMs, maxStdoutBytes, cwd, collect, onLine, shouldStop}
 */
function runRg(args, opts = {}) {
  const {
    timeoutMs = 15000,
    maxStdoutBytes = DEFAULT_LIMITS.bytes,
    cwd = process.cwd(),
    collect = true,
    onLine = null,
    shouldStop = null,
    deadline = null,
    separator = '\n',
  } = opts;

  return new Promise((resolve) => {
    const started = nowMs();
    if (deadline && started >= deadline) {
      resolve({ code: -1, stdout: '', stderr: '', bytes: 0, linesRead: 0, ms: 0, killed: true, killReason: 'deadline', spawnError: null });
      return;
    }
    const rg = resolveRg();
    const argv = [rg.bin, '--no-config', '--no-messages', ...args];
    debug('spawn', JSON.stringify(argv));

    let child;
    try {
      const env = { ...process.env };
      delete env.RIPGREP_CONFIG_PATH;
      child = spawn(argv[0], argv.slice(1), { cwd, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error), bytes: 0, ms: nowMs() - started, killed: false, killReason: null, spawnError: error });
      return;
    }

    let stdout = '';
    let stderr = '';
    let pending = '';
    let bytes = 0;
    let linesRead = 0;
    let spawnError = null;
    let killed = false;
    let killReason = null;
    let settled = false;

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const [sig, handler] of signalHandlers) process.removeListener(sig, handler);
      // Only flush a trailing partial record when the run ended normally; after
      // a budget kill `pending` still holds unprocessed bulk data, and parsing
      // it as one record would add bogus candidates past the cap.
      if (pending && onLine && !collect && !killed) {
        try { onLine(pending); } catch { /* ignore */ }
      }
      pending = '';
      resolve({ code: code == null ? -1 : code, signal: signal || null, stdout, stderr, bytes, linesRead, ms: nowMs() - started, killed, killReason, spawnError });
    };

    const stop = (reason) => {
      if (killed) return;
      killed = true;
      killReason = reason;
      try { child.kill(); } catch { /* ignore */ }
    };

    const effectiveTimeout = deadline ? Math.max(1, deadline - nowMs()) : timeoutMs;
    const timer = setTimeout(() => stop('deadline'), Math.max(50, effectiveTimeout));

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled || killed) return;
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (bytes > maxStdoutBytes) { stop('byte-budget'); return; }
      if (collect) {
        stdout += chunk;
        return;
      }
      pending += chunk;
      if (pending.length > 32 * 1024 * 1024) { stop('byte-budget'); return; }
      let idx;
      while ((idx = pending.indexOf(separator)) >= 0) {
        const line = pending.slice(0, idx);
        pending = pending.slice(idx + separator.length);
        linesRead += 1;
        if (onLine) {
          try { onLine(line); } catch (error) { debug('onLine threw', String(error)); }
        }
        if (shouldStop) {
          const reason = shouldStop();
          if (reason) { stop(typeof reason === 'string' ? reason : 'result-budget'); return; }
        }
        if (bytes > maxStdoutBytes) { stop('byte-budget'); return; }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 32 * 1024) stderr += chunk.slice(0, 32 * 1024 - stderr.length);
    });
    child.on('error', (error) => {
      spawnError = error;
      stderr += `\nspawn error: ${error && error.message ? error.message : String(error)}`;
      finish(-1, null);
    });
    child.on('close', (code, signal) => finish(code, signal));

    const signalHandlers = new Map();
    for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
      const handler = () => { interrupted = true; process.exitCode = code; stop('signal'); };
      signalHandlers.set(sig, handler);
      process.once(sig, handler);
    }
  });
}

// ---------------------------------------------------------------------------
// Glob sets
// ---------------------------------------------------------------------------

function defaultDenyGlobs() {
  const globs = [];
  for (const dir of NOISE_DIRS) globs.push(`!**/${dir}/**`);
  for (const ext of BINARY_EXT) globs.push(`!*.${ext}`);
  for (const lock of LOCKFILES) globs.push(`!${lock}`);
  globs.push('!*.min.js', '!*.min.css', '!*.min.mjs', '!*.map');
  globs.push('!**/*.bundle.js', '!**/*.chunk.js');
  return globs;
}

function codeExtGlobs() { return Array.from(CODE_EXT).map((ext) => `*.${ext}`); }

function langToGlobs(lang) {
  const table = {
    py: ['*.py', '*.pyi', '*.pyw'],
    js: ['*.js', '*.mjs', '*.cjs', '*.jsx'],
    ts: ['*.ts', '*.tsx', '*.mts', '*.cts'],
    web: ['*.html', '*.css', '*.scss', '*.sass', '*.vue', '*.svelte', '*.astro', '*.jsx', '*.tsx'],
    rust: ['*.rs'],
    go: ['*.go'],
    java: ['*.java'],
    kotlin: ['*.kt', '*.kts'],
    c: ['*.c', '*.h'],
    cpp: ['*.cc', '*.cpp', '*.cxx', '*.hpp', '*.hh', '*.hxx', '*.c', '*.h'],
    cs: ['*.cs', '*.fs', '*.vb'],
    ruby: ['*.rb'],
    php: ['*.php'],
    swift: ['*.swift'],
    shell: ['*.sh', '*.bash', '*.zsh', '*.fish', '*.ps1', '*.psm1'],
    sql: ['*.sql'],
    md: ['*.md', '*.mdx', '*.markdown'],
    doc: ['*.md', '*.mdx', '*.txt', '*.rst', '*.adoc', '*.tex'],
    config: ['*.json', '*.jsonc', '*.yaml', '*.yml', '*.toml', '*.ini', '*.cfg', '*.conf', '*.env'],
  };
  return table[lang] || null;
}

// ---------------------------------------------------------------------------
// Matcher construction
// ---------------------------------------------------------------------------

function looksLiteral(pattern) { return !REGEX_META_RE.test(pattern); }

/** Literal tokens usable for path-relevance scoring and definition detection. */
function patternTokens(pattern, literal) {
  let source = String(pattern);
  if (!literal) {
    source = source.replace(/\\./g, ' ');
    source = source.replace(/\(\?[a-z]+\)/gi, ' ');
    source = source.replace(/[\\^$.*+?()[\]{}|]/g, ' ');
  }
  const ascii = source.match(/[A-Za-z0-9_$-]{2,}/g) || [];
  const cjk = source.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]{2,}/g) || [];
  return uniq([...ascii, ...cjk]).slice(0, 8);
}

function parseExcludeFile(root) {
  const out = [];
  try {
    const text = fs.readFileSync(path.join(root, '.smartgrep', 'ignore'), 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('!')) out.push(line);
      else if (!/[*?[{]/.test(line)) out.push(`!**/${line}`, `!**/${line}/**`);
      else out.push(`!${line}`);
    }
  } catch { /* absent is normal */ }
  return out;
}

function normalizeUserGlob(glob) {
  if (!glob) return null;
  if (/[*?[{]/.test(glob)) return glob;
  return `**/${glob.replace(/^\/+|\/+$/g, '')}/**`;
}

function buildCommonArgs(opts) {
  const args = ['--threads', String(clamp(opts.threads, 1, 64))];
  if (opts.maxFileSize > 0) args.push('--max-filesize', String(Math.round(opts.maxFileSize)));
  if (opts.hidden) args.push('--hidden');
  if (opts.noIgnore) args.push('--no-ignore');
  if (opts.follow) args.push('--follow');
  if (opts.type) args.push('--type', opts.type);

  // Ripgrep applies globs in order and the last match wins. Positive includes
  // therefore come FIRST; safety denies and user excludes come last so an
  // include such as *.js can never silently re-enable dist/ or *.min.js.
  const globs = [...(opts.includes || [])];
  if (!opts.all) globs.push(...defaultDenyGlobs());
  for (const exclude of opts.excludes || []) {
    if (!/[*?[{]/.test(exclude)) {
      const name = exclude.replace(/^\/+|\/+$/g, '');
      if (name) globs.push(`!**/${name}`, `!**/${name}/**`);
    } else {
      globs.push(exclude.startsWith('!') ? exclude : `!${exclude}`);
    }
  }
  const ignoreRoots = uniq([opts.root || opts.path, opts.configRoot].filter(Boolean));
  for (const root of ignoreRoots) globs.push(...parseExcludeFile(root));
  args.push(...globs.flatMap((g) => ['-g', g]));
  return args;
}

function patternArgs(opts) {
  const args = [];
  if (opts.literal) args.push('-F');
  if (opts.ignoreCase) args.push('-i');
  if (opts.word) args.push('-w');
  if (opts.multiline) args.push('-U', '--multiline-dotall');
  args.push('-e', opts.pattern);
  return args;
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

function comparePath(a, b) {
  const x = normalizeSlashes(a);
  const y = normalizeSlashes(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Additive, inspectable score components. The sum is the ranker's score. */
function scoreParts(entry, opts, tokens) {
  const rel = entry.rel;
  const normRel = normalizeSlashes(rel);
  const base = path.basename(rel).toLowerCase();
  const ext = extOf(rel);
  const parts = {
    density: Math.min(entry.count, 5) * 4,
    basename: 0,
    path: 0,
    role: 0,
    definition: 0,
    recency: 0,
    test: 0,
    generated: 0,
    depth: 0,
    hidden: 0,
    size: 0,
  };

  for (const token of tokens) {
    const t = token.toLowerCase();
    if (t.length < 2) continue;
    if (base.includes(t)) parts.basename += 45;
    else if (normRel.toLowerCase().includes(t)) parts.path += 16;
  }

  if (CODE_EXT.has(ext)) parts.role += 12;
  else if (DOC_EXT.has(ext)) parts.role += 7;
  else if (CONFIG_EXT.has(ext)) parts.role += 4;
  else if (ext) parts.role += 2;

  if (TEST_PATH_RE.test(normRel)) parts.test -= opts.testPenalty ?? 18;
  if (GENERATED_PATH_RE.test(normRel)) parts.generated -= 30;
  if (base.endsWith('.min.js') || base.endsWith('.min.css')) parts.generated -= 50;

  const depth = normRel.split('/').length - 1;
  parts.depth -= Math.max(0, depth - 2) * 2;
  if (normRel.startsWith('.')) parts.hidden -= 25;

  if (entry.size != null) {
    if (entry.size > 512 * 1024) parts.size -= 5;
    if (entry.size < 256) parts.size -= 3;
  }
  if (entry.mtime != null) {
    const days = (Date.now() - entry.mtime) / 86400000;
    if (days >= 0 && days <= 7) parts.recency += 8;
    else if (days >= 0 && days <= 30) parts.recency += 3;
  }
  if (entry.defHits) parts.definition += Math.min(entry.defHits, 5) * 10;
  return parts;
}

function scoreFile(entry, opts, tokens) {
  const parts = scoreParts(entry, opts, tokens);
  entry.scoreParts = parts;
  return Object.values(parts).reduce((sum, value) => sum + value, 0);
}

function rankCandidates(candidates, opts, tokens, statLimit = 250) {
  const sorted = candidates.slice();
  // First rank with the signals that need no stat. This avoids giving recency
  // and size bonuses only to whichever files ripgrep happened to emit first.
  for (const entry of sorted) entry.score = scoreFile(entry, opts, tokens);
  sorted.sort((a, b) => (b.score - a.score) || comparePath(a.rel, b.rel));

  const shouldStatAll = opts.sort === 'mtime';
  const baseCutoff = sorted[Math.min(statLimit, sorted.length) - 1]?.score ?? -Infinity;
  const statCount = shouldStatAll ? sorted.length : sorted.length;
  for (const entry of sorted) {
    if (!shouldStatAll && entry.score < baseCutoff - 8) break;
    try {
      const st = fs.statSync(entry.abs);
      entry.size = st.size;
      entry.mtime = st.mtimeMs;
    } catch { /* ranking can live without it */ }
  }
  for (const entry of sorted) entry.score = scoreFile(entry, opts, tokens);
  sorted.sort((a, b) => (b.score - a.score)
    || (a.rel.split('/').length - b.rel.split('/').length)
    || comparePath(a.rel, b.rel));
  return sorted;
}

const DEF_RE_CACHE = new Map();

function definitionRegex(token) {
  let cached = DEF_RE_CACHE.get(token);
  if (cached) return cached;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const kw = DEF_KEYWORDS.join('|');
  cached = new RegExp(
    `(?:^|[^\\p{L}\\p{N}_$])(?:${kw})\\s+${escaped}(?=$|[^\\p{L}\\p{N}_$])`
    + `|(?:^|[^\\p{L}\\p{N}_$])${escaped}(?=$|[^\\p{L}\\p{N}_$])\\s*(?::=|=(?!=))\\s*(?:async\\s+)?(?:function|class|\\(|\\[|\\{|<)?`,
    'iu',
  );
  DEF_RE_CACHE.set(token, cached);
  return cached;
}

function countDefinitionHits(entry, tokens) {
  if (!tokens.length || !entry.lines) return 0;
  let hits = 0;
  for (const line of entry.lines) {
    if (line.context) continue;
    for (const token of tokens) {
      if (definitionRegex(token).test(line.text)) { hits += 1; break; }
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Search: one streamed ripgrep pass
// ---------------------------------------------------------------------------

function failedRunToError(run) {
  const stderr = (run.stderr || '').trim();
  if (/unrecognized file type|unknown file type/i.test(stderr)) {
    return new CliError(`ripgrep rejected the file type: ${truncate(stderr.split('\n')[0], 400)}`, 'EINVALIDTYPE', 2);
  }
  if (/regex parse error|error parsing glob|unrecognized flag|invalid value|Compiled regex exceeds|error: unexpected argument/i.test(stderr)) {
    return new CliError(`ripgrep rejected the search: ${truncate(stderr.split('\n')[0], 400)}`, 'EINVALIDPATTERN', 2);
  }
  if (run.spawnError) return new CliError(`could not start ripgrep: ${stderr || String(run.spawnError)}`, 'ERUNFAILED', 3);
  return null;
}

function newEntry(absPath, root) {
  return { abs: absPath, rel: relTo(root, absPath), count: 0, defHits: 0, lines: [] };
}

function decodeRgText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value.text === 'string') return value.text;
  if (value && typeof value.bytes === 'string') {
    try { return Buffer.from(value.bytes, 'base64').toString('utf8'); } catch { return ''; }
  }
  return '';
}

/** Parse one `rg --json` NDJSON record into the collector. */
function consumeJsonRecord(line, map, root, perFileLimit, stats = null) {
  if (!line || line[0] !== '{') return;
  let record;
  try { record = JSON.parse(line); } catch { return; }
  const type = record && record.type;
  if (type !== 'match' && type !== 'context') return;
  if (stats) stats.records += 1;
  const data = record.data;
  if (!data) return;
  const fileText = decodeRgText(data.path);
  const lineText = decodeRgText(data.lines);
  if (!fileText || typeof lineText !== 'string') return;
  const abs = path.isAbsolute(fileText) ? fileText : path.resolve(root, fileText);
  let entry = map.get(abs);
  if (!entry) { entry = newEntry(abs, root); map.set(abs, entry); }
  if (type === 'context') {
    if (entry.lines.length < perFileLimit * 3) entry.lines.push({ n: data.line_number, text: lineText.replace(/\r?\n$/, ''), context: true });
    return;
  }
  if (entry.count > perFileLimit) return;
  entry.count += 1;
  if (entry.count <= perFileLimit) entry.lines.push({ n: data.line_number, text: lineText.replace(/\r?\n$/, ''), context: false });
}

/**
 * Parse the plain `--heading -n` stream. Chosen over `--json` because it is
 * ~2.4x smaller on the wire and ~18x cheaper to parse per record, and because
 * `--max-columns` really truncates here (it does not apply to the JSON
 * printer), which keeps a single minified/base64 line from consuming the whole
 * byte budget.
 *
 * Layout with --heading --null: path<NUL>body, blank line, next path<NUL>body.
 * Match rows use `N:text` and context rows use `N-text`.
 */
function makePlainNullParser(map, root, perFileLimit, stats = null) {
  let currentAbs = null;
  const getEntry = (abs) => {
    let entry = map.get(abs);
    if (!entry) { entry = newEntry(abs, root); map.set(abs, entry); }
    return entry;
  };
  return (record) => {
    if (currentAbs === null) {
      currentAbs = path.isAbsolute(record) ? record : path.resolve(root, record);
      return;
    }
    // Heading NUL format: path, NUL, body, blank line, next path, NUL, body.
    const sep = record.indexOf('\n\n');
    const body = sep >= 0 ? record.slice(0, sep) : record;
    const nextPath = sep >= 0 ? record.slice(sep + 2) : '';
    for (const rawLine of body.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line || line === '--') continue;
      const prefix = /^(\d+)([:-])(.*)$/.exec(line);
      if (!prefix) continue;
      if (stats) stats.records += 1;
      const current = getEntry(currentAbs);
      const n = Number(prefix[1]);
      const isContext = prefix[2] === '-';
      const text = prefix[3];
      if (isContext) {
        if (current.lines.length < perFileLimit * 3 + 4) current.lines.push({ n, text, context: true });
      } else if (current.count <= perFileLimit) {
        current.count += 1;
        if (current.count <= perFileLimit) current.lines.push({ n, text, context: false });
      }
    }
    currentAbs = nextPath ? (path.isAbsolute(nextPath) ? nextPath : path.resolve(root, nextPath)) : null;
  };
}

async function streamSearch(opts, limits, deadline = null) {
  const tokens = patternTokens(opts.pattern, opts.literal);
  const map = new Map();
  const contextLines = opts.context != null ? opts.context : (opts.mode === 'context' ? 3 : 0);
  const cwd = opts.root;

  // Cheapest possible pass: path + count per file, no content envelope.
  if ((opts.mode === 'files' || opts.mode === 'count') && !opts.multiline && !opts.pathIsFile) {
    // Cheapest possible pass: path + count per file, no content envelope.
    const args = [
      ...buildCommonArgs(opts),
      '-c', '-m', '6', '--no-heading', '--null',
      ...patternArgs(opts),
      '--', opts.searchTarget,
    ];
    let countPath = null;
    const run = await runRg(args, {
      timeoutMs: opts.timeoutMs,
      deadline,
      maxStdoutBytes: Math.min(limits.bytes, 8 * 1024 * 1024),
      cwd,
      collect: false,
      separator: '\0',
      onLine: (record) => {
        if (!record) return;
        if (countPath === null) { countPath = record; return; }
        const idx = record.indexOf('\n');
        const countText = (idx >= 0 ? record.slice(0, idx) : record).trim();
        const file = countPath;
        countPath = idx >= 0 ? record.slice(idx + 1) : null;
        if (!/^\d+$/.test(countText)) return;
        const abs = path.isAbsolute(file) ? file : path.resolve(cwd, file);
        const observed = Number(countText) || 0;
        if (observed <= 0) return;
        const count = Math.min(observed, 5);
        const prev = map.get(abs);
        if (!prev) map.set(abs, { ...newEntry(abs, cwd), count, countCapped: observed > 5 });
        else if (prev.count < count) { prev.count = count; prev.countCapped = observed > 5; }
      },
      shouldStop: () => map.size >= limits.candidateFiles ? 'candidate-budget' : null,
    });
    const error = failedRunToError(run);
    if (error) throw error;
    return { map, tokens, run, contextLines: 0 };
  }

  // Multiline output can contain embedded newlines, and a single-file target
  // gets no file heading from ripgrep, so both keep the JSON transport (the
  // output is tiny in those cases). Everything else takes the cheaper stream.
  const useJson = !!opts.multiline || !!opts.pathIsFile;
  const args = useJson
    ? [
      ...buildCommonArgs(opts),
      '--json', '-n', '-m', String(Math.max(1, opts.maxPerFile) + 1), '-C', String(contextLines),
      '--max-columns', String(clamp(opts.maxLine + 100, 120, 8000)), '--max-columns-preview',
      ...patternArgs(opts),
      '--', opts.searchTarget,
    ]
    : [
      ...buildCommonArgs(opts),
      '--heading', '-n', '-m', String(Math.max(1, opts.maxPerFile) + 1), '-C', String(contextLines),
      '--max-columns', String(clamp(opts.maxLine + 100, 120, 8000)), '--max-columns-preview',
      '--color', 'never', '--null',
      ...patternArgs(opts),
      '--', opts.searchTarget,
    ];
  const recordStats = { records: 0 };
  const onLine = useJson
    ? (line) => consumeJsonRecord(line, map, cwd, opts.maxPerFile, recordStats)
    : makePlainNullParser(map, cwd, opts.maxPerFile, recordStats);
  const run = await runRg(args, {
    timeoutMs: opts.timeoutMs,
    deadline,
    maxStdoutBytes: limits.bytes,
    cwd,
    collect: false,
    separator: useJson ? '\n' : '\0',
    onLine,
    shouldStop: () => map.size >= limits.candidateFiles ? 'candidate-budget' : recordStats.records >= limits.records ? 'record-budget' : null,
  });
  const error = failedRunToError(run);
  if (error) throw error;
  for (const entry of map.values()) {
    entry.countCapped = entry.count > opts.maxPerFile;
    entry.count = Math.min(entry.count, opts.maxPerFile);
  }
  return { map, tokens, run, contextLines, recordStats };
}

/** Fetch surrounding context for a very small result set (one extra pass). */
async function expandContext(opts, ranked, tokens, deadline = null) {
  const targets = ranked.filter((entry) => entry.count > 0).slice(0, 4);
  if (!targets.length) return ranked;
  const contextN = Math.max(3, opts.context ?? 3);
  const map = new Map();
  const args = [
    ...buildCommonArgs(opts),
    '--json', '-n', '-m', '1', '-C', String(contextN),
    '--max-columns', String(clamp(opts.maxLine + 100, 120, 8000)), '--max-columns-preview',
    ...patternArgs(opts),
    '--', ...targets.map((entry) => entry.rel),
  ];
  const remaining = deadline ? Math.max(1, deadline - nowMs()) : 4000;
  if (remaining < 100) return ranked;
  const run = await runRg(args, {
    timeoutMs: remaining,
    deadline,
    maxStdoutBytes: 8 * 1024 * 1024,
    cwd: opts.root,
    collect: false,
    onLine: (line) => consumeJsonRecord(line, map, opts.root, 1),
  });
  const error = failedRunToError(run);
  if (error) return ranked;
  for (const entry of targets) {
    const abs = entry.abs;
    let match = map.get(abs);
    if (!match) {
      for (const key of map.keys()) {
        if (path.resolve(opts.root, key) === abs) { match = map.get(key); break; }
      }
    }
    if (match) {
      entry.lines = match.lines.sort((a, b) => a.n - b.n);
      entry.defHits = countDefinitionHits(entry, tokens);
    }
  }
  return ranked;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderHeader(opts, summary) {
  const fileNoun = summary.totalFiles === 1 ? 'file' : 'files';
  const parts = [`${summary.totalFiles} ${fileNoun}`];
  if (opts.mode !== 'files') parts.push(`${summary.totalMatches}${summary.countsCapped ? '+' : ''} matches`);
  const bits = [`${(summary.elapsedMs / 1000).toFixed(2)}s`];
  if (summary.partial) bits.push(`PARTIAL:${summary.partialReason || 'budget'}`);
  else if (!summary.complete && summary.errors) bits.push(`INCOMPLETE:${summary.errors} unreadable path${summary.errors === 1 ? '' : 's'} skipped`);
  return `smartgrep: ${parts.join(' / ')} · ${bits.join(' · ')}`;
}

function renderText(result) {
  const { opts, files, summary, hints } = result;
  const lines = [renderHeader(opts, summary)];
  for (const file of files) {
    let head = sanitizeDisplay(file.rel);
    if (opts.mode !== 'files') head += `  ×${file.count}${file.countCapped ? '+' : ''}`;
    if (file.defHits) head += `  [${file.defHits} def]`;
    if (opts.explain && file.scoreParts) {
      head += `  [score=${file.score} ${Object.entries(file.scoreParts).filter(([,v]) => v).map(([k,v]) => `${k}${v > 0 ? '+' : ''}${v}`).join(' ')}]`;
    }
    lines.push(head);
    if (opts.mode === 'files' || opts.mode === 'count' || !file.lines || !file.lines.length) continue;
    for (const line of file.lines) {
      lines.push(`  ${line.n}${line.context ? '-' : ':'} ${sanitizeDisplay(truncate(line.text, opts.maxLine))}`);
    }
  }
  if (summary.omittedFiles > 0) {
    lines.push(`… ${summary.omittedFiles} more file${summary.omittedFiles === 1 ? '' : 's'} not shown`);
  }
  for (const hint of hints) lines.push(`hint: ${hint}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

const VERBS = new Set(['search', 'files', 'sym', 'index', 'doctor', 'plan', 'init', 'help', 'version']);

const USAGE = `smartgrep ${VERSION} — planned, provenance-first code search over ripgrep

USAGE
  smartgrep search <pattern> [options]     # content search (default verb)
  smartgrep files  <query>   [options]     # find files by path/name
  smartgrep sym    <symbol>  [options]     # indexed definition lookup
  smartgrep plan   [query]   [options]     # recommend a scope before searching
  smartgrep init                           # create config/ignore templates (never clobbers)
  smartgrep index status|build|update|verify
  smartgrep doctor                         # environment + workspace diagnostics
  smartgrep version | help

SEARCH OPTIONS
  -e, --pattern <re>        pattern (positional is equivalent)
      --path <dir>          root to search (default: cwd)
      --include <glob>      whitelist glob, repeatable (e.g. --include '*.py')
      --exclude <glob>      extra exclude, repeatable (file/dir name or glob)
      --type <lang>         ripgrep type (py, js, rust, ...)
      --mode <m>            auto | files | count | lines | context   (default auto)
  -C, --context <n>         context lines (default 0; --mode context defaults to 3)
  -m, --max-per-file <n>    max matching lines per file (default 5)
      --max-files <n>       max files in output (default 30)
      --max-line <n>        truncate each printed line to n chars (default 300)
      --max-file-size <sz>  skip files larger than sz (default 2M; 0 = off)
      --max-candidates <n>  stop searching after n candidate files (default 300)
      --budget <tokens>     approximate output token budget (default 6000)
      --timeout <ms>        wall-clock budget (default 10000, max 120000)
      --thorough            25s + larger caps (still bounded; inspect complete)
      --full-scan           disable the file-size cap + 25s budget
      --adaptive-context    one extra pass to add context when hits are few
      --offset <n>          skip the first n ranked results (pagination)
      --include-tests       disable the usual test/fixture path penalty
      --explain             show additive score components
      --all                 search binary-ish extensions too (disables deny list)
      --hidden              include hidden files/dirs
      --no-ignore           ignore .gitignore/.ignore rules
  -F, --literal             treat pattern as a literal string (auto for plain text)
  -i, --ignore-case         case-insensitive
  -w, --word                word-boundary match
  -U, --multiline           multiline search (pattern may span lines)
      --sort <s>            score | count | mtime | path   (default score)
      --json                machine-readable result (includes coverage)
      --stats               append timing/scan stats (text mode)
      --quiet               suppress hints
  -h, --help                show this help

FILES OPTIONS
      --path, --include, --exclude, --max <n> (default 50), --offset <n>
      --sort <mtime|path|size>   (default relevance + recency)
      --regex | --glob      regex query, or let ripgrep interpret a glob query
      --case-sensitive      case-sensitive substring match
      --json
  Default query syntax: space-separated terms are AND; | separates OR groups.

SYM OPTIONS
      --path, --lang <l>, --max <n> (default 50), --json
      --regex | --prefix    regex/prefix symbol-name match
      --kind <k>             comma-separated kinds (function,class,method,...)
      --no-index             force the live-search fallback
      --rebuild              force a full index rebuild
  The index is incremental, lexical and coverage-reported. Negative answers are
  candidates, not proof of absence; verify with search when it matters.

PLAN / INIT / INDEX
  plan [query]              lists files only (no content reads), ranks project scopes
  init                      writes .smartgrep/config.json + ignore if absent
  index status              read-only index summary
  index build               force a complete rebuild
  index update              incremental refresh
  index verify              SHA-256 freshness verification (read-only)

CONFIG
  <root>/.smartgrep/config.json (nearest project config is inherited)
  CLI flags > config > defaults. Unknown keys warn; invalid values fail loudly.

ENVIRONMENT
  SMARTGREP_RG=/path/to/rg   override the ripgrep binary
  SMARTGREP_DEBUG=1          print spawned argv to stderr

EXIT CODES
  0 ok (including "no matches" and partial results — inspect complete/coverage)
  2 bad arguments / invalid pattern / invalid config
  3 ripgrep unavailable
`;

function takeValue(argv, i, name) {
  const eq = argv[i].indexOf('=');
  if (eq !== -1) return { value: argv[i].slice(eq + 1), next: i };
  if (i + 1 >= argv.length) throw new CliError(`option ${name} requires a value`, 'EBADARG');
  return { value: argv[i + 1], next: i + 1 };
}

function parseArgs(rawArgs) {
  const argv = rawArgs.slice();
  let verb = 'search';
  if (argv.length && VERBS.has(argv[0])) verb = argv.shift();

  const opts = {
    verb,
    pattern: null,
    path: null,
    includes: [],
    excludes: [],
    type: null,
    mode: 'auto',
    context: null,
    maxPerFile: 5,
    maxFiles: 30,
    maxLine: 300,
    maxFileSize: 2 * 1024 * 1024,
    maxCandidates: null,
    budget: 6000,
    timeoutMs: 10000,
    thorough: false,
    fullScan: false,
    adaptiveContext: false,
    all: false,
    hidden: false,
    noIgnore: false,
    follow: false,
    literal: false,
    regex: false,
    ignoreCase: false,
    word: false,
    multiline: false,
    sort: 'score',
    json: false,
    stats: false,
    quiet: false,
    explain: false,
    offset: 0,
    includeTests: false,
    testPenalty: 18,
    useIndex: true,
    rebuildIndex: false,
    prefix: false,
    explicit: new Set(),
    max: null,
    lang: null,
    kind: null,
    caseSensitive: false,
    globQuery: null,
    threads: clamp(os.cpus().length || 4, 2, 32),
    help: false,
    version: false,
  };

  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') { positional.push(...argv.slice(i + 1)); break; }
    if (!arg.startsWith('-') || arg === '-') { positional.push(arg); continue; }
    let flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    // Accept camelCase spellings (--maxFiles, --maxPerFile, ...) that models
    // reach for: models should not have to memorise kebab-case.
    if (flag.startsWith('--') && /[A-Z]/.test(flag)) {
      flag = flag.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
      if (arg.includes('=')) arg = `${flag}=${arg.slice(arg.indexOf('=') + 1)}`;
    }
    const val = () => { const r = takeValue(argv, i, flag); i = r.next; opts.explicit.add(flag); return r.value; };
    switch (flag) {
      case '-h': case '--help': opts.help = true; break;
      case '--version': opts.version = true; break;
      case '-e': case '--pattern': opts.pattern = val(); break;
      case '--path': opts.path = val(); break;
      case '--include': case '-g': opts.includes.push(val()); break;
      case '--exclude': opts.excludes.push(val()); break;
      case '--type': case '-t': opts.type = val(); break;
      case '--mode': opts.mode = String(val()).toLowerCase(); break;
      case '-C': case '--context': opts.context = clamp(parseNumber(val(), 0), 0, 50); break;
      case '-m': case '--max-per-file': opts.maxPerFile = clamp(parseNumber(val(), 5), 1, 100); break;
      case '--max-files': opts.maxFiles = clamp(parseNumber(val(), 30), 1, 500); break;
      case '--max-line': opts.maxLine = clamp(parseNumber(val(), 300), 40, 4000); break;
      case '--max-file-size': opts.maxFileSize = parseSize(val()) ?? opts.maxFileSize; break;
      case '--max-candidates': opts.maxCandidates = clamp(parseNumber(val(), 300), 1, 5000); break;
      case '--budget': opts.budget = clamp(parseNumber(val(), 6000), 200, 200000); break;
      case '--timeout': opts.timeoutMs = clamp(parseNumber(val(), 10000), 1000, 120000); break;
      case '--threads': case '-j': opts.threads = clamp(parseNumber(val(), opts.threads), 1, 64); break;
      case '--thorough': opts.thorough = true; opts.explicit.add(flag); break;
      case '--full-scan': opts.fullScan = true; opts.explicit.add(flag); break;
      case '--adaptive-context': opts.adaptiveContext = true; break;
      case '--explain': opts.explain = true; break;
      case '--offset': opts.offset = clamp(parseNumber(val(), 0), 0, 100000); break;
      case '--include-tests': opts.includeTests = true; opts.testPenalty = 0; opts.explicit.add(flag); break;
      case '--no-index': opts.useIndex = false; break;
      case '--rebuild': opts.rebuildIndex = true; break;
      case '--prefix': opts.prefix = true; break;
      case '--all': opts.all = true; break;
      case '--hidden': opts.hidden = true; break;
      case '--no-ignore': opts.noIgnore = true; break;
      case '--follow': opts.follow = true; break;
      case '-F': case '--literal': opts.literal = true; break;
      case '--regex': opts.regex = true; break;
      case '-i': case '--ignore-case': opts.ignoreCase = true; break;
      case '-w': case '--word': opts.word = true; break;
      case '-U': case '--multiline': opts.multiline = true; break;
      case '--sort': opts.sort = String(val()).toLowerCase(); break;
      case '--json': opts.json = true; break;
      case '--stats': opts.stats = true; break;
      case '--quiet': opts.quiet = true; break;
      case '--max': opts.max = clamp(parseNumber(val(), 50), 1, 1000); break;
      case '--lang': opts.lang = String(val()).toLowerCase(); break;
      case '--kind': opts.kind = String(val()).toLowerCase(); break;
      case '--case-sensitive': opts.caseSensitive = true; break;
      case '--glob': opts.globQuery = val(); break;
      default:
        throw new CliError(`unknown option ${flag} (see --help)`, 'EBADARG');
    }
  }

  if (opts.thorough) {
    opts.timeoutMs = Math.max(opts.timeoutMs, 25000);
  }
  if (opts.fullScan) {
    opts.maxFileSize = 0;
    opts.timeoutMs = Math.max(opts.timeoutMs, 25000);
  }
  if ((opts.verb === 'search' || opts.verb === 'files' || opts.verb === 'sym' || opts.verb === 'plan') && !opts.pattern && positional.length) {
    opts.pattern = positional.shift();
  }
  opts.extraPositional = positional;
  opts.path = opts.path ? path.resolve(opts.path) : process.cwd();
  return opts;
}

function normalizeMode(opts) {
  if (opts.mode == null) opts.mode = 'auto';
  if (!['auto', 'files', 'count', 'lines', 'context'].includes(opts.mode)) {
    throw new CliError(`unknown --mode "${opts.mode}" (auto|files|count|lines|context)`, 'EBADMODE');
  }
}

// ---------------------------------------------------------------------------
// search verb
// ---------------------------------------------------------------------------

async function searchVerb(opts) {
  if (!opts.pattern) throw new CliError('missing search pattern (smartgrep search <pattern>)', 'EBADARG');
  if (opts.pattern.length === 0) throw new CliError('pattern must be non-empty', 'EBADARG');
  normalizeMode(opts);
  prepareTarget(opts);
  // Plain-text patterns take the literal fast path (same matches, no regex
  // engine) unless the caller explicitly wants regex semantics.
  if (!opts.regex && !opts.literal && looksLiteral(opts.pattern)) opts.literal = true;

  const limits = opts.thorough || opts.fullScan ? { ...THOROUGH_LIMITS } : { ...DEFAULT_LIMITS };
  if (opts.maxCandidates) limits.candidateFiles = opts.maxCandidates;
  const started = nowMs();
  const deadline = started + opts.timeoutMs;

  const { map, tokens, run, contextLines } = await streamSearch(opts, limits, deadline);
  const candidates = Array.from(map.values());
  // Definition hits are a ranking signal; compute them once lines are in hand.
  for (const entry of candidates) entry.defHits = countDefinitionHits(entry, tokens);
  let ranked = rankCandidates(candidates, opts, tokens);

  let partial = false;
  let partialReason = null;
  if (run.killed) {
    partial = true;
    partialReason = run.killReason === 'deadline'
      ? `time budget ${opts.timeoutMs}ms reached`
      : run.killReason === 'byte-budget'
        ? 'output budget reached'
        : run.killReason === 'record-budget'
          ? 'record budget reached'
          : run.killReason === 'candidate-budget'
            ? 'candidate budget reached (pattern matched many files)'
            : 'result budget reached';
  }

  if (!run.killed && run.code !== 0 && run.code !== 1) {
    // exit 2: at least one path could not be read; stdout still contains every
    // match ripgrep found. Report it, do not discard the result. A budget kill
    // has code null/-1 and is already represented by partial, not an error.
    ranked.errors = (ranked.errors || 0) + 1;
  }

  if (opts.adaptiveContext && !opts.context && ranked.length > 0 && ranked.length <= 4 && !partial) {
    await expandContext(opts, ranked, tokens, deadline);
    for (const entry of ranked) entry.score = scoreFile(entry, opts, tokens);
    ranked.sort((a, b) => (b.score - a.score) || a.rel.localeCompare(b.rel));
  }

  // Explicit sorts.
  if (opts.sort === 'count') ranked.sort((a, b) => (b.count - a.count) || a.rel.localeCompare(b.rel));
  else if (opts.sort === 'path') ranked.sort((a, b) => a.rel.localeCompare(b.rel));
  else if (opts.sort === 'mtime') ranked.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));

  const totalMatches = ranked.reduce((sum, f) => sum + f.count, 0);
  const countsCapped = ranked.some((f) => f.countCapped);
  const complete = !partial && (ranked.errors || 0) === 0;
  const offset = clamp(opts.offset || 0, 0, ranked.length);
  const eligible = ranked.slice(offset);

  // Fit the ranked list into the token budget.
  const shown = [];
  const hints = [];
  let approxTokens = 0;
  for (const entry of eligible) {
    if (shown.length >= opts.maxFiles) break;
    const linesCost = (entry.lines || [])
      .map((line) => `${line.n}${line.context ? '-' : ':'} ${truncate(line.text, opts.maxLine)}`)
      .join('\n');
    const cost = estimateTokens(`${entry.rel}×${entry.count} ${linesCost}`);
    if (shown.length > 0 && approxTokens + cost > opts.budget) {
      hints.push(`output budget (${opts.budget} tokens) reached: ${eligible.length - shown.length} files omitted — narrow with --path/--include or raise --budget`);
      break;
    }
    approxTokens += cost;
    shown.push(entry);
  }

  const summary = {
    elapsedMs: nowMs() - started,
    totalFiles: ranked.length,
    totalMatches,
    countsCapped,
    partial,
    partialReason,
    complete,
    errors: ranked.errors || 0,
    readBytes: run.bytes,
    linesRead: run.linesRead || 0,
    offset,
    candidates: candidates.length,
    contextLines,
    omittedFiles: ranked.length - shown.length,
    offsetFiles: offset,
    displayTruncated: ranked.length - shown.length > offset,
    omittedMatches: totalMatches - shown.reduce((sum, f) => sum + f.count, 0),
    tokensEst: approxTokens,
  };

  if (ranked.length === 0) {
    if (!opts.quiet) {
      hints.push(partial ? 'search was cut short before any match was found — raise --timeout/--thorough or narrow --path' : 'no matches; try -i (case-insensitive), -F (literal) or a broader --path/--include');
    }
  } else if (partial && !opts.quiet) {
    hints.push(`partial result (${partialReason}) — use --thorough, a narrower --path, or --include to get completeness`);
  }
  if (summary.errors > 0 && !opts.quiet) {
    hints.push('some paths were unreadable and skipped; matches above are still valid');
  }
  for (const warning of opts.configWarnings || []) hints.push(`config warning: ${warning}`);
  if (opts.quiet) hints.length = 0;

  const result = { opts, files: shown, summary, hints };

  if (opts.json) {
    return {
      ok: true,
      version: VERSION,
      verb: 'search',
      query: {
        pattern: opts.pattern,
        path: opts.path,
        mode: opts.mode,
        literal: opts.literal,
        include: opts.includes,
        exclude: opts.excludes,
        caseInsensitive: opts.ignoreCase,
      },
      elapsedMs: summary.elapsedMs,
      partial: summary.partial,
      partialReason: summary.partialReason,
      complete: summary.complete,
      coverage: {
        scanComplete: !summary.partial,
        complete: summary.complete,
        observedCounts: true,
        errors: summary.errors,
        displayTruncated: summary.displayTruncated,
        offsetFiles: summary.offsetFiles,
        budgetApproximate: true,
        limits: { candidateFiles: limits.candidateFiles, records: limits.records, bytes: limits.bytes, timeoutMs: opts.timeoutMs },
      },
      pass: {
        candidates: summary.candidates,
        readBytes: summary.readBytes,
        linesRead: summary.linesRead,
        contextLines: summary.contextLines,
      },
      counts: { files: summary.totalFiles, matches: summary.totalMatches, countsCapped: summary.countsCapped, observed: true },
      files: shown.map((entry) => ({
        path: entry.abs,
        rel: normalizeSlashes(entry.rel),
        count: entry.count,
        countCapped: !!entry.countCapped,
        score: entry.score,
        ...(opts.explain ? { scoreParts: entry.scoreParts } : {}),
        defHits: entry.defHits || 0,
        size: entry.size ?? null,
        mtime: entry.mtime ? Math.round(entry.mtime) : null,
        lines: (opts.mode === 'files' || opts.mode === 'count') ? [] : (entry.lines || []).map((line) => ({
          n: line.n,
          text: truncate(line.text, opts.maxLine),
          context: !!line.context,
        })),
      })),
      omitted: { files: summary.omittedFiles, matches: summary.omittedMatches },
      errors: summary.errors,
      configWarnings: opts.configWarnings || [],
      offset: summary.offset,
      hints,
      tokensEst: summary.tokensEst,
    };
  }

  let text = renderText(result);
  if (opts.stats) {
    text += `\nstats: ${JSON.stringify({
      elapsedMs: summary.elapsedMs,
      candidates: summary.candidates,
      readKB: Math.round(summary.readBytes / 1024),
      linesRead: summary.linesRead,
      errors: summary.errors,
      partial: summary.partial,
      complete: summary.complete,
    })}`;
  }
  return text;
}

// ---------------------------------------------------------------------------
// files verb — path/name search
// ---------------------------------------------------------------------------

async function listFiles(opts, { extraArgs = [], timeoutMs = 20000, maxBytes = 24 * 1024 * 1024 } = {}) {
  const args = [...buildCommonArgs(opts), ...extraArgs, '--files', '--null', '--', opts.searchTarget];
  const run = await runRg(args, { timeoutMs, maxStdoutBytes: maxBytes, cwd: opts.root, separator: '\0' });
  const error = failedRunToError(run);
  if (error) throw error;
  const completeStdout = run.killed && !run.stdout.endsWith('\0')
    ? run.stdout.slice(0, Math.max(0, run.stdout.lastIndexOf('\0') + 1))
    : run.stdout;
  const paths = completeStdout.split('\0').filter(Boolean);
  return { paths, run };
}

function queryGroups(query) {
  return String(query).split('|').map((group) => group.trim().split(/\s+/).filter(Boolean)).filter((group) => group.length);
}

async function filesVerb(opts) {
  const query = opts.pattern;
  if (!query) throw new CliError('missing query (smartgrep files <query>)', 'EBADARG');
  prepareTarget(opts);
  const started = nowMs();
  const extraArgs = opts.globQuery ? ['-g', opts.globQuery] : [];
  const { paths, run } = await listFiles(opts, {
    extraArgs,
    timeoutMs: Math.max(opts.timeoutMs, 15000),
    maxBytes: 16 * 1024 * 1024,
  });

  const caseSensitive = opts.caseSensitive;
  let filter = null;
  if (!opts.globQuery && opts.regex) {
    try { filter = new RegExp(query, caseSensitive ? '' : 'i'); } catch (error) {
      throw new CliError(`invalid --regex: ${error.message}`, 'EINVALIDPATTERN');
    }
  }
  const groups = queryGroups(query);
  const matchesQuery = (p) => {
    if (filter) return filter.test(p);
    const hay = caseSensitive ? p : p.toLowerCase();
    return groups.some((group) => group.every((term) => hay.includes(caseSensitive ? term : term.toLowerCase())));
  };

  const max = opts.max || 50;
  const hits = [];
  for (const listed of paths) {
    const abs = path.isAbsolute(listed) ? listed : path.resolve(opts.root, listed);
    const display = relTo(opts.root, abs);
    const normalized = normalizeSlashes(display);
    if (!opts.globQuery && !matchesQuery(normalized)) continue;
    const base = globBaseName(normalized).toLowerCase();
    let score = 0;
    for (const group of groups) {
      const q = group.join(' ').toLowerCase();
      let candidate = 0;
      if (base === q || base.startsWith(`${q}.`)) candidate = 100;
      else if (base.includes(q)) candidate = 60;
      else if (normalized.toLowerCase().includes(q)) candidate = 20;
      score = Math.max(score, candidate);
    }
    score -= (normalized.split('/').length - 1) * 2;
    let size = null;
    let mtime = null;
    if (hits.length < 500 || opts.sort === 'mtime' || opts.sort === 'size') {
      try { const st = fs.statSync(abs); size = st.size; mtime = st.mtimeMs; } catch { /* ignore */ }
    }
    if (mtime) {
      const days = (Date.now() - mtime) / 86400000;
      if (days >= 0) score += Math.max(0, 30 - Math.floor(days));
    }
    hits.push({ rel: normalized, abs, score, size, mtime });
    if (hits.length > 20000) break;
  }

  if (opts.sort === 'mtime') hits.sort((a, b) => (b.mtime || 0) - (a.mtime || 0) || comparePath(a.rel, b.rel));
  else if (opts.sort === 'size') hits.sort((a, b) => (b.size || 0) - (a.size || 0) || comparePath(a.rel, b.rel));
  else if (opts.sort === 'path') hits.sort((a, b) => comparePath(a.rel, b.rel));
  else hits.sort((a, b) => (b.score - a.score) || comparePath(a.rel, b.rel));

  const offset = clamp(opts.offset || 0, 0, hits.length);
  const shown = hits.slice(offset, offset + max);
  const elapsedMs = nowMs() - started;
  const displayTruncated = hits.length > shown.length;
  const errors = !run.killed && run.code !== 0 && run.code !== 1 ? 1 : 0;

  if (opts.json) {
    return {
      ok: true,
      version: VERSION,
      verb: 'files',
      query: { query, path: opts.path, regex: !!opts.regex, glob: opts.globQuery || null },
      elapsedMs,
      complete: !run.killed && errors === 0,
      partial: run.killed,
      partialReason: run.killed ? `file listing hit its ${run.killReason || 'budget'}` : null,
      coverage: {
        complete: !run.killed && errors === 0,
        scanTruncated: run.killed,
        errors,
        displayTruncated,
        observedCounts: true,
        offsetFiles: offset,
      },
      counts: { matched: hits.length, shown: shown.length, observed: true },
      files: shown.map((f) => ({ path: f.abs, rel: f.rel, score: f.score, size: f.size, mtime: f.mtime ? Math.round(f.mtime) : null })),
      truncated: displayTruncated,
      offset,
      errors,
      ...(run.killed ? { hints: ['file discovery was cut short; narrow --path/--include or raise --timeout'] } : errors ? { hints: ['some paths were unreadable; the file list may be incomplete'] } : {}),
    };
  }
  const header = `smartgrep: ${hits.length} matching paths · ${(elapsedMs / 1000).toFixed(2)}s${run.killed ? ' · PARTIAL:file listing budget' : ''}${displayTruncated ? ` · ${shown.length} shown` : ''}`;
  const lines = [header, ...shown.map((f) => f.rel)];
  if (displayTruncated) lines.push(`… ${hits.length - shown.length} more (raise --max or --offset)`);
  if (run.killed) lines.push('hint: file discovery was cut short; narrow --path/--include or raise --timeout');
  if (errors) lines.push('hint: some paths were unreadable; the file list may be incomplete');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Symbol index + sym verb
// ---------------------------------------------------------------------------

function indexPolicyHash(opts) {
  const policy = {
    version: VERSION,
    root: opts.root,
    indexMaxFileSize: opts.indexConfig ? opts.indexConfig.maxFileSize : 512 * 1024,
    indexMaxFiles: opts.indexConfig ? opts.indexConfig.maxFiles : 20000,
    hidden: !!opts.hidden,
    noIgnore: !!opts.noIgnore,
    follow: !!opts.follow,
    excludes: opts.excludes || [],
    configRoot: opts.configRoot || null,
    denies: defaultDenyGlobs(),
  };
  return stableHash(JSON.stringify(policy));
}

async function listCodeFiles(opts, timeoutMs = opts.timeoutMs) {
  // Code globs are positive includes and must precede safety denies inside
  // buildCommonArgs; passing them as trailing rg argv would re-enable noise.
  const listingOpts = { ...opts, includes: [...codeExtGlobs(), ...(opts.includes || [])] };
  const result = await listFiles(listingOpts, { timeoutMs, maxBytes: 24 * 1024 * 1024 });
  if (result.run.killed) {
    throw new CliError(`symbol index file listing hit its ${result.run.killReason || 'budget'}; use a narrower --path`, 'ELISTING', 2);
  }
  if (result.run.code !== 0 && result.run.code !== 1) {
    throw new CliError('symbol index file listing encountered unreadable paths; using live search', 'ELISTING', 2);
  }
  return result.paths.map((listed) => path.isAbsolute(listed) ? listed : path.resolve(opts.root, listed));
}

async function getSymbolIndex(opts, force = false, allowUnsaved = false) {
  const { readIndex, verifyIndex, buildIndex, saveIndex } = await getSymbolIndexModule();
  const indexConfig = opts.indexConfig || { enabled: true, maxFileSize: 512 * 1024, maxFiles: 20000 };
  if (!indexConfig.enabled) return { ok: false, reason: 'disabled' };
  const loaded = readIndex(opts.root);
  const policyHash = indexPolicyHash(opts);
  let existing = loaded.index;
  if (existing && existing.policyHash !== policyHash) force = true;
  const files = await listCodeFiles(opts);
  if (existing && !force) {
    const verification = verifyIndex({
      root: opts.root,
      files,
      existing,
      maxFileSize: indexConfig.maxFileSize,
      maxFiles: indexConfig.maxFiles,
    });
    if (verification.fresh) {
      return { ok: true, index: existing, built: false, recovered: !!loaded.error, stats: { reused: verification.unchangedFiles }, coverage: existing.coverage };
    }
  }
  const built = buildIndex({
    root: opts.root,
    files,
    existing,
    maxFileSize: indexConfig.maxFileSize,
    maxFiles: indexConfig.maxFiles,
    timeoutMs: opts.timeoutMs,
    force,
  });
  if (!built.ok) return { ok: false, reason: built.reason, stats: built.stats, recovered: !!loaded.error };
  built.index.policyHash = policyHash;
  let persisted = true;
  try { saveIndex(opts.root, built.index); } catch (error) {
    if (!allowUnsaved) throw error;
    persisted = false;
  }
  return { ok: true, index: built.index, built: true, persisted, recovered: !!loaded.error, stats: built.stats, coverage: built.index.coverage };
}

function langMatcher(lang) {
  const globs = lang ? langToGlobs(lang) : null;
  if (!globs) return null;
  const suffixes = globs.map((glob) => glob.replace(/^\*/, '').toLowerCase());
  return (rel) => {
    const base = path.basename(rel).toLowerCase();
    return suffixes.some((suffix) => base.endsWith(suffix));
  };
}

function symIndexResult(opts, matches, indexInfo, started, limit, truncated = false) {
  const byFile = new Map();
  for (const match of matches) {
    let file = byFile.get(match.rel);
    if (!file) {
      file = { path: match.path, rel: normalizeSlashes(match.rel), symbols: [] };
      byFile.set(match.rel, file);
    }
    file.symbols.push({ name: match.name, kind: match.kind, line: match.line, signature: match.sig || '' });
  }
  const files = Array.from(byFile.values());
  const coverage = {
    mode: 'symbol-index',
    complete: !!(indexInfo.index.coverage && indexInfo.index.coverage.complete),
    semantic: 'lexical-heuristic',
    verification: 'metadata',
    generation: indexInfo.index.updatedAt,
    policyHash: indexInfo.index.policyHash || null,
    indexedFiles: indexInfo.index.stats ? indexInfo.index.stats.indexed : Object.keys(indexInfo.index.files).length,
    excludedFiles: indexInfo.index.coverage ? indexInfo.index.coverage.skipped : 0,
    maxFileSize: indexInfo.index.coverage ? indexInfo.index.coverage.maxFileSize : null,
    symbols: indexInfo.index.stats ? indexInfo.index.stats.symbols : null,
    built: indexInfo.built,
    persisted: indexInfo.persisted !== false,
    recovered: indexInfo.recovered,
  };
  const elapsedMs = nowMs() - started;
  const hints = matches.length === 0
    ? ['no indexed definition candidates; verify absence with smartgrep search <symbol> --path <dir>']
    : [];
  if (opts.json) {
    return {
      ok: true,
      version: VERSION,
      verb: 'sym',
      query: { symbol: opts.pattern, path: opts.path, regex: !!opts.regex, prefix: !!opts.prefix, kind: opts.kind || null, lang: opts.lang || null },
      elapsedMs,
      complete: coverage.complete,
      coverage,
      counts: { symbols: matches.length, files: files.length, observed: true },
      files,
      truncated,
      hints,
    };
  }
  const lines = [`smartgrep sym: ${matches.length} symbol(s) in ${files.length} file(s) · index ${indexInfo.built ? 'built' : 'warm'} · ${(elapsedMs / 1000).toFixed(2)}s`];
  for (const file of files) {
    for (const symbol of file.symbols) {
      lines.push(sanitizeDisplay(`${symbol.name} (${symbol.kind}) — ${file.rel}:${symbol.line}${symbol.signature ? `  ${symbol.signature}` : ''}`));
    }
  }
  if (truncated) lines.push('… more symbols may exist (raise --max)');
  for (const hint of hints) lines.push(`hint: ${hint}`);
  return lines.join('\n');
}

async function symVerb(opts) {
  const symbol = opts.pattern;
  if (!symbol) throw new CliError('missing symbol (smartgrep sym <symbol>)', 'EBADARG');
  prepareTarget(opts);
  if (opts.lang && !langToGlobs(opts.lang)) throw new CliError(`unknown --lang "${opts.lang}"`, 'EBADARG');
  const started = nowMs();
  const limit = opts.max || 50;
  const queryOverrides = ['--include', '--exclude', '--hidden', '--no-ignore', '--follow', '--type']
    .some((flag) => opts.explicit.has(flag));
  const indexAllowed = opts.useIndex && !opts.pathIsFile && !queryOverrides && (!opts.indexConfig || opts.indexConfig.enabled);

  if (indexAllowed) {
    let info;
    try { info = await getSymbolIndex(opts, opts.rebuildIndex, true); } catch (error) {
      info = { ok: false, reason: error && error.code ? error.code : 'index-error' };
    }
    if (info.ok) {
      const { lookupSymbols } = await getSymbolIndexModule();
      const rawMatches = lookupSymbols(info.index, symbol, {
        regex: !!opts.regex,
        prefix: !!opts.prefix,
        ignoreCase: !!opts.ignoreCase,
        kind: opts.kind,
        includeMatcher: langMatcher(opts.lang),
        limit: limit + 1,
      });
      const truncated = rawMatches.length > limit;
      const matches = rawMatches.slice(0, limit);
      return symIndexResult(opts, matches, info, started, limit, truncated);
    }
    if (opts.kind) {
      throw new CliError(`--kind requires a complete symbol index (index unavailable: ${info.reason}); remove --kind or use a narrower --path`, 'EINDEX_REQUIRED', 2);
    }
    opts._indexFallback = info.reason;
  } else if (opts.kind) {
    throw new CliError('--kind requires the symbol index; remove --no-index or query-specific filters', 'EINDEX_REQUIRED', 2);
  }

  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const left = '(?:^|[^\\p{L}\\p{N}_$])';
  const right = '(?:$|[^\\p{L}\\p{N}_$])';
  const pattern = opts.regex ? symbol : opts.prefix ? `${left}${escaped}[\\p{L}\\p{N}_$]*` : `${left}${escaped}${right}`;
  const searchOpts = {
    ...opts,
    verb: 'search',
    pattern,
    includes: [...(opts.includes || []), ...(langToGlobs(opts.lang) || codeExtGlobs())],
    mode: 'auto',
    context: opts.context != null ? opts.context : 0,
    maxPerFile: Math.min(opts.maxPerFile, 3),
    maxFiles: limit,
    budget: Math.min(opts.budget, 4000),
  };
  if (opts.regex || opts.prefix) searchOpts.literal = false;
  const result = await searchVerb(searchOpts);
  const indexInfo = { used: false, reason: opts._indexFallback || (opts.useIndex ? 'query-specific filters' : 'disabled') };
  if (opts.json && result && typeof result === 'object') {
    return { ...result, verb: 'sym', index: indexInfo };
  }
  return `symbol: ${symbol}\nindex: fallback (${indexInfo.reason})\n${result}`;
}

// ---------------------------------------------------------------------------
// plan / init verbs
// ---------------------------------------------------------------------------

async function planVerb(opts) {
  prepareTarget(opts);
  const started = nowMs();
  const pattern = opts.pattern || '';
  const { paths, run } = await listFiles(opts, {
    timeoutMs: Math.min(opts.timeoutMs, 5000),
    maxBytes: 8 * 1024 * 1024,
  });
  const tokens = patternTokens(pattern, !opts.regex && looksLiteral(pattern));
  const plan = planScope({
    root: opts.root,
    query: pattern,
    files: paths.map((listed) => path.isAbsolute(listed) ? listed : path.resolve(opts.root, listed)),
    tokens,
    statFile: (abs) => fs.statSync(abs),
  });
  const command = pattern
    ? `smartgrep search ${shellQuote(pattern)} --path ${shellQuote(plan.recommendedPath)}`
    : `smartgrep files <query> --path ${shellQuote(plan.recommendedPath)}`;
  const confidence = plan.recommendedRel === '.' ? 'high' : /matches|marker/.test(plan.reason) ? 'high' : plan.alternatives.length ? 'medium' : 'low';
  const errors = !run.killed && run.code !== 0 && run.code !== 1 ? 1 : 0;
  const coverage = {
    complete: !run.killed && errors === 0,
    filesListed: paths.length,
    contentReads: 0,
    sizeKnown: !run.killed && plan.sizeKnown,
    errors,
  };
  const result = {
    ok: true,
    version: VERSION,
    verb: 'plan',
    query: { pattern: pattern || null, path: opts.path },
    elapsedMs: nowMs() - started,
    recommendedPath: plan.recommendedPath,
    recommendedRel: plan.recommendedRel,
    reason: plan.reason,
    command,
    confidence,
    estimatedFiles: plan.estimatedFiles,
    estimatedBytes: plan.estimatedBytes,
    alternatives: plan.alternatives,
    warnings: plan.warnings,
    coverage,
  };
  if (opts.json) return result;
  const lines = [
    `smartgrep plan: ${plan.recommendedRel} · ${plan.estimatedFiles} files · ${humanBytes(plan.estimatedBytes)} · ${result.elapsedMs}ms`,
    `reason: ${plan.reason}`,
    `next: ${command}`,
  ];
  if (plan.alternatives.length) {
    lines.push('alternatives:');
    for (const alt of plan.alternatives) lines.push(`  ${alt.rel} — ${alt.estimatedFiles} files — ${alt.reason}`);
  }
  for (const warning of plan.warnings) lines.push(`warning: ${warning}`);
  if (!coverage.complete) lines.push('warning: file listing was cut short; scope estimate is incomplete');
  return lines.join('\n');
}

function initVerb(opts) {
  prepareTarget(opts);
  const result = initWorkspace(opts.root);
  if (opts.json) return { ok: true, version: VERSION, verb: 'init', ...result };
  return [
    `smartgrep init: ${result.root}`,
    ...result.created.map((file) => `created: ${file}`),
    ...result.skipped.map((file) => `kept existing: ${file}`),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// index verb — status / build / update / verify (never overwrites config)
// ---------------------------------------------------------------------------

async function indexVerb(opts, sub) {
  prepareTarget(opts);
  const root = opts.root;
  const { readIndex, summarizeIndex, verifyIndex, indexPath } = await getSymbolIndexModule();
  const loaded = readIndex(root);
  if (sub === 'status') {
    const summary = summarizeIndex(loaded.index);
    const report = {
      ok: true,
      version: VERSION,
      verb: 'index',
      action: 'status',
      root,
      configPath: opts.configPath || configPath(opts.configRoot || root),
      indexPath: loaded.path,
      index: summary,
      error: loaded.error,
      policyHash: indexPolicyHash(opts),
      note: summary ? 'status is read-only; run index verify for SHA-256 verification' : 'no index yet; run index build',
    };
    if (opts.json) return report;
    return Object.entries(report).map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`).join('\n');
  }
  if (sub === 'verify') {
    const files = await listCodeFiles(opts);
    const currentPolicyHash = indexPolicyHash(opts);
    const policyMatch = loaded.index ? loaded.index.policyHash === currentPolicyHash : null;
    const verification = verifyIndex({
      root,
      files,
      existing: loaded.index,
      maxFileSize: opts.indexConfig ? opts.indexConfig.maxFileSize : 512 * 1024,
      maxFiles: opts.indexConfig ? opts.indexConfig.maxFiles : 20000,
      hash: true,
    });
    if (policyMatch === false) {
      verification.fresh = false;
      verification.reason = 'policy-mismatch';
    }
    verification.policyMatch = policyMatch;
    verification.policyHash = currentPolicyHash;
    const report = { ok: true, version: VERSION, verb: 'index', action: 'verify', root, verification };
    if (opts.json) return report;
    return [
      `smartgrep index verify: ${verification.fresh ? 'FRESH' : 'STALE'}`,
      `new=${verification.newFiles.length} changed=${verification.changedFiles.length} deleted=${verification.deletedFiles.length} unchanged=${verification.unchangedFiles}`,
      `verification: ${verification.verification}`,
    ].join('\n');
  }
  if (sub === 'build' || sub === 'update') {
    const info = await getSymbolIndex(opts, sub === 'build');
    const report = {
      ok: info.ok,
      version: VERSION,
      verb: 'index',
      action: sub,
      root,
      reason: info.ok ? null : info.reason,
      index: info.ok ? summarizeIndex(info.index) : null,
      stats: info.stats || null,
      indexPath: indexPath(root),
      recovered: info.recovered || false,
    };
    if (opts.json) return report;
    if (!info.ok) throw new CliError(`symbol index ${sub} failed: ${info.reason}`, 'EINDEX', 2);
    return [
      `smartgrep index ${sub}: ${report.index.files} files / ${report.index.symbols} symbols`,
      `written: ${report.indexPath}`,
      `coverage: ${JSON.stringify(report.index.coverage)}`,
    ].join('\n');
  }
  throw new CliError(`unknown index action "${sub}" (status|build|update|verify)`, 'EBADARG');
}

// ---------------------------------------------------------------------------
// doctor verb
// ---------------------------------------------------------------------------

async function doctorVerb(opts) {
  prepareTarget(opts);
  const lines = [];
  lines.push(`smartgrep ${VERSION} · node ${process.version} · ${os.platform()} ${os.arch()} · ${os.cpus().length} cpus`);
  try {
    const rg = resolveRg();
    lines.push(`ripgrep: ${rg.version} @ ${rg.bin}`);
  } catch (error) {
    lines.push(`ripgrep: NOT FOUND — ${error.message}`);
  }
  const cwd = opts.root;
  lines.push(`cwd: ${cwd}`);
  const marker = hasProjectMarker(cwd);
  lines.push(`workspace kind: ${marker ? `project (marker: ${marker})` : 'meta workspace (many sub-projects; pass --path <subdir> for speed)'}`);

  const started = nowMs();
  const listingArgs = [...buildCommonArgs({ ...opts, root: cwd, includes: [], excludes: [] }), '--files', '--null', '--', opts.searchTarget];
  const run = await runRg(listingArgs, { timeoutMs: 20000, maxStdoutBytes: 24 * 1024 * 1024, cwd, separator: '\0' });
  const listingMs = nowMs() - started;
  const paths = run.stdout.split('\0').filter(Boolean);
  const skipExt = new Set(BINARY_EXT);
  let textFiles = 0;
  let textBytes = 0;
  const perTop = new Map();
  for (const listed of paths) {
    const abs = path.isAbsolute(listed) ? listed : path.resolve(cwd, listed);
    const rel = normalizeSlashes(relTo(cwd, abs));
    if (skipExt.has(extOf(rel))) continue;
    textFiles += 1;
    try { textBytes += fs.statSync(abs).size; } catch { /* ignore */ }
    const top = rel.split('/')[0] || '.';
    perTop.set(top, (perTop.get(top) || 0) + 1);
  }
  lines.push(`visible files: ${paths.length} (listed in ${(listingMs / 1000).toFixed(2)}s)`);
  lines.push(`text-ish files: ${textFiles} · ${humanBytes(textBytes)} — this is what a content search must read`);
  const top = Array.from(perTop.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8);
  if (top.length) lines.push(`largest text groups: ${top.map(([name, count]) => `${name}(${count})`).join(', ')}`);
  if (run.killed) lines.push('note: the file listing hit its 20s budget; pass --path <subdir>');
  if (textFiles > 5000) lines.push('recommendation: large workspace — scope every search with --path or --include; it is worth 10-100x.');

  if (IS_WIN) {
    const probe = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'try { (Get-MpComputerStatus).RealTimeProtectionEnabled } catch { "unknown" }'],
    { encoding: 'utf8', timeout: 8000, windowsHide: true });
    const rtp = (probe.stdout || '').trim();
    if (rtp === 'True') {
      lines.push('windows defender: real-time protection ON — per-file scanning is often the dominant cost on many-file trees.');
      lines.push(`  one-time admin fix: Add-MpPreference -ExclusionPath "${cwd}"`);
      lines.push('  (process exclusions for rg.exe/node.exe also work). Verify: Get-MpPerformanceReport -TopFiles');
    } else if (rtp) {
      lines.push(`windows defender real-time protection: ${rtp}`);
    }
  }

  const ignoreFile = path.join(cwd, '.smartgrep', 'ignore');
  lines.push(fs.existsSync(ignoreFile)
    ? `.smartgrep/ignore: present (${ignoreFile})`
    : '.smartgrep/ignore: absent — create it to exclude workspace-specific data dirs (one glob per line)');
  lines.push('recommendation: path hunts are 10-100x cheaper with `smartgrep files <name>` than content search.');
  lines.push(`config: ${opts.configPath || 'defaults (run smartgrep init to create .smartgrep/config.json)'}`);
  const { readIndex, summarizeIndex } = await getSymbolIndexModule();
  const idx = readIndex(cwd);
  const idxSummary = idx.index ? summarizeIndex(idx.index) : null;
  lines.push(`symbol index: ${idxSummary ? `${idxSummary.files} files / ${idxSummary.symbols} symbols (${idx.index.updatedAt})` : idx.error ? `error: ${idx.error}` : 'absent (smartgrep sym builds it automatically)'}`);
  lines.push('planner: smartgrep plan <query> recommends a sub-project before content search.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function workspaceRootForPath(target) {
  try {
    const st = fs.statSync(target);
    return st.isFile() ? path.dirname(target) : target;
  } catch {
    return target;
  }
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.version || opts.verb === 'version') return `${VERSION}\n`;
  if (opts.help || opts.verb === 'help' || argv.length === 0) return USAGE;

  const loaded = discoverWorkspaceConfig(workspaceRootForPath(opts.path));
  applyWorkspaceConfig(opts, loaded);
  opts.configPath = loaded.path;

  if (opts.verb === 'init') return initVerb(opts);
  if (opts.verb === 'plan') return planVerb(opts);
  if (opts.verb === 'files') return filesVerb(opts);
  if (opts.verb === 'sym') return symVerb(opts);
  if (opts.verb === 'doctor') return doctorVerb(opts);
  if (opts.verb === 'index') return indexVerb(opts, opts.extraPositional[0] || 'status');
  return searchVerb(opts);
}

main(process.argv.slice(2))
  .then((output) => {
    if (typeof output === 'string') process.stdout.write(`${output.replace(/\n+$/, '')}\n`);
    else if (output != null) process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    if (!process.exitCode) process.exitCode = 0;
  })
  .catch((error) => {
    const exitCode = error && error.exitCode ? error.exitCode : 2;
    const payload = {
      ok: false,
      error: { code: (error && error.code) || 'EUNKNOWN', message: (error && error.message) || String(error) },
      hint: error && error.code === 'EINVALIDPATTERN' ? 'fix the pattern, or pass -F/--literal for plain text' : error && error.code === 'EINVALIDTYPE' ? 'use a valid ripgrep file type (rg --type-list)' : undefined,
    };
    if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else process.stderr.write(`smartgrep: ${payload.error.message}\n${process.env.SMARTGREP_DEBUG && error && error.stack ? error.stack + '\n' : ''}`);
    process.exitCode = exitCode;
  });

export {
  parseArgs, scoreFile, patternTokens, looksLiteral, estimateTokens, truncate,
  buildCommonArgs, defaultDenyGlobs, langToGlobs, resolveRg, runRg, consumeJsonRecord,
};
