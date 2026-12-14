/**
 * Workspace configuration for smartgrep.
 *
 * Config is deliberately small and strict: unknown keys are ignored with a
 * warning, invalid values fail loudly (EBADCONFIG) instead of silently changing
 * search semantics. CLI flags always win over config.
 */

import fs from 'node:fs';
import path from 'node:path';

export const CONFIG_VERSION = 1;

export const DEFAULT_CONFIG = Object.freeze({
  search: Object.freeze({
    maxFileSize: 2 * 1024 * 1024,
    timeoutMs: 10000,
    maxFiles: 30,
    maxCandidates: 300,
    budget: 6000,
    testPenalty: 18,
  }),
  index: Object.freeze({
    enabled: true,
    maxFileSize: 512 * 1024,
    maxFiles: 20000,
  }),
  include: Object.freeze([]),
  exclude: Object.freeze([]),
});

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
    this.code = 'EBADCONFIG';
    this.exitCode = 2;
  }
}

export function configPath(root) {
  return path.join(root, '.smartgrep', 'config.json');
}

export function ignorePath(root) {
  return path.join(root, '.smartgrep', 'ignore');
}

function parseSizeValue(value, name) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*([kmgt]?)b?$/i);
    if (match) {
      const mult = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }[match[2].toLowerCase()];
      return Math.round(Number(match[1]) * mult);
    }
  }
  throw new ConfigError(`${name} must be a byte count or a size such as "2M"`);
}

function intInRange(value, name, lo, hi) {
  if (!Number.isInteger(value) || value < lo || value > hi) {
    throw new ConfigError(`${name} must be an integer between ${lo} and ${hi}`);
  }
  return value;
}

function stringArray(value, name) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new ConfigError(`${name} must be an array of non-empty strings`);
  }
  return value.slice();
}

function validateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('config root must be a JSON object');
  }
  const warnings = [];
  const allowedTop = new Set(['version', 'search', 'index', 'include', 'exclude']);
  for (const key of Object.keys(raw)) {
    if (!allowedTop.has(key)) warnings.push(`unknown top-level key "${key}" ignored`);
  }

  const search = { ...DEFAULT_CONFIG.search };
  if (raw.search !== undefined) {
    if (!raw.search || typeof raw.search !== 'object' || Array.isArray(raw.search)) {
      throw new ConfigError('search must be a JSON object');
    }
    for (const key of Object.keys(raw.search)) {
      if (!(key in search)) warnings.push(`unknown search key "${key}" ignored`);
    }
    if (raw.search.maxFileSize !== undefined) search.maxFileSize = parseSizeValue(raw.search.maxFileSize, 'search.maxFileSize');
    if (raw.search.timeoutMs !== undefined) search.timeoutMs = intInRange(raw.search.timeoutMs, 'search.timeoutMs', 1000, 120000);
    if (raw.search.maxFiles !== undefined) search.maxFiles = intInRange(raw.search.maxFiles, 'search.maxFiles', 1, 500);
    if (raw.search.maxCandidates !== undefined) search.maxCandidates = intInRange(raw.search.maxCandidates, 'search.maxCandidates', 1, 5000);
    if (raw.search.budget !== undefined) search.budget = intInRange(raw.search.budget, 'search.budget', 200, 200000);
    if (raw.search.testPenalty !== undefined) search.testPenalty = intInRange(raw.search.testPenalty, 'search.testPenalty', 0, 100);
  }
  if (search.maxFileSize < 0) throw new ConfigError('search.maxFileSize must be >= 0 (0 disables the cap)');

  const index = { ...DEFAULT_CONFIG.index };
  if (raw.index !== undefined) {
    if (!raw.index || typeof raw.index !== 'object' || Array.isArray(raw.index)) {
      throw new ConfigError('index must be a JSON object');
    }
    for (const key of Object.keys(raw.index)) {
      if (!(key in index)) warnings.push(`unknown index key "${key}" ignored`);
    }
    if (raw.index.enabled !== undefined) {
      if (typeof raw.index.enabled !== 'boolean') throw new ConfigError('index.enabled must be a boolean');
      index.enabled = raw.index.enabled;
    }
    if (raw.index.maxFileSize !== undefined) index.maxFileSize = parseSizeValue(raw.index.maxFileSize, 'index.maxFileSize');
    if (raw.index.maxFiles !== undefined) index.maxFiles = intInRange(raw.index.maxFiles, 'index.maxFiles', 1, 200000);
  }
  if (index.maxFileSize < 0) throw new ConfigError('index.maxFileSize must be >= 0 (0 disables the cap)');

  return {
    version: CONFIG_VERSION,
    search,
    index,
    include: raw.include === undefined ? [] : stringArray(raw.include, 'include'),
    exclude: raw.exclude === undefined ? [] : stringArray(raw.exclude, 'exclude'),
    warnings,
  };
}

/** Load <root>/.smartgrep/config.json, or return defaults when absent. */
export function loadWorkspaceConfig(root) {
  const file = configPath(root);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { path: null, exists: false, root: path.resolve(root), config: validateConfig({}), warnings: [] };
    }
    throw new ConfigError(`cannot parse ${file}: ${error.message}`);
  }
  const config = validateConfig(raw);
  return { path: file, exists: true, root: path.resolve(root), config, warnings: config.warnings };
}

const DISCOVERY_MARKERS = [
  '.git', 'package.json', 'pyproject.toml', 'setup.py', 'requirements.txt',
  'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'CMakeLists.txt', 'Makefile', 'composer.json', 'Gemfile', 'mix.exs',
  'pubspec.yaml', 'deno.json', 'dune-project',
];

/**
 * Use the requested directory's config when present; otherwise inherit from
 * the nearest ancestor project root. This keeps nested `--path` invocations
 * consistent without making every subdirectory repeat the same config.
 */
export function discoverWorkspaceConfig(startRoot) {
  const origin = path.resolve(startRoot);
  let dir = origin;
  for (let depth = 0; depth < 64; depth += 1) {
    const direct = loadWorkspaceConfig(dir);
    if (direct.exists) return direct;
    if (DISCOVERY_MARKERS.some((marker) => fs.existsSync(path.join(dir, marker)))) {
      return direct; // nearest project root, even when it has no config
    }
    const parent = path.dirname(dir);
    if (parent === dir) return loadWorkspaceConfig(origin);
    dir = parent;
  }
  return loadWorkspaceConfig(origin);
}

/** Apply config defaults without overwriting explicit CLI flags. */
export function applyWorkspaceConfig(opts, loaded) {
  const config = loaded.config;
  const explicit = opts.explicit || new Set();
  if (!explicit.has('--max-file-size') && !opts.fullScan) opts.maxFileSize = config.search.maxFileSize;
  if (!explicit.has('--timeout') && !opts.thorough && !opts.fullScan) opts.timeoutMs = config.search.timeoutMs;
  if (!explicit.has('--max-files')) opts.maxFiles = config.search.maxFiles;
  if (!explicit.has('--max-candidates')) opts.maxCandidates = config.search.maxCandidates;
  if (!explicit.has('--budget')) opts.budget = config.search.budget;
  if (!explicit.has('--include-tests')) opts.testPenalty = config.search.testPenalty;
  if (!explicit.has('--include')) opts.includes = [...config.include, ...opts.includes];
  opts.excludes = [...config.exclude, ...opts.excludes];
  opts.indexConfig = config.index;
  opts.configRoot = loaded.root;
  opts.configWarnings = loaded.warnings || [];
  return opts;
}

/** Create config + ignore templates without ever overwriting existing files. */
export function initWorkspace(root) {
  ensureDir(path.join(root, '.smartgrep'));
  const cfg = configPath(root);
  const ign = ignorePath(root);
  const created = [];
  const skipped = [];
  const template = {
    version: CONFIG_VERSION,
    search: {
      maxFileSize: '2M',
      timeoutMs: 10000,
      maxFiles: 30,
      maxCandidates: 300,
      budget: 6000,
      testPenalty: 18,
    },
    index: {
      enabled: true,
      maxFileSize: '512K',
      maxFiles: 20000,
    },
    include: [],
    exclude: [],
  };
  if (!fs.existsSync(cfg)) {
    fs.writeFileSync(cfg, `${JSON.stringify(template, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    created.push(cfg);
  } else skipped.push(cfg);
  if (!fs.existsSync(ign)) {
    fs.writeFileSync(ign, '# smartgrep workspace excludes — one glob per line\n# Examples:\n# data-mirror\n# build-output\n# *.generated.ts\n', { encoding: 'utf8', flag: 'wx' });
    created.push(ign);
  } else skipped.push(ign);
  return { root, created, skipped };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}
