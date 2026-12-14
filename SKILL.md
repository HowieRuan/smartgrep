---
name: smartgrep
description: Planned, provenance-first code/text search over ripgrep — scope planner, incremental symbol index, explainable ranking, honest coverage, token budgets. Use for grep, code search, symbol lookup, file lookup, logs/notes, or when built-in grep is slow, times out, returns too much, or errors. 触发词：grep、搜索、找定义、找文件、全文检索、超时、结果太多、代码定位。
whenToUse: Any text/code search in a repo or workspace, especially large multi-project workspaces, repeated symbol lookups, cases where completeness matters, or when results must be ranked and kept inside a context budget.
---

# smartgrep v1.1 — search for agents

The built-in grep is “one full scan + truncation”. smartgrep adds the pieces
agents usually have to reconstruct by hand: **plan the scope, cut noise, stream
one pass, index symbols, explain the ranking, and report coverage honestly**.

CLI (run from the skill directory; `smartgrep` is an alias for the same file):

```bash
node scripts/smartgrep.mjs <verb> ...
```

Verbs: `search` (default), `files`, `sym`, `plan`, `init`, `index`, `doctor`.

---

## 0. 30-second decision tree

```
What do you need?
├─ a file / path / directory name       → smartgrep files <query>
├─ where a function/class is defined    → smartgrep sym <name>
├─ text/code/log/config containing it   → smartgrep search <pattern> --path <subdir>
├─ unsure which project owns it         → smartgrep plan <query>
└─ proving a symbol does not exist      → smartgrep search <name> --thorough --mode files
```

**Think scope before regex.** `--path` at the right sub-project is worth 10–100×.
On a meta-workspace, run `plan` first; it reads metadata only.

---

## 1. Seven rules

1. **Scope every large search.** Pass `--path` or `--include`. Run `doctor` or
   `plan` when the workspace is unfamiliar.
2. **Read `complete`/`coverage`, not just the count.** `complete=false` means the
   answer is not exhaustive. `displayTruncated` is separate from scan truncation.
3. **Use `sym` for definitions, `search` for occurrences.** The symbol index is
   incremental and coverage-reported; negative answers still recommend a live
   `search` verification.
4. **Broad pattern? Start with `--mode files`.** Add `-C` only after you know
   which files matter.
5. **After a hit, `read` the file.** Do not keep re-searching the same pattern.
6. **Do not use shell `grep`/`rg`/`findstr` for multi-file search.** You lose
   planning, ranking, budgets, NUL-safe paths and failure tolerance.
7. **Do not pipe into `head`.** Use `--max-files`, `--offset`, `--budget`.

---

## 2. Cheat sheet

```bash
# Content search
smartgrep search "TODO\b" --path src --include '*.py'
smartgrep search "retry|backoff" --path . --mode files
smartgrep search "panic" --path . --mode count
smartgrep search "def main" --path . -C 3
smartgrep search -F "a.b(c)" --path .
smartgrep search -i "timeout" --path .
smartgrep search -w "id" --path .
smartgrep search -U 'BEGIN[\s\S]*?END' --path .

# Files / paths (space=AND, |=OR; --glob is interpreted by ripgrep)
smartgrep files webpack --path .
smartgrep files 'kafka|consumer' --path ~/work
smartgrep files '*.test.ts' --glob '*.test.ts'

# Plan + symbols
smartgrep plan parseConfig
smartgrep sym parseConfig
smartgrep sym parseConfig --kind function --max 10
smartgrep sym parseConfig --prefix
smartgrep sym '^parse.*' --regex
smartgrep sym parseConfig --no-index

# Config / index / diagnostics
smartgrep init
smartgrep index status
smartgrep index build
smartgrep index update
smartgrep index verify
smartgrep doctor
```

### Flags worth remembering

| flag | use |
|---|---|
| `--path` | scope; almost always required on large workspaces |
| `--include` / `--exclude` | whitelist / extra deny; safety denies always win |
| `--mode files\|count\|lines\|context` | output shape |
| `--max-files`, `--offset` | pagination |
| `--budget`, `--timeout` | output / wall-clock budgets |
| `--thorough` | 25 s + larger caps; still inspect `complete` |
| `--full-scan` | disable the 2 MiB file-size cap |
| `--explain` | additive score components |
| `--include-tests` | disable test/fixture path penalty |
| `--json` | structured result with coverage |

---

## 3. Recipes

```bash
# Where is a function defined / called?
smartgrep sym parse_config --path .
smartgrep search '\bparse_config\s*\(' --path . --mode files

# Where does an error come from?
smartgrep search 'ECONNREFUSED|connection refused' --path src

# Where is a config key / env var used?
smartgrep search 'API_TOKEN|WEB_TOKEN' --path . --mode files

# Which project should I search?
smartgrep plan 'rate limit' --path ~/work

# Only recent implementation
smartgrep search 'def handle_' --path . --sort mtime --max-files 10

# Prove absence (completed claim requires complete=true)
smartgrep search 'myOldFunction' --path . --thorough --mode files --json

# Page through results
smartgrep search 'TODO' --path . --mode files --offset 50 --max-files 50
```

---

## 4. Reading output

```
smartgrep: 32 files / 46 matches · 1.2s
src\parser.py  ×3  [1 def]  [score=87 density+12 basename+45 definition+10 ...]
  12: def parse_config(...)
  88: ...
… 12 more files not shown
hint: ...
```

- `PARTIAL:…` — scan stopped early; valid but incomplete.
- `INCOMPLETE:…` — scan finished but some paths were unreadable.
- `complete=true` — scan completed with no unreadable paths.
- `displayTruncated=true` — scan completed; rendering was capped.
- `×5+` — per-file cap reached; `countCapped=true`.
- `[N def]` — definition-shaped matched line.
- `scoreParts` — every component sums to `score`.
- Exit codes: `0` ok (including no-match/partial), `2` bad args/pattern/config,
  `3` ripgrep unavailable.

---

## 5. Symbol index contract

```bash
smartgrep index build --path .
smartgrep sym parseConfig --kind function
smartgrep index verify --path .     # SHA-256, read-only
```

- Current file list always comes from ripgrep; additions are visible.
- Changed/new files are reparsed; deleted files are pruned.
- Policy hash covers version, root, index limits, hidden/ignore/follow, excludes,
  config root and default denies.
- Query-specific `--include/--exclude/--hidden/--no-ignore/--follow/--type`
  disable the index and use live search.
- Timeout/file-cap/unreadable/corrupt cache → live fallback.
- Coverage reports `semantic:"lexical-heuristic"` and `verification:"metadata"`.
- Negative indexed answers are **candidates**, not proof of absence.

---

## 6. Config and large workspaces

`smartgrep init` creates `.smartgrep/config.json` + `ignore` only when absent.
Precedence: **CLI > nearest project config > defaults**.

```
# <workspace>/.smartgrep/ignore
vendor-mirror
build-output
*.generated.ts
```

On Windows, Defender real-time scanning can make every file open expensive.
`doctor` reports the state; an admin exclusion is a one-time optimization:

```powershell
Add-MpPreference -ExclusionPath "<workspace>"
```

Always scope high-frequency patterns: `function`, `TODO`, `import`, `test`,
`error`.

---

## 7. Anti-patterns

| anti-pattern | do instead |
|---|---|
| unscoped search in a meta-workspace | `plan`, then `--path` |
| treating `0 files` as proof of absence | inspect `complete`; use `--thorough` / live search |
| rerunning unchanged after `PARTIAL` | narrow scope or raise budget |
| using `\b` around CJK | search the literal string |
| using `.` as a literal | `-F` or `\.` |
| more searches instead of reading a hit | `read` the matched file |
| shell grep / `Select-String` | smartgrep |
| pasting whole grep output into context | `--max-files 10 --budget 3000` |

---

## 8. When to keep the built-in grep

- Single file or tiny directory, only a few lines needed.
- Advanced ripgrep flags you know how to configure (`--pre`, compressed search,
  custom `--type-add`).
- Everything else → smartgrep.

## 9. Troubleshooting

```bash
smartgrep doctor
smartgrep search x --path . --json
SMARTGREP_RG=/path/to/rg node scripts/smartgrep.mjs ...
SMARTGREP_DEBUG=1 node scripts/smartgrep.mjs ...
```

Source, review and benchmarks: `README.md`, `docs/V1.1-REVIEW.md`,
`docs/DESIGN.md`, `bench/`.
