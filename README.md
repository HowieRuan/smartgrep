# smartgrep v1.1

**Planned, provenance-first code search over ripgrep.** Find the right files in a
large, messy workspace without flooding the model's context, without timing out
on one unreadable file, and without pretending a capped result is exhaustive.

**English** · [中文](README.zh.md) · [v1.1 review](docs/V1.1-REVIEW.md) · [Design](docs/DESIGN.md) · [Research](docs/RESEARCH.md) · [Skill](SKILL.md)

> **v1.0.0 is frozen and read-only.** v1.1 lives on the `v1.1` branch and is
> tagged `v1.1.0`. The immutable baseline remains at `v1.0.0` (`421d0d2`).

```
smartgrep plan parseConfig                       # recommend a scope first
smartgrep sym parseConfig --kind function        # indexed definition lookup
smartgrep search "retry|backoff" --path src --mode files
smartgrep files 'kafka|consumer' --path ~/work   # path search, OR groups
smartgrep search 'api[_-]?key' --path notes -C 2 --explain
```

Zero dependencies. Node ≥ 18 + any ripgrep binary (auto-detected, or set
`SMARTGREP_RG`). Ships as a CLI **and** a bilingual agent skill.

---

## Why v1.1

v1.0 established the right foundation: cut noise, stream one ripgrep pass, keep
partial results, rank files, budget output. A full review then found 21 concrete
defects and several contract gaps. v1.1 fixes them and adds four practical
capabilities:

| capability | agent workflow before → after |
|---|---|
| **Truth / coverage contract** | “0 results” or capped counts could be mistaken for exhaustive answers → every verb reports `complete`, `partial`, `partialReason`, `coverage`, observed counts, display truncation and errors |
| **Query planner** | guess a sub-project or scan a meta-workspace → `plan` ranks scopes using metadata only and returns the next command |
| **Incremental symbol index** | `sym` rescanned all occurrences → verified definition postings, cold/warm states, SHA-256 verification and live fallback |
| **Explainable ranking** | opaque score, ASCII-only path heuristics, incomplete metadata → additive `scoreParts`, CJK tokens, deterministic ties, correct mtime/size collection |

Additional fixes include NUL-delimited transports, strict glob precedence,
config discovery, secure rg caching, signal/deadline handling, typed invalid
file-type errors, exact count-cap semantics, and read-only `status`/`plan`/`search`.

Full analysis: [`docs/V1.1-REVIEW.md`](docs/V1.1-REVIEW.md).

---

## Benchmark

Process-cold / OS-warm; 10 measured runs after 2 warmups; each run is a new
process. Immutable v1.0 vs v1.1 on identical inputs.

| scenario | v1.0 | v1.1 | interpretation |
|---|---|---|---|
| small project search | ~753 ms median | ~749 ms median | within process-start noise; target retained |
| 1,000-file symbol lookup | ~1,501 ms median | ~819 ms warm / ~1,383 ms cold build | warm index faster; build reported separately |
| planner, 100 files / 3 scopes | — | ~791 ms, correct scope, 0 content reads | prevents expensive unscoped searches |
| large workspace dense word | ~1,277 ms median | ~1,327 ms median | no material regression; both honestly partial |
| symbol index size | — | ~72 KB / 1,000 files | small enough for a local cache |

Exact numbers and p95: [`bench/v1.1-comparison.md`](bench/v1.1-comparison.md).
The small-project row is intentionally not hidden: on slow-AV machines, Node +
ripgrep process startup dominates tiny searches, so the built-in grep remains
the right tool for single-file trivia.

---

## Quick start

```bash
git clone -b v1.1 https://github.com/HowieRuan/smartgrep
cd smartgrep
node scripts/smartgrep.mjs doctor
node scripts/smartgrep.mjs plan parseConfig
node scripts/smartgrep.mjs sym parseConfig
node scripts/smartgrep.mjs search TODO --path .
node tests/run-tests.mjs                  # 44 tests
node bench/compare.mjs                    # see required env vars in the file
```

Install as a command:

```bash
npm link        # global `smartgrep`
# or: ln -s "$PWD/scripts/smartgrep.mjs" ~/.local/bin/smartgrep
```

### As an agent skill

`SKILL.md` (English) / `SKILL.zh.md` (中文) follow Claude Code-style skill
loaders. Copy the directory to your agent's skills folder:

```bash
cp -r . ~/.claude/skills/smartgrep
cp -r . <harness-home>/data/skills/smartgrep
```

Then tell the agent: *"use smartgrep instead of grep"*.

---

## Commands

| verb | purpose |
|---|---|
| `search <pattern>` | streamed content search with ranking + budgets |
| `files <query>` | path/name search; whitespace=AND, `|`=OR; `--glob` delegates to rg |
| `sym <symbol>` | incremental definition index with kind/prefix/regex/max filters |
| `plan [query]` | metadata-only scope recommendation + next command |
| `init` | create `.smartgrep/config.json` and `ignore` if absent |
| `index status\|build\|update\|verify` | real index lifecycle; `verify` uses SHA-256 |
| `doctor` | rg resolution, workspace shape, Defender, config, index, planner |

### Truth contract

```json
{
  "complete": true,
  "partial": false,
  "coverage": {
    "scanComplete": true,
    "complete": true,
    "observedCounts": true,
    "errors": 0,
    "displayTruncated": false,
    "offsetFiles": 0,
    "budgetApproximate": true
  }
}
```

- `complete=false` means the answer is not exhaustive.
- `displayTruncated=true` means the scan completed but the rendered page was cut.
- `observedCounts=true` means counts describe observed candidates, not a total.
- Budget kills are never misreported as unreadable files.

### Config

`smartgrep init` creates:

```json
{
  "version": 1,
  "search": {
    "maxFileSize": "2M",
    "timeoutMs": 10000,
    "maxFiles": 30,
    "maxCandidates": 300,
    "budget": 6000,
    "testPenalty": 18
  },
  "index": { "enabled": true, "maxFileSize": "512K", "maxFiles": 20000 },
  "include": [],
  "exclude": []
}
```

Precedence: **CLI > nearest project config > defaults**. Unknown keys warn;
invalid values fail with `EBADCONFIG`. `init` never overwrites existing files.

### Symbol index

```bash
smartgrep index build --path .
smartgrep sym parseConfig --kind function --max 10
smartgrep sym parseConfig --prefix
smartgrep sym '^parse.*' --regex
smartgrep index verify --path .       # SHA-256, read-only
smartgrep sym parseConfig --no-index  # live-search fallback
```

The index is lexical and incremental. It reports coverage, policy hash,
generation, excluded files and verification mode. It is a candidate accelerator,
not a parser: negative answers recommend verification with `search`.

---

## Design in one screen

- **Search space first** — safety denies + size cap + config/ignore.
- **NUL-delimited transport** — unambiguous paths, colons, numeric names,
  newlines, CRLF and invalid UTF-8.
- **One streamed pass** — candidate/record/byte/deadline budgets; partials kept.
- **Plan before scan** — project markers + path tokens + code density.
- **Index only symbols** — mtime/ctime + SHA-256, policy hash, atomic writes,
  corrupt-cache recovery, live fallback.
- **Explainable ranker** — additive components, CJK, deterministic ties.
- **No embeddings by default** — exact search must not fail silently.

Details: [`docs/DESIGN.md`](docs/DESIGN.md), [`docs/V1.1-REVIEW.md`](docs/V1.1-REVIEW.md).

---

## Limitations

- **Partial means partial.** Use `--thorough`, a narrower `--path`, or inspect
  `coverage` before drawing exhaustive conclusions.
- **Token budget is approximate** and always admits at least one file.
- **Symbol extraction is lexical**, not a full parser; unsupported syntax can
  miss definitions. Negative answers are candidates, not proof of absence.
- **Fixed process cost** remains on slow-AV machines; a daemon/in-process plugin
  is future work.
- **Newline-containing paths** are handled by NUL transports; the heading parser
  uses the standard blank-line file separator, so pathological filenames with
  embedded blank lines should use `--json`-backed single-file/multiline mode.
- No semantic search, full-content index, result cache or learned ranking yet.

## Roadmap

1. Persistent daemon / in-process plugin.
2. Sharded symbol index for very large monorepos.
3. AST scope expansion with optional tree-sitter.
4. Exact-realpath dedup, then verified result cache.
5. Explicit open-file feedback as a bounded tie-breaker.

## License

MIT. Built on [ripgrep](https://github.com/BurntSushi/ripgrep) (Unlicense/MIT).

## Acknowledgements

ripgrep's docs/issues, Claude Code's public Grep schema, Gemini CLI's
`ripGrep.ts`, Codex's vendored rg, OpenCode, [ast-grep](https://github.com/ast-grep/ast-grep),
[comby](https://github.com/comby-tools/comby), [zoekt](https://github.com/sourcegraph/zoekt),
[universal-ctags](https://github.com/universal-ctags/ctags),
[aider's repo-map](https://aider.chat/docs/repomap.html) and
[probe](https://github.com/probelabs/probe).
