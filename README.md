# smartgrep

**Agent-first code search over ripgrep.** One command that beats a plain
`rg --json` wrapper at the thing agents actually do: finding the right few files
in a huge, messy workspace — fast, without flooding the context window, and
without failing on a single unreadable file.

**English** · [中文](README.zh.md) · [Design](docs/DESIGN.md) · [Research](docs/RESEARCH.md) · [Skill](SKILL.md)

```
smartgrep search "retry|backoff" --path src --mode files
smartgrep sym parseConfig
smartgrep files middleware
smartgrep search 'api[_-]?key' --path notes -C 2
```

It ships as a single zero-dependency Node script **and** as an agent skill
(`SKILL.md` / `SKILL.zh.md`) that teaches the agent when to use which mode.

---

## Why

Built after instrumenting a real agent session: 364 grep calls, p50 397 ms,
**p95 7.8 s, 8 calls hitting the 30 s hard timeout, 13 outright failures** — in
a 30 GB / ~190k-file multi-project workspace. The failures were not exotic:

| what a naive `rg` wrapper does | consequence |
|---|---|
| treats ripgrep exit code 2 as failure | one locked file or broken junction discards **all** matches |
| caps stdout at 20 MB | a broad pattern becomes `output overflow` instead of a result |
| kills at 30 s | the timeout throws away every partial match |
| searches `node_modules`, `.git`, PDFs, DBs, caches | 20–60 s spent on bytes that cannot contain the answer |
| returns directory order | the 250 matches the model sees may be the worst 250 |
| has no output budget | millions of tokens for a one-word query |

smartgrep fixes each at the layer where it is cheap:

1. **Cut the search space before reading.** Default deny-lists for
   dependency/build/VCS/cache dirs, binary/media/data extensions, lockfiles,
   source maps, minified bundles + a `--max-filesize` stat filter. On the
   reference workspace this leaves **0.9 GB of text in 49k files** out of 30 GB,
   and removes most of the per-file `open()` cost that dominates large scans.
2. **One ripgrep process, streamed.** Output is parsed line-by-line and the
   child is killed when a candidate/byte/time budget is spent. Partial results
   are returned and marked `partial: true` with a reason — never silently lost.
3. **Rank, don't dump.** Path/basename relevance, code-over-docs, definition-hit
   boost, penalties for tests/generated/vendored/very deep paths, recency.
4. **Budget the output.** Grouped by file, truncated lines, token budget
   (default ~6k), and hints that tell the model what to do next.

---

## Benchmark

Real query shapes observed in agent logs, same machine, warm disk cache. Run it
yourself: `SMARTGREP_BENCH_ROOT=<workspace> node bench/bench.mjs`.

| scenario | baseline (rg --json, 30 s, 20 MB) | smartgrep (10 s budget) | speedup | baseline tokens | smartgrep tokens |
|---|---|---|---|---|---|
| multi-project workspace, rare literal | 30.1 s killed | 10.6 s partial | 2.8× | 33k | 2.4k |
| same workspace, case-insensitive | 30.1 s killed | 10.6 s partial | 2.8× | 27k | 2.3k |
| same workspace, very common word | 30.1 s killed | **1.9 s** partial | **16×** | 4.8M | 2.7k |
| large notes tree, alternation regex | 10.0 s | 3.1 s | 3.2× | 7.3k | 1.1k |
| large installed package tree | 30.1 s killed | 4.3 s partial | 7.1× | 1.5M | 2.6k |
| small project dir (honest regression) | 287 ms | 749 ms | 0.4× | 432 | 53 |

*The small-project row is real: ~0.6 s is the floor for any external CLI on the
reference machine (Node start + ripgrep spawn), so for a single small directory
the built-in grep is fine — the skill says so.* Methodology:
[`bench/bench.mjs`](bench/bench.mjs), analysis: [`docs/DESIGN.md`](docs/DESIGN.md).

The two numbers worth staring at: **1.9 s vs 30.1 s** on a common word, and
**4,800,000 → 2,700 tokens**. This is not "a faster ripgrep"; it is "the agent
stops paying for results it will never read".

---

## Quick start

Requires **Node ≥ 18** and any ripgrep binary (auto-detected from `PATH`, a
packaged `@vscode/ripgrep`, Codex's vendored `rg`, or `SMARTGREP_RG`).

```bash
git clone https://github.com/HowieRuan/smartgrep
cd smartgrep
node scripts/smartgrep.mjs doctor         # check rg + workspace shape
node scripts/smartgrep.mjs search TODO --path .
node tests/run-tests.mjs                  # 19 tests
node bench/bench.mjs                      # benchmark harness
```

Install as a command:

```bash
npm link        # global `smartgrep`
# or: ln -s "$PWD/scripts/smartgrep.mjs" ~/.local/bin/smartgrep
```

### As an agent skill

`SKILL.md` (English) and `SKILL.zh.md` (中文) are written for
Claude Code–style skill loaders (YAML frontmatter + instructions). Copy
the directory to your agent's skills folder:

```bash
cp -r . ~/.claude/skills/smartgrep        # Claude Code / compatible agents
cp -r . <harness-home>/data/skills/smartgrep   # harness with a global skills dir
```

and tell the agent: *"use smartgrep instead of grep"* — the skill contains the
decision tree, query recipes and anti-patterns.

---

## Commands

| verb | purpose |
|---|---|
| `search <pattern>` | content search (default verb) |
| `files <query>` | find files by path/name — 10–100× cheaper than content search |
| `sym <symbol>` | definition lookup (code extensions + definition-line boost) |
| `doctor` | ripgrep resolution, workspace size, Defender status, config hints |
| `index status\|build` | inspect search configuration (no content index by design) |

Frequently used flags: `--path`, `--include '*.py'`, `--exclude dir`,
`--mode auto\|files\|count\|lines\|context`, `-C`, `-F`, `-i`, `-w`, `-U`,
`--max-files`, `--max-per-file`, `--budget`, `--timeout`, `--thorough`, `--json`,
`--stats`. Full list: `smartgrep help`.

Machine-readable output (`--json`) is designed for follow-up tooling:

```json
{
  "ok": true, "partial": false, "elapsedMs": 861,
  "counts": { "files": 32, "matches": 46, "countsCapped": false },
  "files": [{ "path": "...", "rel": "...", "count": 3, "score": 87,
              "defHits": 1, "lines": [{ "n": 47, "text": "...", "context": false }] }],
  "hints": []
}
```

---

## Design in one screen

* **Search space first** — deny-lists + `--max-filesize` + optional
  `.smartgrep/ignore` per workspace.
* **One streamed pass** — kill on candidate/byte/deadline budget, keep partials.
* **Plain text transport** — `--heading -n --max-columns` is 2.4× smaller and
  ~18× cheaper to parse than `--json`, and is the only printer where line
  truncation actually applies.
* **Ranking** — signals documented in [`docs/DESIGN.md`](docs/DESIGN.md) §2.3.
* **Honest failure semantics** — exit 2 = "some paths unreadable, results still
  valid"; timeout = `partial`, not error; bad regex = typed error + hint;
  typos in `--path` fail loudly instead of looking like "no matches".
* **No content index, no embeddings** — an index costs a full read to build,
  needs a lifecycle, and fails silently when stale. With 0.9 GB of text,
  streaming + scoping is faster to a correct answer. Cost model and the
  trigram/Bloom/HNSW analysis: [`docs/DESIGN.md`](docs/DESIGN.md) §3.

Survey of what other agents do (Claude Code tool schema, Gemini CLI source,
Codex's vendored rg, OpenCode, ast-grep, zoekt, ctags, aider repo-map, MCP
servers) and what was adopted/rejected: [`docs/RESEARCH.md`](docs/RESEARCH.md).

---

## Limitations (please read before filing a bug)

* **Partial means partial.** A `PARTIAL` result is a valid prefix, not the
  complete answer; use `--thorough` / narrower `--path` when completeness
  matters.
* **Fixed process cost.** On machines where spawning a process is slow
  (AV/EDR can make it ~250 ms), small searches cannot beat an in-process grep.
  A persistent server mode is the roadmap answer.
* **Substring semantics are line-oriented.** Counting is per matching line.
* **No semantic search.** "Where is retry logic handled" is a job for the
  ranking + reading phase, not for this tool. Use it to find *candidates*.
* `--json` is only used for multiline/single-file searches internally; the JSON
  *output* flag is for consumers, not the transport.

## Roadmap

1. `smartgrep serve` — persistent daemon (removes ~0.5 s/query on slow-spawn
   machines, enables a warm manifest and cross-session cache).
2. Symbol index (ctags-lite, incremental by mtime) for O(1) `sym` lookups.
3. AST scope expansion — return the enclosing function/class per hit instead of
   ±N lines (grep-ast / probe style).
4. Optional trigram/Bloom prefilter behind `--index`, with explicit coverage
   reporting so it can never silently under-report.
5. In-process plugin for agent runtimes (ship the same ranker as the built-in
   grep tool instead of an external CLI).

## License

MIT. Built on [ripgrep](https://github.com/BurntSushi/ripgrep) (Unlicense/MIT).

## Acknowledgements

The design stands on the shoulders of: ripgrep's docs/issues, Claude Code's
public Grep tool schema, Gemini CLI's `ripGrep.ts`, Codex's vendored rg,
OpenCode, [ast-grep](https://github.com/ast-grep/ast-grep),
[comby](https://github.com/comby-tools/comby),
[zoekt](https://github.com/sourcegraph/zoekt),
[universal-ctags](https://github.com/universal-ctags/ctags),
[aider's repo-map](https://aider.chat/docs/repomap.html) and
[probe](https://github.com/probelabs/probe).
