/**
 * Incremental lexical symbol index for smartgrep v1.1.
 *
 * This is intentionally NOT a full-text index. It indexes definition-like
 * symbols only, which makes it small enough to build in one pass and cheap to
 * refresh by mtime. Correctness contract:
 *
 *   - the caller supplies the current file list from ripgrep (so new files are
 *     never invisible to the index);
 *   - every listed file is stat'ed; changed/new files are parsed, deleted files
 *     are pruned;
 *   - a build that times out, hits its file cap, or cannot read a file is NOT
 *     written and the caller falls back to normal search;
 *   - coverage is reported explicitly whenever an index is used.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

export const INDEX_VERSION = 2;
export const INDEX_RELATIVE_PATH = path.join('.smartgrep', 'index', 'symbols.json.gz');

export class IndexError extends Error {
  constructor(message, code = 'EINDEX') {
    super(message);
    this.name = 'IndexError';
    this.code = code;
    this.exitCode = 2;
  }
}

export function indexPath(root) {
  return path.join(root, INDEX_RELATIVE_PATH);
}

function normalizeRel(root, abs) {
  const rel = path.relative(root, abs);
  return rel.split(path.sep).join('/');
}

function pushSymbol(list, seen, name, kind, line, signature) {
  if (typeof name !== 'string') return;
  const cleaned = name.trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!cleaned || cleaned.length > 200) return;
  const key = `${kind}\u0000${cleaned}\u0000${line}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push({ name: cleaned, kind, line, sig: typeof signature === 'string' ? signature.trim().slice(0, 200) : '' });
}

/**
 * Extract definition-like symbols with per-language lexical patterns.
 * This is a heuristic, not a parser: false positives are possible, false
 * negatives are bounded by the explicit coverage report and the search fallback.
 */
export function extractSymbols(text, rel) {
  const symbols = [];
  const seen = new Set();
  const isMarkdown = /\.(md|mdx|markdown)$/i.test(rel);
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length && symbols.length < 500; i += 1) {
    const line = lines[i];
    if (!line || line.length > 4000) continue;
    let match;

    if (isMarkdown) {
      match = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
      if (match) pushSymbol(symbols, seen, match[1], 'heading', i + 1, line);
      continue;
    }

    // Comments are not definitions (C preprocessor macros are handled below).
    if (/^\s*(?:\/\/|\/\*|\*|#(?!\s*define\b))/.test(line)) continue;

    if ((match = /^\s*#define\s+([A-Za-z_]\w*)/.exec(line))) {
      pushSymbol(symbols, seen, match[1], 'macro', i + 1, line);
      continue;
    }
    if ((match = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line))) {
      pushSymbol(symbols, seen, match[1], 'function', i + 1, line);
      continue;
    }
    if ((match = /^\s*class\s+([A-Za-z_]\w*)\b/.exec(line))) {
      pushSymbol(symbols, seen, match[1], 'class', i + 1, line);
      continue;
    }
    if ((match = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)/.exec(line))) {
      pushSymbol(symbols, seen, match[1], 'function', i + 1, line);
      continue;
    }
    if ((match = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line))) {
      pushSymbol(symbols, seen, match[1], 'class', i + 1, line);
      continue;
    }
    if ((match = /^\s*(?:export\s+)?(?:declare\s+)?(interface|type|enum|namespace|module)\s+([A-Za-z_$][\w$]*)/.exec(line))) {
      pushSymbol(symbols, seen, match[2], match[1], i + 1, line);
      continue;
    }
    if ((match = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(line))) {
      pushSymbol(symbols, seen, match[1], 'variable', i + 1, line);
      continue;
    }
    if ((match = /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/.exec(line))) {
      pushSymbol(symbols, seen, match[1], 'function', i + 1, line);
      continue;
    }
    if ((match = /^\s*type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/.exec(line))) {
      pushSymbol(symbols, seen, match[1], match[2], i + 1, line);
      continue;
    }
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/.exec(line))) {
      pushSymbol(symbols, seen, match[1], 'function', i + 1, line);
      continue;
    }
    if ((match = /^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|mod|const|static|type)\s+([A-Za-z_]\w*)/.exec(line))) {
      pushSymbol(symbols, seen, match[2], match[1], i + 1, line);
      continue;
    }
    if ((match = /^\s*(?:template\s*<[^>]*>\s*)?(class|struct|enum|union)\s+([A-Za-z_]\w*)/.exec(line))) {
      pushSymbol(symbols, seen, match[2], match[1], i + 1, line);
      continue;
    }
    if ((match = /^\s*(?:public|private|protected|internal|static|final|abstract|synchronized|override|virtual|async)\b.*?\b([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*\{/.exec(line))) {
      pushSymbol(symbols, seen, match[1], 'method', i + 1, line);
      continue;
    }
    if ((match = /^\s*(?:[\w:<>,*&]+\s+)+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/.exec(line))) {
      pushSymbol(symbols, seen, match[1], 'function', i + 1, line);
      continue;
    }
    if ((match = /^\s*(?:function\s+)?([A-Za-z_]\w*)\s*\(\)\s*\{/.exec(line))) {
      pushSymbol(symbols, seen, match[1], 'function', i + 1, line);
    }
  }
  return symbols;
}

export function readIndex(root) {
  const file = indexPath(root);
  try {
    const raw = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
    const index = JSON.parse(raw);
    if (!index || index.version !== INDEX_VERSION || !index.files || typeof index.files !== 'object') {
      return { index: null, error: `unsupported or malformed index: ${file}`, path: file };
    }
    if (path.resolve(index.root) !== path.resolve(root)) {
      return { index: null, error: `index belongs to a different root: ${index.root}`, path: file };
    }
    return { index, error: null, path: file };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { index: null, error: null, path: file };
    return { index: null, error: `cannot read index ${file}: ${error.message}`, path: file };
  }
}

export function saveIndex(root, index) {
  const file = indexPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, zlib.gzipSync(Buffer.from(JSON.stringify(index), 'utf8')), { flag: 'wx' });
    try {
      fs.renameSync(tmp, file);
    } catch {
      // Windows does not always replace an existing destination with rename.
      fs.copyFileSync(tmp, file);
      fs.unlinkSync(tmp);
    }
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* best effort */ }
  }
  return file;
}

function statFile(abs) {
  try {
    const st = fs.statSync(abs);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

/**
 * Build/update an index from the CURRENT file list. Returns ok:false without an
 * index whenever coverage would be incomplete; callers must fall back to search.
 */
export function buildIndex({
  root,
  files,
  existing = null,
  maxFileSize = 512 * 1024,
  maxFiles = 20000,
  timeoutMs = 10000,
  force = false,
}) {
  const started = Date.now();
  const prev = existing && existing.version === INDEX_VERSION && path.resolve(existing.root) === path.resolve(root)
    ? existing
    : null;
  const nextFiles = {};
  const seen = new Set();
  const stats = {
    listed: files.length,
    indexed: 0,
    reused: 0,
    parsed: 0,
    skipped: 0,
    unreadable: 0,
    symbols: 0,
    bytes: 0,
  };

  for (const abs of files) {
    if (Date.now() - started > timeoutMs) {
      return { ok: false, reason: 'timeout', stats, partial: true };
    }
    let rel;
    try { rel = normalizeRel(root, abs); } catch { stats.skipped += 1; continue; }
    if (seen.has(rel)) continue;
    seen.add(rel);
    const st = statFile(abs);
    if (!st) { stats.skipped += 1; stats.unreadable += 1; continue; }
    if (maxFileSize > 0 && st.size > maxFileSize) { stats.skipped += 1; continue; }
    if (stats.indexed >= maxFiles) {
      return { ok: false, reason: 'file-cap', stats, partial: true };
    }

    const old = prev && prev.files ? prev.files[rel] : null;
    let symbols;
    let sha256 = old ? old.sha256 : null;
    if (!force && old && old.size === st.size && old.mtimeMs === st.mtimeMs && old.ctimeMs === st.ctimeMs && Array.isArray(old.symbols)) {
      symbols = old.symbols;
      stats.reused += 1;
    } else {
      let raw;
      try {
        raw = fs.readFileSync(abs);
      } catch {
        stats.skipped += 1;
        stats.unreadable += 1;
        continue;
      }
      if (raw.includes(0)) { stats.skipped += 1; continue; }
      const text = raw.toString('utf8');
      symbols = extractSymbols(text, rel);
      sha256 = crypto.createHash('sha256').update(raw).digest('hex');
      stats.parsed += 1;
      stats.bytes += st.size;
    }
    nextFiles[rel] = { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, sha256, symbols };
    stats.indexed += 1;
    stats.symbols += symbols.length;
  }

  if (stats.unreadable > 0) return { ok: false, reason: 'unreadable', stats, partial: true };

  const index = {
    version: INDEX_VERSION,
    root: path.resolve(root),
    updatedAt: new Date().toISOString(),
    files: nextFiles,
    stats,
    coverage: {
      complete: stats.unreadable === 0,
      skipped: stats.skipped,
      unreadable: stats.unreadable,
      maxFileSize,
      maxFiles,
      semantic: 'lexical-heuristic',
      verification: 'metadata',
      listed: stats.listed,
      indexed: stats.indexed,
    },
  };
  return { ok: true, index, stats, durationMs: Date.now() - started };
}

/** Verify freshness without reading file contents or writing the index. */
export function verifyIndex({ root, files, existing, maxFileSize = 512 * 1024, maxFiles = 20000, hash = false }) {
  if (!existing) return { fresh: false, reason: 'missing', newFiles: [], deletedFiles: [], changedFiles: [], unchangedFiles: 0, listed: files.length };
  const current = new Set();
  const newFiles = [];
  const changedFiles = [];
  let unchangedFiles = 0;
  let skipped = 0;
  for (const abs of files) {
    let rel;
    try { rel = normalizeRel(root, abs); } catch { skipped += 1; continue; }
    if (current.has(rel)) continue;
    current.add(rel);
    const st = statFile(abs);
    const old = existing.files[rel];
    if (!st) { skipped += 1; continue; }
    if (!old) { newFiles.push(rel); continue; }
    let changed = old.size !== st.size || old.mtimeMs !== st.mtimeMs || old.ctimeMs !== st.ctimeMs;
    if (!changed && hash) {
      try {
        const digest = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
        changed = digest !== old.sha256;
      } catch { changed = true; }
    }
    if (changed) changedFiles.push(rel);
    else unchangedFiles += 1;
  }
  const deletedFiles = Object.keys(existing.files).filter((rel) => !current.has(rel));
  const fresh = newFiles.length === 0 && deletedFiles.length === 0 && changedFiles.length === 0 && skipped === 0 && files.length <= maxFiles;
  return {
    fresh,
    reason: fresh ? 'fresh' : skipped ? 'unreadable' : files.length > maxFiles ? 'file-cap' : 'changed',
    newFiles,
    deletedFiles,
    changedFiles,
    unchangedFiles,
    skipped,
    listed: files.length,
    verification: hash ? 'sha256' : 'metadata',
  };
}

const KIND_PRIORITY = {
  function: 0, method: 1, class: 2, interface: 3, struct: 4, enum: 5, trait: 6,
  type: 7, namespace: 8, module: 9, macro: 10, variable: 11, const: 12, static: 13,
  heading: 14, mod: 15,
};

export function lookupSymbols(index, query, {
  regex = false,
  prefix = false,
  ignoreCase = false,
  kind = null,
  includeMatcher = null,
  limit = 50,
} = {}) {
  let re = null;
  if (regex) {
    try { re = new RegExp(query, ignoreCase ? 'i' : ''); } catch (error) {
      throw new IndexError(`invalid symbol regex: ${error.message}`, 'EINVALIDPATTERN');
    }
  }
  const kinds = kind ? new Set(String(kind).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) : null;
  const needle = ignoreCase ? query.toLowerCase() : query;
  const matches = [];
  for (const [rel, info] of Object.entries(index.files)) {
    if (includeMatcher && !includeMatcher(rel)) continue;
    for (const symbol of info.symbols || []) {
      if (kinds && !kinds.has(symbol.kind)) continue;
      const name = ignoreCase ? symbol.name.toLowerCase() : symbol.name;
      const hit = re ? re.test(symbol.name) : prefix ? name.startsWith(needle) : name === needle;
      if (!hit) continue;
      matches.push({
        name: symbol.name,
        kind: symbol.kind,
        line: symbol.line,
        sig: symbol.sig || '',
        path: path.join(index.root, ...rel.split('/')),
        rel,
      });
      if (matches.length >= 5000) break;
    }
    if (matches.length >= 5000) break;
  }
  matches.sort((a, b) => (KIND_PRIORITY[a.kind] ?? 99) - (KIND_PRIORITY[b.kind] ?? 99)
    || a.rel.split('/').length - b.rel.split('/').length
    || a.rel.localeCompare(b.rel)
    || a.line - b.line);
  return matches.slice(0, limit);
}

export function summarizeIndex(index) {
  if (!index) return null;
  const files = Object.keys(index.files).length;
  let symbols = 0;
  for (const info of Object.values(index.files)) symbols += (info.symbols || []).length;
  return {
    version: index.version,
    root: index.root,
    updatedAt: index.updatedAt,
    files,
    symbols,
    bytes: index.stats ? index.stats.bytes : null,
    coverage: index.coverage || null,
  };
}
