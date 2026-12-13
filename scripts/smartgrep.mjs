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

const VERSION = '0.1.0';
const IS_WIN = process.platform === 'win32';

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

function normalizeSlashes(p) { return p.replace(/\\/g, '/'); }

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

/** Locate a ripgrep binary without requiring the caller to install one. */
function resolveRg() {
  if (rgCache) return rgCache;

  const cacheFile = path.join(os.tmpdir(), 'smartgrep', 'rg-cache.json');
  let cached = null;
  try { cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* no cache */ }

  const accept = (hit, source) => {
    rgCache = hit;
    if (source !== 'cache') {
      try {
        ensureDir(path.dirname(cacheFile));
        fs.writeFileSync(cacheFile, `${JSON.stringify(hit)}\n`);
      } catch { /* best effort */ }
    }
    return hit;
  };

  if (process.env.SMARTGREP_RG) {
    const hit = tryRgCandidate(process.env.SMARTGREP_RG);
    if (hit) return accept(hit, 'env');
  }
  if (cached && cached.bin) {
    try {
      if (fs.statSync(cached.bin).isFile()) return accept({ bin: cached.bin, version: cached.version || 'ripgrep' }, 'cache');
    } catch { /* stale */ }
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
  } = opts;

  return new Promise((resolve) => {
    const rg = resolveRg();
    const started = nowMs();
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
    let killed = false;
    let killReason = null;
    let settled = false;

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Only flush a trailing partial record when the run ended normally; after
      // a budget kill `pending` still holds unprocessed bulk data, and parsing
      // it as one record would add bogus candidates past the cap.
      if (pending && onLine && !collect && !killed) {
        try { onLine(pending); } catch { /* ignore */ }
      }
      pending = '';
      resolve({ code: code == null ? -1 : code, signal: signal || null, stdout, stderr, bytes, ms: nowMs() - started, killed, killReason });
    };

    const stop = (reason) => {
      if (killed) return;
      killed = true;
      killReason = reason;
      try { child.kill(); } catch { /* ignore */ }
    };

    const timer = setTimeout(() => stop('deadline'), Math.max(150, timeoutMs));

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled || killed) return;
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (collect) {
        if (bytes > maxStdoutBytes) { stop('byte-budget'); return; }
        stdout += chunk;
        return;
      }
      pending += chunk;
      if (pending.length > 32 * 1024 * 1024) { stop('byte-budget'); return; }
      let idx;
      while ((idx = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, idx);
        pending = pending.slice(idx + 1);
        if (onLine) {
          try { onLine(line); } catch (error) { debug('onLine threw', String(error)); }
        }
        if (shouldStop && shouldStop()) { stop('result-budget'); return; }
        if (bytes > maxStdoutBytes) { stop('byte-budget'); return; }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 32 * 1024) stderr += chunk.slice(0, 32 * 1024 - stderr.length);
    });
    child.on('error', (error) => {
      stderr += `\nspawn error: ${error && error.message ? error.message : String(error)}`;
      finish(-1, null);
    });
    child.on('close', (code, signal) => finish(code, signal));

    const onSigint = () => { try { child.kill(); } catch { /* ignore */ } };
    process.once('SIGINT', onSigint);
    child.on('close', () => process.removeListener('SIGINT', onSigint));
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
  return uniq(source.split(/[^A-Za-z0-9_$-]+/).filter((t) => t.length >= 2)).slice(0, 8);
}

function parseExcludeFile(root) {
  const out = [];
  try {
    const text = fs.readFileSync(path.join(root, '.smartgrep', 'ignore'), 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      out.push(line.startsWith('!') ? line : `!${line}`);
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

  // If the caller explicitly targets a normally-denied directory (e.g. the
  // grep tool's own node_modules package), honour that intent instead of
  // silently returning nothing.
  const pathParts = normalizeSlashes(opts.root || opts.path).split('/').map((part) => part.toLowerCase());
  const globs = [];
  if (!opts.all) {
    for (const glob of defaultDenyGlobs()) {
      const dirMatch = glob.match(/^!\*\*\/([^/]+)\/\*\*$/);
      if (dirMatch && pathParts.includes(dirMatch[1].toLowerCase())) continue;
      globs.push(glob);
    }
  }
  for (const exclude of opts.excludes || []) {
    const norm = normalizeUserGlob(exclude);
    if (norm) globs.push(norm.startsWith('!') ? norm : `!${norm}`);
  }
  globs.push(...parseExcludeFile(opts.root || opts.path));
  for (const include of opts.includes || []) globs.push(include);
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

function scoreFile(entry, opts, tokens) {
  const rel = entry.rel;
  const normRel = normalizeSlashes(rel);
  const base = path.basename(rel).toLowerCase();
  const ext = extOf(rel);
  let score = Math.min(entry.count, 5) * 4;

  for (const token of tokens) {
    const t = token.toLowerCase();
    if (t.length < 2) continue;
    if (base.includes(t)) score += 45;
    else if (normRel.toLowerCase().includes(t)) score += 16;
  }

  if (CODE_EXT.has(ext)) score += 12;
  else if (DOC_EXT.has(ext)) score += 7;
  else if (CONFIG_EXT.has(ext)) score += 4;
  else if (ext) score += 2;

  if (TEST_PATH_RE.test(normRel)) score -= 18;
  if (GENERATED_PATH_RE.test(normRel)) score -= 30;
  if (base.endsWith('.min.js') || base.endsWith('.min.css')) score -= 50;

  const depth = normRel.split('/').length - 1;
  score -= Math.max(0, depth - 2) * 2;
  if (normRel.startsWith('.')) score -= 25;

  if (entry.size != null) {
    if (entry.size > 512 * 1024) score -= 5;
    if (entry.size < 256) score -= 3;
  }
  if (entry.mtime != null) {
    const days = (Date.now() - entry.mtime) / 86400000;
    if (days <= 7) score += 8;
    else if (days <= 30) score += 3;
  }
  if (entry.defHits) score += Math.min(entry.defHits, 5) * 10;
  return Math.round(score);
}

function rankCandidates(candidates, opts, tokens, statLimit = 250) {
  const sorted = candidates.slice();
  for (const entry of sorted.slice(0, statLimit)) {
    try {
      const st = fs.statSync(entry.abs);
      entry.size = st.size;
      entry.mtime = st.mtimeMs;
    } catch { /* ranking can live without it */ }
  }
  for (const entry of sorted) entry.score = scoreFile(entry, opts, tokens);
  sorted.sort((a, b) => (b.score - a.score)
    || (a.rel.split('/').length - b.rel.split('/').length)
    || a.rel.localeCompare(b.rel));
  return sorted;
}

const DEF_RE_CACHE = new Map();

function definitionRegex(token) {
  let cached = DEF_RE_CACHE.get(token);
  if (cached) return cached;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const kw = DEF_KEYWORDS.join('|');
  cached = new RegExp(
    `(?:^|[^\\w$])(?:${kw})\\s+${escaped}\\b`
    + `|(?:^|[^\\w$])${escaped}\\s*(?::=|=(?!=))\\s*(?:async\\s+)?(?:function|class|\\(|\\[|\\{|<)?`,
    'i',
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
  if (/regex parse error|error parsing glob|unrecognized flag|invalid value|Compiled regex exceeds|error: unexpected argument/i.test(stderr)) {
    return new CliError(`ripgrep rejected the search: ${truncate(stderr.split('\n')[0], 400)}`, 'EINVALIDPATTERN', 2);
  }
  if (run.spawnError) return new CliError(`could not start ripgrep: ${stderr || String(run.spawnError)}`, 'ERUNFAILED', 3);
  return null;
}

function newEntry(absPath, root) {
  return { abs: absPath, rel: relTo(root, absPath), count: 0, defHits: 0, lines: [] };
}

/** Parse one `rg --json` NDJSON record into the collector. */
function consumeJsonRecord(line, map, root, perFileLimit) {
  if (!line || line[0] !== '{') return;
  let record;
  try { record = JSON.parse(line); } catch { return; }
  const type = record && record.type;
  if (type !== 'match' && type !== 'context') return;
  const data = record.data;
  if (!data) return;
  const fileText = data.path && data.path.text;
  const lineText = data.lines && data.lines.text;
  if (typeof fileText !== 'string' || typeof lineText !== 'string') return;
  const abs = path.isAbsolute(fileText) ? fileText : path.resolve(root, fileText);
  let entry = map.get(abs);
  if (!entry) { entry = newEntry(abs, root); map.set(abs, entry); }
  if (type === 'context') {
    if (entry.lines.length < perFileLimit * 3) entry.lines.push({ n: data.line_number, text: lineText.replace(/\r?\n$/, ''), context: true });
    return;
  }
  if (entry.count >= perFileLimit) return;
  entry.count += 1;
  entry.lines.push({ n: data.line_number, text: lineText.replace(/\r?\n$/, ''), context: false });
}

/**
 * Parse the plain `--heading -n` stream. Chosen over `--json` because it is
 * ~2.4x smaller on the wire and ~18x cheaper to parse per record, and because
 * `--max-columns` really truncates here (it does not apply to the JSON
 * printer), which keeps a single minified/base64 line from consuming the whole
 * byte budget.
 *
 * Layout: a file path on its own line, then `N:text` (match) and `N-text`
 * (context) rows until a blank line. Match rows are recognised by their
 * numeric prefix; Windows drive letters are in path rows, never in text rows.
 */
function makePlainStreamParser(map, root, perFileLimit, fallbackAbs = null) {
  let current = null;
  const getEntry = (abs) => {
    let entry = map.get(abs);
    if (!entry) { entry = newEntry(abs, root); map.set(abs, entry); }
    return entry;
  };
  return (rawLine) => {
    // CRLF sources leave a trailing CR on the printed line; without stripping it
    // a match row fails the numeric-prefix test and is mistaken for a path.
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') { current = null; return; }
    const prefix = /^(\d+)([:-])(.*)$/.exec(line);
    if (prefix) {
      // ripgrep omits the file heading when exactly one file is searched; the
      // caller supplies that file as a fallback so single-file searches parse.
      if (!current) {
        if (!fallbackAbs) return;
        current = getEntry(fallbackAbs);
      }
      const n = Number(prefix[1]);
      const isContext = prefix[2] === '-';
      const text = prefix[3];
      if (isContext) {
        if (current.lines.length < perFileLimit * 3 + 4) current.lines.push({ n, text, context: true });
      } else if (current.count < perFileLimit) {
        current.count += 1;
        current.lines.push({ n, text, context: false });
      }
      return;
    }
    // Anything else is a file heading (ripgrep prints it once per file).
    const abs = path.isAbsolute(line) ? line : path.resolve(root, line);
    current = getEntry(abs);
  };
}

async function streamSearch(opts, limits) {
  const tokens = patternTokens(opts.pattern, opts.literal);
  const map = new Map();
  const contextLines = opts.context != null ? opts.context : (opts.mode === 'context' ? 3 : 0);
  const cwd = opts.root;

  // Cheapest possible pass: path + count per file, no content envelope.
  if ((opts.mode === 'files' || opts.mode === 'count') && !opts.multiline && !opts.pathIsFile) {
    // Cheapest possible pass: path + count per file, no content envelope.
    const args = [
      ...buildCommonArgs(opts),
      '-c', '-m', '5', '--no-heading',
      ...patternArgs(opts),
      '--', opts.searchTarget,
    ];
    const run = await runRg(args, {
      timeoutMs: opts.timeoutMs,
      maxStdoutBytes: Math.min(limits.bytes, 8 * 1024 * 1024),
      cwd,
      collect: false,
      onLine: (line) => {
        if (!line) return;
        const idx = line.lastIndexOf(':');
        if (idx <= 0) return;
        const countText = line.slice(idx + 1);
        if (!/^\d+$/.test(countText)) return;
        let file = line.slice(0, idx);
        if (file.startsWith('./')) file = file.slice(2);
        const abs = path.isAbsolute(file) ? file : path.resolve(cwd, file);
        const count = Number(countText) || 0;
        if (count <= 0) return;
        const prev = map.get(abs);
        if (!prev) map.set(abs, { ...newEntry(abs, cwd), count, countCapped: count >= 5 });
        else if (prev.count < count) { prev.count = count; prev.countCapped = count >= 5; }
      },
      shouldStop: () => map.size >= limits.candidateFiles,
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
      '--json', '-n', '-m', String(Math.max(1, opts.maxPerFile)), '-C', String(contextLines),
      '--max-columns', String(clamp(opts.maxLine + 100, 120, 8000)), '--max-columns-preview',
      ...patternArgs(opts),
      '--', opts.searchTarget,
    ]
    : [
      ...buildCommonArgs(opts),
      '--heading', '-n', '-m', String(Math.max(1, opts.maxPerFile)), '-C', String(contextLines),
      '--max-columns', String(clamp(opts.maxLine + 100, 120, 8000)), '--max-columns-preview',
      '--color', 'never',
      ...patternArgs(opts),
      '--', opts.searchTarget,
    ];
  const onLine = useJson
    ? (line) => consumeJsonRecord(line, map, cwd, opts.maxPerFile)
    : makePlainStreamParser(map, cwd, opts.maxPerFile);
  const run = await runRg(args, {
    timeoutMs: opts.timeoutMs,
    maxStdoutBytes: limits.bytes,
    cwd,
    collect: false,
    onLine,
    shouldStop: () => {
      let records = 0;
      for (const entry of map.values()) records += entry.lines.length;
      return map.size >= limits.candidateFiles || records >= limits.records;
    },
  });
  const error = failedRunToError(run);
  if (error) throw error;
  for (const entry of map.values()) entry.countCapped = entry.count >= opts.maxPerFile;
  return { map, tokens, run, contextLines };
}

/** Fetch surrounding context for a very small result set (one extra pass). */
async function expandContext(opts, ranked, tokens) {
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
  const run = await runRg(args, {
    timeoutMs: 4000,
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
  if (summary.errors) bits.push(`${summary.errors} unreadable path${summary.errors === 1 ? '' : 's'} skipped`);
  return `smartgrep: ${parts.join(' / ')} · ${bits.join(' · ')}`;
}

function renderText(result) {
  const { opts, files, summary, hints } = result;
  const lines = [renderHeader(opts, summary)];
  for (const file of files) {
    let head = file.rel;
    if (opts.mode !== 'files') head += `  ×${file.count}${file.countCapped ? '+' : ''}`;
    if (file.defHits) head += `  [${file.defHits} def]`;
    lines.push(head);
    if (opts.mode === 'files' || opts.mode === 'count' || !file.lines || !file.lines.length) continue;
    for (const line of file.lines) {
      lines.push(`  ${line.n}${line.context ? '-' : ':'} ${truncate(line.text, opts.maxLine)}`);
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

const VERBS = new Set(['search', 'files', 'sym', 'index', 'doctor', 'help', 'version']);

const USAGE = `smartgrep ${VERSION} — agent-first code search over ripgrep

USAGE
  smartgrep search <pattern> [options]     # content search (default verb)
  smartgrep files  <query>   [options]     # find files by path/name
  smartgrep sym    <symbol>  [options]     # find definitions of a symbol
  smartgrep doctor                          # environment + workspace diagnostics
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
      --budget <tokens>     approximate token budget for output (default 6000)
      --timeout <ms>        wall-clock budget (default 10000, max 120000)
      --thorough            larger caps + 25s budget (completeness over latency)
      --full-scan           do not cap file size (implies --thorough caps)
      --adaptive-context    one extra pass to add context when hits are few
      --all                 search binary-ish extensions too (disables deny list)
      --hidden              include hidden files/dirs
      --no-ignore           ignore .gitignore/.ignore rules
  -F, --literal             treat pattern as a literal string (auto for plain text)
  -i, --ignore-case         case-insensitive
  -w, --word                word-boundary match
  -U, --multiline           multiline search (pattern may span lines)
      --sort <s>            score | count | mtime | path   (default score)
      --json                machine-readable result
      --stats               append timing/scan stats (text mode)
      --quiet               suppress hints
  -h, --help                show this help

FILES OPTIONS
      --path, --include, --exclude, --max <n> (default 50)
      --sort <mtime|path|size>   (default relevance + recency)
      --regex | --glob      treat query as regex / glob instead of substring
      --case-sensitive      case-sensitive substring match
      --json

SYM OPTIONS
      --path, --lang <l>, --max <n>, --regex, --kind <k>, --json

ENVIRONMENT
  SMARTGREP_RG=/path/to/rg   override the ripgrep binary
  SMARTGREP_DEBUG=1          print spawned argv to stderr

EXIT CODES
  0 ok (including "no matches" and partial results — inspect the output)
  2 bad arguments / invalid pattern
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
    const val = () => { const r = takeValue(argv, i, flag); i = r.next; return r.value; };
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
      case '--thorough': opts.thorough = true; break;
      case '--full-scan': opts.fullScan = true; break;
      case '--adaptive-context': opts.adaptiveContext = true; break;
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
    opts.fullScan = true;
  }
  if (!opts.pattern && positional.length) opts.pattern = positional.shift();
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

  const { map, tokens, run, contextLines } = await streamSearch(opts, limits);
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
        : 'candidate budget reached (pattern matched many files)';
  }

  if (run.code !== 0 && run.code !== 1) {
    // exit 2: at least one path could not be read; stdout still contains every
    // match ripgrep found. Report it, do not discard the result.
    ranked.errors = (ranked.errors || 0) + 1;
  }

  if (opts.adaptiveContext && !opts.context && ranked.length > 0 && ranked.length <= 4 && !partial) {
    await expandContext(opts, ranked, tokens);
    for (const entry of ranked) entry.score = scoreFile(entry, opts, tokens);
    ranked.sort((a, b) => (b.score - a.score) || a.rel.localeCompare(b.rel));
  }

  // Explicit sorts.
  if (opts.sort === 'count') ranked.sort((a, b) => (b.count - a.count) || a.rel.localeCompare(b.rel));
  else if (opts.sort === 'path') ranked.sort((a, b) => a.rel.localeCompare(b.rel));
  else if (opts.sort === 'mtime') ranked.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));

  const totalMatches = ranked.reduce((sum, f) => sum + f.count, 0);
  const countsCapped = ranked.some((f) => f.countCapped);

  // Fit the ranked list into the token budget.
  const shown = [];
  const hints = [];
  let approxTokens = 0;
  for (const entry of ranked) {
    if (shown.length >= opts.maxFiles) break;
    const linesCost = (entry.lines || [])
      .map((line) => `${line.n}${line.context ? '-' : ':'} ${truncate(line.text, opts.maxLine)}`)
      .join('\n');
    const cost = estimateTokens(`${entry.rel}×${entry.count} ${linesCost}`);
    if (shown.length > 0 && approxTokens + cost > opts.budget) {
      hints.push(`output budget (${opts.budget} tokens) reached: ${ranked.length - shown.length} files omitted — narrow with --path/--include or raise --budget`);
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
    errors: ranked.errors || 0,
    readBytes: run.bytes,
    candidates: candidates.length,
    contextLines,
    omittedFiles: ranked.length - shown.length,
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
      pass: {
        candidates: summary.candidates,
        readBytes: summary.readBytes,
        contextLines: summary.contextLines,
      },
      counts: { files: summary.totalFiles, matches: summary.totalMatches, countsCapped: summary.countsCapped },
      files: shown.map((entry) => ({
        path: entry.abs,
        rel: normalizeSlashes(entry.rel),
        count: entry.count,
        score: entry.score,
        defHits: entry.defHits || 0,
        size: entry.size ?? null,
        mtime: entry.mtime ? Math.round(entry.mtime) : null,
        lines: (entry.lines || []).map((line) => ({
          n: line.n,
          text: truncate(line.text, opts.maxLine),
          context: !!line.context,
        })),
      })),
      omitted: { files: summary.omittedFiles, matches: summary.omittedMatches },
      errors: summary.errors,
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
      errors: summary.errors,
      partial: summary.partial,
    })}`;
  }
  return text;
}

// ---------------------------------------------------------------------------
// files verb — path/name search
// ---------------------------------------------------------------------------

async function filesVerb(opts) {
  const query = opts.pattern;
  if (!query) throw new CliError('missing query (smartgrep files <query>)', 'EBADARG');
  prepareTarget(opts);
  const started = nowMs();
  const args = [...buildCommonArgs(opts), '--files', '--', opts.searchTarget];
  const run = await runRg(args, {
    timeoutMs: Math.max(opts.timeoutMs, 15000),
    maxStdoutBytes: 16 * 1024 * 1024,
    cwd: opts.root,
  });
  if (run.spawnError) throw new CliError(`could not start ripgrep: ${run.stderr}`, 'ERUNFAILED', 3);
  const paths = run.stdout.split('\n').filter(Boolean);

  const caseSensitive = opts.caseSensitive;
  let filter;
  if (opts.globQuery) {
    const glob = opts.globQuery.replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '.');
    filter = (p) => new RegExp(`(^|/)${glob}($|/|\\.)`, 'i').test(p);
  } else if (opts.regex) {
    let re;
    try { re = new RegExp(query, caseSensitive ? '' : 'i'); } catch (error) {
      throw new CliError(`invalid --regex: ${error.message}`, 'EINVALIDPATTERN');
    }
    filter = (p) => re.test(p);
  } else {
    const terms = query.split(/\s+/).filter(Boolean);
    filter = (p) => {
      const hay = caseSensitive ? p : p.toLowerCase();
      return terms.every((term) => hay.includes(caseSensitive ? term : term.toLowerCase()));
    };
  }

  const max = opts.max || 50;
  const hits = [];
  for (const rel of paths) {
    const display = relTo(opts.root, path.resolve(opts.root, rel));
    const normalized = normalizeSlashes(display);
    if (!filter(normalized)) continue;
    const base = globBaseName(normalized).toLowerCase();
    const queryLower = query.toLowerCase();
    let score = 0;
    if (base === queryLower || base.startsWith(`${queryLower}.`)) score += 100;
    else if (base.includes(queryLower)) score += 60;
    else if (normalized.toLowerCase().includes(queryLower)) score += 20;
    score -= (normalized.split('/').length - 1) * 2;
    let size = null;
    let mtime = null;
    if (hits.length < 500) {
      try { const st = fs.statSync(path.resolve(opts.root, rel)); size = st.size; mtime = st.mtimeMs; } catch { /* ignore */ }
    }
    if (mtime) score += Math.max(0, 30 - Math.floor((Date.now() - mtime) / 86400000));
    hits.push({ rel: normalized, abs: path.resolve(opts.root, rel), score, size, mtime });
    if (hits.length > 20000) break;
  }

  if (opts.sort === 'mtime') hits.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  else if (opts.sort === 'size') hits.sort((a, b) => (b.size || 0) - (a.size || 0));
  else if (opts.sort === 'path') hits.sort((a, b) => a.rel.localeCompare(b.rel));
  else hits.sort((a, b) => (b.score - a.score) || a.rel.localeCompare(b.rel));

  const shown = hits.slice(0, max);
  const elapsedMs = nowMs() - started;

  if (opts.json) {
    return {
      ok: true,
      version: VERSION,
      verb: 'files',
      query: { query, path: opts.path, regex: !!opts.regex, glob: opts.globQuery || null },
      elapsedMs,
      counts: { matched: hits.length, shown: shown.length },
      files: shown.map((f) => ({ path: f.abs, rel: f.rel, score: f.score, size: f.size, mtime: f.mtime ? Math.round(f.mtime) : null })),
      truncated: hits.length > shown.length,
    };
  }
  const header = `smartgrep: ${hits.length} matching paths · ${(elapsedMs / 1000).toFixed(2)}s${hits.length > shown.length ? ` · ${shown.length} shown` : ''}`;
  return [header, ...shown.map((f) => f.rel), hits.length > shown.length ? `… ${hits.length - shown.length} more (raise --max)` : '']
    .filter(Boolean).join('\n');
}

// ---------------------------------------------------------------------------
// sym verb — definition lookup
// ---------------------------------------------------------------------------

async function symVerb(opts) {
  const symbol = opts.pattern;
  if (!symbol) throw new CliError('missing symbol (smartgrep sym <symbol>)', 'EBADARG');
  const langGlobs = opts.lang ? langToGlobs(opts.lang) : null;
  if (opts.lang && !langGlobs) throw new CliError(`unknown --lang "${opts.lang}"`, 'EBADARG');
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = opts.regex ? symbol : `\\b${escaped}\\b`;
  const searchOpts = {
    ...opts,
    verb: 'search',
    pattern,
    includes: [...(opts.includes || []), ...(langGlobs || codeExtGlobs())],
    mode: 'auto',
    context: opts.context != null ? opts.context : 0,
    maxPerFile: Math.min(opts.maxPerFile, 3),
    budget: Math.min(opts.budget, 4000),
  };
  if (opts.regex) searchOpts.literal = false;
  const result = await searchVerb(searchOpts);
  if (opts.json) return result;
  return `symbol: ${symbol}\n${result}`;
}

// ---------------------------------------------------------------------------
// doctor verb
// ---------------------------------------------------------------------------

async function doctorVerb(opts) {
  const lines = [];
  lines.push(`smartgrep ${VERSION} · node ${process.version} · ${os.platform()} ${os.arch()} · ${os.cpus().length} cpus`);
  try {
    const rg = resolveRg();
    lines.push(`ripgrep: ${rg.version} @ ${rg.bin}`);
  } catch (error) {
    lines.push(`ripgrep: NOT FOUND — ${error.message}`);
  }
  const cwd = process.cwd();
  lines.push(`cwd: ${cwd}`);
  const marker = hasProjectMarker(cwd);
  lines.push(`workspace kind: ${marker ? `project (marker: ${marker})` : 'meta workspace (many sub-projects; pass --path <subdir> for speed)'}`);

  const started = nowMs();
  const listingArgs = [...buildCommonArgs({ ...opts, root: cwd, includes: [], excludes: [] }), '--files', '--', cwd];
  const run = await runRg(listingArgs, { timeoutMs: 20000, maxStdoutBytes: 24 * 1024 * 1024, cwd });
  const listingMs = nowMs() - started;
  const paths = run.stdout.split('\n').filter(Boolean);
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
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// index verb (config introspection; a content index is deliberately NOT built)
// ---------------------------------------------------------------------------

function indexVerb(opts, sub) {
  const root = opts.path;
  const ignoreFile = path.join(root, '.smartgrep', 'ignore');
  const report = {
    version: VERSION,
    root,
    projectMarker: hasProjectMarker(root),
    strategy: 'single streamed ripgrep pass, killed at candidate/byte/time budget, ranked, then token-budgeted',
    searchLimits: DEFAULT_LIMITS,
    thoroughLimits: THOROUGH_LIMITS,
    defaultDeny: { dirs: NOISE_DIRS.length, extensions: BINARY_EXT.length, lockfiles: LOCKFILES.length },
    ignoreFile: fs.existsSync(ignoreFile) ? ignoreFile : null,
    note: 'smartgrep ranks + budgets instead of maintaining a content index: an index needs a lifecycle, costs a full read to build, and fails silently when stale. See docs/DESIGN.md for the index trade-off analysis.',
  };
  if (sub === 'build') {
    ensureDir(path.join(root, '.smartgrep'));
    const target = path.join(root, '.smartgrep', 'config.json');
    fs.writeFileSync(target, `${JSON.stringify({ version: VERSION, createdAt: new Date().toISOString() }, null, 2)}\n`);
    report.wrote = target;
  }
  if (opts.json) return report;
  return Object.entries(report).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join('\n');
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.version || opts.verb === 'version') return `${VERSION}\n`;
  if (opts.help || opts.verb === 'help' || argv.length === 0) return USAGE;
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
    process.exitCode = 0;
  })
  .catch((error) => {
    const exitCode = error && error.exitCode ? error.exitCode : 2;
    const payload = {
      ok: false,
      error: { code: (error && error.code) || 'EUNKNOWN', message: (error && error.message) || String(error) },
      hint: error && error.code === 'EINVALIDPATTERN' ? 'fix the pattern, or pass -F/--literal for plain text' : undefined,
    };
    if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else process.stderr.write(`smartgrep: ${payload.error.message}\n${process.env.SMARTGREP_DEBUG && error && error.stack ? error.stack + '\n' : ''}`);
    process.exitCode = exitCode;
  });

export {
  parseArgs, scoreFile, patternTokens, looksLiteral, estimateTokens, truncate,
  buildCommonArgs, defaultDenyGlobs, langToGlobs, resolveRg, runRg, consumeJsonRecord,
};
