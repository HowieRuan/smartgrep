/**
 * Scope planner for smartgrep v1.1.
 *
 * The planner never reads file contents. It uses the same filtered `rg --files`
 * listing as the search tools, stats files for size estimates, detects project
 * markers, and ranks candidate subdirectories. Its purpose is to stop the most
 * expensive agent mistake before it happens: searching a meta-workspace root.
 */

import path from 'node:path';
import fs from 'node:fs';

const PROJECT_MARKERS = [
  '.git', 'package.json', 'pyproject.toml', 'setup.py', 'requirements.txt',
  'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'CMakeLists.txt', 'Makefile', 'composer.json', 'Gemfile', 'mix.exs',
  'pubspec.yaml', 'deno.json', 'dune-project',
];

const DOC_MARKERS = ['README.md', 'README', 'AGENTS.md', 'CLAUDE.md'];
const CODE_EXT = new Set(('js mjs cjs jsx ts tsx mts cts vue svelte astro py pyi pyw rb php go rs java kt kts scala c h cc cpp cxx hpp hh hxx cs fs fsx vb m mm swift dart lua pl pm r jl clj cljs cljc ex exs erl hrl hs elm ml mli zig nim v sh bash zsh fish ps1 psm1 bat cmd sql graphql gql proto tf hcl sol asm s groovy gradle make cmake dockerfile').split(/\s+/));

function normalize(p) { return p.split(path.sep).join('/'); }

function statSize(abs) {
  try { return fs.statSync(abs).size; } catch { return 0; }
}

export function planScope({
  root,
  query = '',
  files,
  tokens = [],
  statFile = null,
  projectMarkers = PROJECT_MARKERS,
  docMarkers = DOC_MARKERS,
}) {
  const started = Date.now();
  const absRoot = path.resolve(root);
  const groups = new Map();
  const rootFiles = [];
  let totalBytes = 0;
  let unknownSizes = 0;

  for (const abs of files) {
    const rel = normalize(path.relative(absRoot, abs));
    if (!rel || rel.startsWith('../')) continue;
    const parts = rel.split('/');
    const top = parts.length > 1 ? parts[0] : '.';
    if (!groups.has(top)) groups.set(top, { name: top, files: 0, bytes: 0, unknownSizes: 0, codeFiles: 0, nameHits: 0 });
    const group = groups.get(top);
    group.files += 1;
    let st = null;
    try { st = statFile ? statFile(abs) : fs.statSync(abs); } catch { st = null; }
    const size = st ? (st.size || 0) : statSize(abs);
    if (!st) { group.unknownSizes += 1; unknownSizes += 1; }
    group.bytes += size;
    const ext = path.extname(parts[parts.length - 1]).slice(1).toLowerCase();
    if (CODE_EXT.has(ext)) group.codeFiles += 1;
    if (tokens.some((token) => parts[parts.length - 1].toLowerCase().includes(token.toLowerCase()))) group.nameHits += 1;
    totalBytes += size;
    if (parts.length === 1) rootFiles.push(rel);
  }

  const rootMarker = projectMarkers.find((marker) => markerExists(path.join(absRoot, marker), statFile, true));
  if (rootMarker) {
    return {
      ok: true,
      root: absRoot,
      recommendedPath: absRoot,
      recommendedRel: '.',
      reason: `current directory is a project (marker: ${rootMarker})`,
      estimatedFiles: files.length,
      estimatedBytes: totalBytes,
      sizeKnown: unknownSizes === 0,
      alternatives: [],
      warnings: [],
      elapsedMs: Date.now() - started,
    };
  }

  const normalizedTokens = tokens.map((t) => t.toLowerCase()).filter(Boolean);
  const candidates = [];
  for (const group of groups.values()) {
    if (group.name === '.') continue;
    const dir = path.join(absRoot, group.name);
    const lower = group.name.toLowerCase();
    const tokenHits = normalizedTokens.filter((token) => lower.includes(token)).length;
    const marker = projectMarkers.find((m) => markerExists(path.join(dir, m), statFile, true));
    const doc = docMarkers.find((m) => markerExists(path.join(dir, m), statFile, true));
    const score = tokenHits * 100
      + Math.min(5, group.nameHits) * 15
      + Math.min(20, group.codeFiles * 5)
      + (marker ? 40 : 0)
      + (doc ? 10 : 0)
      + Math.max(0, 20 - Math.log2(group.files + 1))
      - Math.log2(group.files + 1) * 8
      - (/^(tests?|__tests__|specs?|fixtures?|mocks?)$/i.test(group.name) ? 30 : 0)
      - Math.max(0, group.name.split('/').length - 1);
    const reasons = [];
    if (tokenHits) reasons.push(`name matches ${tokenHits} query token(s)`);
    if (marker) reasons.push(`project marker: ${marker}`);
    if (doc) reasons.push(`docs: ${doc}`);
    if (!reasons.length) reasons.push(`${group.files} visible files`);
    candidates.push({
      path: dir,
      rel: group.name,
      score,
      reason: reasons.join('; '),
      estimatedFiles: group.files,
      estimatedBytes: group.bytes,
      projectMarker: marker || null,
    });
  }

  candidates.sort((a, b) => b.score - a.score || a.estimatedFiles - b.estimatedFiles || a.rel.localeCompare(b.rel));
  const recommended = candidates[0] || {
    path: absRoot,
    rel: '.',
    score: 0,
    reason: rootFiles.length ? 'files live directly in the current directory' : 'no readable subdirectories found',
    estimatedFiles: files.length,
    estimatedBytes: totalBytes,
    projectMarker: null,
  };
  const warnings = [];
  if (files.length > 5000) warnings.push(`large scope: ${files.length} visible files; always search a subdirectory when possible`);
  if (!recommended.projectMarker && candidates.length > 1) warnings.push('no project marker in the recommended directory; verify before searching');

  return {
    ok: true,
    root: absRoot,
    recommendedPath: recommended.path,
    recommendedRel: recommended.rel,
    reason: recommended.reason,
    estimatedFiles: recommended.estimatedFiles,
    estimatedBytes: recommended.estimatedBytes,
    sizeKnown: unknownSizes === 0,
    alternatives: candidates.slice(1, 4),
    warnings,
    elapsedMs: Date.now() - started,
  };
}

function markerExists(abs, statFile, wantDirectory) {
  try {
    const st = statFile ? statFile(abs, { marker: true }) : fs.statSync(abs);
    if (!st) return false;
    if (path.basename(abs) === '.git') return st.isDirectory() || st.isFile();
    return wantDirectory ? st.isDirectory() : st.isFile();
  } catch { return false; }
}
