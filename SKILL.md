---
name: smartgrep
description: Agent-first code/text search CLI over ripgrep — budgeted, streamed, ranked. Use when grep, code search, symbol lookup, file lookup, log/notes search is needed, or when the built-in grep is slow, times out, returns too much, or errors out. 触发词：grep、搜索、搜一下、找一下、在哪定义、在哪个文件、全文检索、search code、find symbol、超时、结果太多.
whenToUse: Any text/code search inside a repo or workspace (including non-English docs, JSON, config, logs). Especially when the workspace is large (multi-GB or a parent directory of many projects), when the built-in grep is slow/times out, when results must be ranked and kept inside a context budget, or when a "file list first, details second" workflow is wanted.
---

# smartgrep — search for agents

The built-in grep tool is "one full scan + truncation": on large workspaces it is
slow, it times out, it fails completely when one file is unreadable, and it never
ranks anything. `smartgrep` splits search into three jobs:
**cut the search space → stream and stop on a budget → rank and fit a token budget.**

CLI (run from the skill directory; `smartgrep` is an alias for the same file):

```bash
node scripts/smartgrep.mjs <verb> ...
```

There are only five verbs: `search` (default, can be omitted), `files`, `sym`,
`doctor`, `index`.

---

## 0. 30-second decision tree

```
What are you looking for?
├─ a file / path / directory name        → smartgrep files <query>
├─ where a function/class/var is defined → smartgrep sym <name>
├─ text/code/log/config containing it    → smartgrep search <pattern> [--path <subdir>]
└─ unsure of the keyword                 → files first to guess the path, then search
```

**Think "scope" before "regex":** pointing `--path` at the right sub-project is
10–100× faster than any flag.

---

## 1. Five rules

1. **Always scope.** In a meta-workspace (a parent directory of many projects)
   **always** pass `--path` (or `--include '*.py'`). Run `smartgrep doctor` first:
   it reports file count / text volume / Defender status / suggestions.
   > 5000 text files means: scope every search.
2. **`--mode files` first, then details** for broad patterns. Round one asks
   "which files match"; round two adds `-C` for detail. 10–50× fewer tokens than
   dumping 250 lines at once.
3. **Read `PARTIAL` correctly.** `PARTIAL:time budget 10000ms reached` means only
   part of the tree was scanned — the results are valid but incomplete. For
   completeness use `--thorough` (25 s) or narrow `--path`/`--include`. Do not
   just rerun the same command.
4. **After a hit, `read` the file.** Don't run more searches for the same thing;
   `lines` output already carries line numbers.
5. **Never use shell `grep`/`rg`/`findstr`** for multi-file search — you lose
   ranking, budgets, failure tolerance and default excludes. Don't pipe into
   `head`; use `--max-files`/`--budget`.

---

## 2. Cheat sheet

```bash
# Content search (default auto: file list + a few hit lines per file)
smartgrep search "TODO\b" --path src --include '*.py'

# File list only — cheapest first round for a broad pattern
smartgrep search "retry|backoff" --path . --mode files

# Counts only — see where the hits are concentrated
smartgrep search "panic" --path . --mode count

# With context (best when there is exactly one hit)
smartgrep search "def main" --path . -C 3

# Literal / case-insensitive / whole-word / multiline
smartgrep search -F "a.b(c)" --path .          # plain text, no regex engine
smartgrep search -i "timeout" --path .         # case-insensitive
smartgrep search -w "id" --path .              # whole word
smartgrep search -U 'BEGIN[\s\S]*?END' --path .  # multiline

# Files / paths
smartgrep files webpack --path .
smartgrep files '*.test.ts' --glob '*.test.ts'
smartgrep files 'session|auth' --regex

# Symbol definitions (code extensions + definition-line boost)
smartgrep sym buildArgs
smartgrep sym buildArgs --lang py

# Machine-readable (pipe into jq / ConvertFrom-Json)
smartgrep search "ERROR" --path logs --json

# Environment / workspace diagnostics
smartgrep doctor
```

### Common flags

| flag | purpose | advice |
|---|---|---|
| `--path` | search root | **almost always required** — point at the project |
| `--include` | whitelist glob, repeatable | use when the language is known |
| `--exclude` | extra exclude (name or glob) | workspace-private noise |
| `--mode` | `auto/files/count/lines/context` | `files` for broad patterns |
| `-C` | context lines | `-C 3` for few hits, skip for many |
| `--max-files` | files in output (default 30) | raise to see more |
| `--budget` | output token budget (default 6000) | lower to 3000 for long/CJK docs |
| `--timeout` | wall-clock ms (default 10000) | `3000` for interactive loops |
| `--thorough` | 25 s + larger caps | only when completeness matters |
| `--max-per-file` | hit lines per file (default 5) | `10` once you found the file |
| `-F/-i/-w/-U` | literal/case/word/multiline | see above |
| `--json` | structured output | for programmatic follow-up |

---

## 3. Recipes (copy-paste)

```bash
# (1) Where is a function defined / called?
smartgrep sym parse_config --path .
smartgrep search '\bparse_config\s*\(' --path . --mode files

# (2) Where does an error message come from?
smartgrep search 'ECONNREFUSED|connection refused' --path src

# (3) Where is a config key / env var used?
smartgrep search 'API_TOKEN|WEB_TOKEN' --path . --mode files

# (4) Only the most recent implementation (sort by mtime)
smartgrep search 'def handle_' --path . --sort mtime --max-files 10

# (5) Same concept across languages (files first, then read each)
smartgrep search 'rate.?limit' --path . --mode files --max-files 20

# (6) Locate a project inside a big parent directory
smartgrep files 'kafka|consumer' --path ~/work
smartgrep search 'enableAutoCommit' --path ~/work/svc-order

# (7) Logs (log dirs are excluded by default — target them explicitly)
smartgrep search 'timeout' --path ./logs --include '*.log' --timeout 5000

# (8) Prove a symbol really does not exist
smartgrep search 'myOldFunction' --path . --thorough --mode files

# (9) JSON for the next step
smartgrep search 'TODO' --path . --json | jq -r '.files[].path'
```

---

## 4. Reading the output

```
smartgrep: 32 files / 46 matches · 3.84s
src\parser.py  ×3            ← path + hit-line count
  12: def parse_config(...)   ← 12 = line number; ':' hit line, '-' context line
  88: ...
config.yaml  ×1  [1 def]      ← [1 def] = line looks like a definition (high signal)
… 12 more files not shown     ← cut by max-files / token budget
hint: …                       ← follow it; it usually names the next best command
```

- `PARTIAL:…` — not finished. Valid but incomplete; use `--thorough` or narrow.
- `×5+` — the file has ≥5 hit lines (per-file cap 5); `+` means truncated.
- `N unreadable paths skipped` — some files could not be read (locks/broken
  links); **the remaining matches are still valid**. This is a feature.
- Exit codes: `0` ok (including no matches / partial), `2` bad arguments or bad
  regex, `3` ripgrep unavailable.

---

## 5. Large workspaces

- A **meta-workspace** (a parent of many projects, multi-GB) should never be
  searched unscoped: unscoped content search can take 20–60 s and will return
  `PARTIAL` at the default 10 s budget. Correct posture:
  ```bash
  smartgrep doctor                                  # see the shape first
  smartgrep search 'xxx' --path ./subproject        # point at the project
  smartgrep search 'xxx' --path . --include '*.py'  # or restrict by language
  ```
- Configure persistent noise once per workspace in `.smartgrep/ignore`
  (one glob per line, `#` comments), placed in the `--path` root:
  ```
  # <workspace>/.smartgrep/ignore
  vendor-mirror
  build-output
  node_modules
  ```
- **Windows Defender / AV**: real-time scanning makes every file open expensive
  (on some machines a process spawn costs ~250 ms). A one-time admin exclusion
  helps a lot: `Add-MpPreference -ExclusionPath "<workspace>"` (`doctor` reports
  the current state).
- Always scope these high-frequency patterns: `function`, `TODO`, `import`,
  `test`, `error`.

---

## 6. Why it is faster (and why not to hand-roll flags)

1. **Cut the space first**: default excludes for
   `node_modules/.git/dist/build/.venv/__pycache__/vendor…`, lockfiles, source
   maps, minified bundles, binary/media/database extensions, plus
   `--max-filesize 2M` (stat-only, no read). On the reference workspace that
   leaves ~0.9 GB of text in ~49k files out of 30 GB — saving 20 s+ of useless I/O.
2. **One streamed ripgrep pass**: output is parsed as it arrives (plain text
   stream, 2.4× smaller and ~18× cheaper to parse than `--json`); the child is
   killed at the candidate/byte/deadline budget and **whatever arrived is kept** —
   never "timeout = nothing".
3. **Ranking + token budget**: path/basename relevance, code-over-docs,
   definition-line boost, penalties for tests/generated/deep paths, recency
   bonus; output fits a 6000-token budget.
4. **Failure tolerance**: ripgrep exits 2 when some path is unreadable, and a
   naive wrapper discards everything. smartgrep treats exit 2 as "partial
   success" and keeps stdout.
5. **Why no index**: a content index needs a full read to build, a lifecycle to
   stay fresh, and fails **silently** when stale — the worst failure mode for an
   agent. With ~1 GB of text, streaming + scoping reaches a correct answer
   faster. Index/embeddings remain on the roadmap; see `docs/DESIGN.md`.
   Semantic recall (HNSW/DiskANN) is not better for exact symbol/string search
   and needs keys and lifecycle management; exact + ranking is the right default.

---

## 7. Anti-patterns

| anti-pattern | why it is wrong | do instead |
|---|---|---|
| `smartgrep search '.*'` / huge alternation | matches everything → guaranteed PARTIAL | specific pattern, or `--mode files` first |
| unscoped search in a meta-workspace | 30 GB of I/O | `--path` at the sub-project |
| rerunning after `PARTIAL` unchanged | just waits again | `--thorough` or narrow scope |
| `\b` around CJK text | no word boundaries in Chinese | search the literal string |
| `.` as a literal | `.` is a regex wildcard | `-F` or `\.` |
| more searches instead of reading the hit | wastes turns | `read` the matched file |
| shell `grep`/`Select-String` | no excludes/ranking/budget | this tool |
| pasting whole grep output into context | floods the window | `--max-files 10 --budget 3000` |

---

## 8. When to keep using the built-in grep

- A single file or a tiny directory, where you just need those few lines.
- ripgrep features beyond `-A/-B/-C` that you know how to configure (`--pre`,
  compressed search, custom `--type-add`): call `rg` directly.
- Everything else (multi-file, large workspace) → smartgrep.

## 9. Troubleshooting

```bash
smartgrep doctor                                          # rg path, workspace size, Defender, ignore config
smartgrep search x --path . --json                        # on error: {ok:false,error:{code,message},hint}
SMARTGREP_RG=/path/to/rg node scripts/smartgrep.mjs ...   # pin the ripgrep binary
SMARTGREP_DEBUG=1 node scripts/smartgrep.mjs ...          # print the real argv
```

Source, design and benchmarks: `README.md`, `docs/DESIGN.md`, `docs/RESEARCH.md`, `bench/`.
