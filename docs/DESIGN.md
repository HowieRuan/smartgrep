# smartgrep design notes

This document records *why* the tool looks the way it does, including the
measurements taken on the machine it was built for (Windows 11, NTFS fixed
drive, 32-core AMD CPU, Windows Defender real-time protection on, Node 24, a
30 GB / ~190k-file multi-project workspace).

The short version: **ripgrep is not slow; the way agents call it is.**

> **v1.1 addendum.** The original v1.0 design below is preserved as the
> historical rationale. v1.1 adds a truth/coverage contract, NUL-delimited
> transports, nearest-project config, a metadata-only query planner, an
> incremental lexical symbol index, explainable ranking and a hardened process
> lifecycle. The complete defect-by-defect review and acceptance report is in
> [`V1.1-REVIEW.md`](V1.1-REVIEW.md); benchmark methodology and results are in
> [`../bench/v1.1-comparison.md`](../bench/v1.1-comparison.md).

---

## 1. Measurements that drove the design

### 1.1 What the agent was actually doing

Parsing 227 agent session logs (364 `grep` tool calls) gave the distribution:

| metric | value |
|---|---|
| grep calls observed | 364 |
| failures (non-zero result) | 13 (3.6%) |
| p50 wall time | 397 ms |
| p90 | 1.9 s |
| p95 | 7.8 s |
| p99 | 30.0 s |
| max | 30.05 s (the tool's hard timeout) |
| calls > 20 s | 8 |
| slowest queries | whole-workspace scans (workspace root, `node_modules` trees) |

So one call in twenty took ~8 s, and ~2% died at exactly 30 s having returned
**nothing**. The failure modes were not exotic:

```
grep search failed (exit 2): rg: ...\profiles\node_modules\accepts: 系统找不到指定的文件 (os error 2)
grep produced more raw output than the subprocess seam retained within the 20000000-byte cap
grep search failed (exit 2): rg: ...\obsidian\profile\Network\Cookies: 另一个程序正在使用此文件
```

Three distinct bugs, all from wrapping ripgrep naively:

1. **One unreadable path kills the whole call.** ripgrep exits 2 when any file
   or directory cannot be opened, *after* printing all matches it found. The
   wrapper treats exit 2 as failure and discards stdout. One locked Obsidian
   LevelDB file meant "grep failed", not "grep found 40 matches, skipped 1 file".
2. **Output cap becomes an error.** 20 MB of `--json` records is only ~70k
   matches; a broad pattern exceeds it in a few seconds. The tool then reports
   `SEARCH_RAW_OUTPUT_OVERFLOW` instead of returning the top results.
3. **A 30 s timeout returns nothing.** The process is killed at the deadline and
   all partial matches (which are perfectly valid) are thrown away.

### 1.2 Where the time goes

The workspace is unusual: 30 GB / ~190k files, but only **~0.9 GB of text in
~49k files**. The rest is PDFs, SQLite databases, images, model weights,
archives, browser profiles and caches. `rg --files` lists 66k visible entries in
2.6 s; a content scan of the *complete* tree (`rg -l`) did not finish within
60 s. A text-only scan of 49k files/0.9 GB still took **23 s**.

That 23 s for 0.9 GB (≈37 MB/s) is not disk throughput. It is **per-file
overhead**: process/thread setup, `open()`/`stat()`, memory mapping, and
Windows Defender real-time scanning each opened file. Two independent
measurements confirm it:

* **Process spawn costs ~250 ms on this machine.** `rg --version`,
  `hostname.exe`, `cmd /c echo`, `node --version` all take 220–370 ms
  end-to-end. Node itself is ~260 ms. This is the fixed cost of *any* external
  command an agent runs here, which changes tool design: minimize the number of
  `rg` invocations, not just their arguments.
* **Scan time scales with file count, not bytes.** a 1 GB notes tree (7.8k
  files) → 3 s; a 3 GB notes tree (8.9k files) → 1.2 s (text only); 49k small
  files → 23 s. Omitting `node_modules`/binary extensions and limiting file size
  removes most of the work; nothing else does.

### 1.3 What `rg` costs beyond searching

* `--json` forces statistics collection and emits a `{type,data}` envelope per
  match, ~290 bytes and ~3 µs of `JSON.parse` per record; `--vimgrep`/plain text
  is ~121 bytes and ~0.17 µs. For a 250k-match scan that is ~0.75 s of pure
  parsing.
* `--max-count` matters: dense files (lockfiles, generated code, minified
  bundles) otherwise burn time producing records nobody reads.
* A single multi-megabyte line (base64 image, minified JS) can consume the
  entire output budget on its own. `--max-columns` with `--max-columns-preview`
  caps it — but **only in the plain-text printer**, not the JSON printer, which
  is why the final tool streams plain text for the normal path.
* `rg -l` exit code semantics: `--no-messages` suppresses stderr but **does not
  change exit code 2**. Confirmed experimentally. Tolerance must be in the
  wrapper.

---

## 2. Architecture

```
            ┌──────────────────────────── one rg process ───────────────────────────┐
argv ──▶ rg │ --heading -n -m5 -C0 --max-columns … -g !noise… --max-filesize 2M …    │──▶ stdout
            └────────────────────────────────────────────────────────────────────────┘
                                     │ streamed line-by-line
                                     ▼
                          ┌─────────────────────┐
                          │ streaming collector │  records → {file → lines, count}
                          │  kill on: deadline  │
                          │           byte cap  │
                          │        candidate cap│
                          └─────────┬───────────┘
                                    ▼
                      ┌───────────────────────────┐
                      │ rank + score candidates   │  path/basename, code-vs-doc,
                      │  (definition-hit boost)   │  tests/generated penalties,
                      └─────────┬─────────────────┘  depth, recency
                                ▼
              ┌───────────────────────────────────┐
              │ render under token budget         │  grouped by file, line truncation,
              │ partial / errors / hints         │  honest completeness signalling
              └───────────────────────────────────┘
```

### 2.1 One pass, streaming, killable

The first prototype used the classic two-phase design (`-l`/`-c` to rank, then a
second pass for content). Measurements killed it: every extra `rg` spawn costs
~250 ms here, which dominates small/medium searches and roughly cancels the
benefit of cheaper phase-1 output. The final design runs **one** process and
parses its stdout incrementally:

* kill as soon as 300 candidate files **or** 4000 records **or** 12 MB of output
  **or** the wall-clock deadline is reached;
* whatever arrived before the kill is a valid ranked result and is returned;
* `partial: true` + a reason tells the caller that the result is a prefix, not
  the whole truth.

That single change converts "30 s timeout, zero results" into "0.3–2 s, useful
results, honest completeness flag" for match-dense patterns, while rare patterns
still get the full time budget.

`--heading` plain text instead of `--json` is deliberate: 2.4× less output,
~18× cheaper parsing, and `--max-columns` actually works. `--json` is kept only
for multiline searches, where embedded newlines make the plain format ambiguous.

### 2.2 Search-space reduction

Applied before the first byte is read, so it also removes `open()` cost:

| layer | examples | effect |
|---|---|---|
| default deny dirs | `node_modules .git .venv dist build target vendor __pycache__ .next .bun …` | removes dependency/build trees |
| deny extensions | PDF, images, audio/video, archives, executables, DBs, notebooks' heavy siblings, model weights, source maps | removes ~25 GB of non-text on the test machine |
| lockfile names | `package-lock.json`, `Cargo.lock`, `poetry.lock`, … | removes known match-dense noise |
| size filter | `--max-filesize 2M` | stat-only; skips huge logs/bundles |
| user config | `.smartgrep/ignore` (globs, one per line) | workspace-specific data mirrors, caches |

Increasingly rare exceptions are first-class: a deny pattern is **skipped when
the caller explicitly targets a directory of that name** (e.g. searching a
package inside `node_modules`), and `--all`/`--hidden`/`--no-ignore` restore the
broader search.

### 2.3 Ranking

When 30k files contain `function`, the only question that matters is *which 30
the model should see*. Score signals, in order of weight:

| signal | weight | why |
|---|---|---|
| match count (capped at 5) | +4 per, max +20 | more hits ⇒ more relevant, until it is noise |
| token in basename | +45 | "parse_config" matching `parse_config.py` is almost always the answer |
| token elsewhere in path | +16 | module/dir names carry meaning |
| code extension | +12 | preferred over docs |
| doc / config extension | +7 / +4 | still useful |
| definition-shaped line | +10 per, max +50 | `def name(`, `class Name`, `const x =` — cheapest approximation of "is this a symbol hit" without a parser |
| test/fixture path | −18 | tests are often not what you want |
| generated/vendored/dist path | −30 | never the answer |
| minified bundle name | −50 | never the answer |
| path depth beyond 2 | −2/level | shallower files are usually the canonical ones |
| hidden path component | −25 | dot-dirs are config/meta |
| size > 512 KB / < 256 B | −5 / −3 | huge or empty files are rarely the target |
| modified ≤ 7 d / ≤ 30 d | +8 / +3 | recent work is what agents usually want |

The definition-hit heuristic looks for language keywords (`def class function
func fn interface struct enum impl const let var …`) followed by the pattern
token, or assignment-shaped occurrences. It is deliberately lexical: a real AST
pass (tree-sitter/ctags) costs a parse per file and belongs behind an index or a
subcommand, not in the hot path.

### 2.4 Output budget

Output is grouped by file (one path header instead of repeating the path on
every line), each line is truncated (`--max-line`, default 300 chars), and the
file list is cut to `--max-files`/`--budget` tokens (defaults 30 / 6000). The
cut is explicit (`… N more files not shown`) and followed by hints that steer
the next command, because a model that knows why it was cut can fix its query.

Token estimation is byte-based but CJK-aware: for CJK-heavy workspaces
`bytes/4` badly underestimates token cost.

### 2.5 Failure semantics

| situation | naive wrapper | smartgrep |
|---|---|---|
| unreadable file(s), rg exit 2 | whole call fails | `errors: N`, matches kept, warning hint |
| invalid regex | generic error | `EINVALIDPATTERN` + "use -F" hint |
| output overflow | fail, nothing returned | kill, keep the prefix, `partial: true` |
| timeout | fail, nothing returned | kill, keep the prefix, `partial: true` + reason |
| rg missing | crash / obscure error | `ENOENT_RG` with install instructions |
| nonexistent `--path` | "0 matches" (silently wrong) | `EBADPATH` (a typo must not look like an empty result) |

---

## 3. The algorithm landscape (what we considered and why)

The user's framing was a table of retrieval algorithms: hash tables (O(1) exact),
SIMD + Boyer–Moore (no index), HNSW (semantic), DiskANN (large-scale vector),
DSI (generative retrieval). Mapped onto *agent code search*, that list becomes:

| technique | role in code search | fit here |
|---|---|---|
| **Hash table** | exact symbol/config key lookup: name → locations | great for a *symbol index* (see roadmap), unnecessary for substring search |
| **SIMD + Boyer–Moore / Teddy / Aho–Corasick** | what ripgrep already does; the actual scan engine | already used — no gain from reimplementing |
| **Trigram inverted index** (zoekt, Google Code Search) | regex → required literal trigrams → posting-list intersection → verify candidates | the principled way to make repeated regex search O(candidates); too expensive to build/maintain for an ephemeral CLI, see §3.1 |
| **Suffix array / FM-index** | O(m log n) substring queries over one concatenated corpus | index is 1–2× corpus size; overkill for 0.9 GB and hostile to incremental updates |
| **Bloom filter per file** | cheap probabilistic prefilter: no false negatives, few false positives | viable middle ground; 49k files × 2 KB ≈ 98 MB, ~5–15% false-positive rate → still thousands of file opens; see §3.1 |
| **HNSW / DiskANN / embeddings** | semantic "where is retry handled" | rejected for the default path: needs a model/key, index lifecycle, and **fails silently** (missing index ⇒ confidently incomplete results). Exact-symbol search is better served by exact matching; semantics belongs to the reading phase |
| **DSI / generative retrieval** | model emits the answer path directly | research-stage, hallucination and staleness risk; not a tool primitive |
| **ctags / tree-sitter symbol table** | O(1) definition lookup | best next feature after the daemon (roadmap) |
| **PageRank over reference graph** (aider repo-map) | rank files by centrality | needs repo-wide parse; a lighter version (path/def-hit heuristics) is already in the ranker |
| **Two-phase retrieval** (`-l` then content) | classic funnel | rejected as the default here because a spawn costs 250 ms on this machine; emulated when the caller asks for `--mode files` explicitly |

### 3.1 Would an index actually help?

Cost model for the test machine's 0.9 GB text corpus (49k files):

* **One-time build**: reading 0.9 GB at the measured ~37 MB/s effective
  per-file rate ≈ 25 s; with Defender excluded, roughly a few seconds. Tokenizing
  in Node at ~100–200 MB/s adds ~5–10 s.
* **Trigram postings**: unique-trigram-per-file pairs are ~5–15k per code file
  ⇒ order 100M+ postings for this corpus. Even varint+delta compressed that is
  hundreds of MB, and the query path must decode/intersect them. Not viable for
  a zero-dependency CLI.
* **Per-file Bloom filters**: ~98 MB of index (32768 bits/file at 2 KB), loaded
  on every cold query (~0.2–0.5 s) and 5–15% false positives ⇒ still thousands
  of files opened. Saves maybe 2–4× on a 23 s scan, at the cost of a 100 MB
  artifact and staleness bugs.
* **Symbol index** (definitions only, ~10–20 symbols per file): ~1M records,
  30–60 MB compressed; build is a single streaming pass; lookup is O(1).
  This is the one index whose value/cost ratio is clearly positive.

So: content index = future work behind an explicit `index` command, symbol
index = next feature. The streaming design is the correct *floor* because it is
correct without any index, needs no lifecycle, and cannot silently return
incomplete results for the scope it reports.

### 3.2 The real lever on this machine: process cost

Measured spawn cost (~250 ms) plus Node startup (~260 ms) is a floor of ~0.6 s
for *any* external CLI call. That means the largest remaining win is not a
better algorithm but **amortization**:

* a long-lived search daemon (or an in-process plugin for the agent runtime) that keeps
  the rg child warm, an index in memory, and a directory listing cache;
* a persistent `rg`-like server with an IPC protocol (`search`, `files`, `sym`),
  avoiding Node startup and re-traversal entirely.

This is the top roadmap item, and it is why the CLI is deliberately
stateless/protocol-compatible: the daemon can reuse the same argument format and
ranking code.

---

## 4. Roadmap (ordered by expected value)

1. **Persistent server mode** (`smartgrep serve`): removes ~0.5 s/query fixed cost
   and enables a warm manifest (file list + mtimes) → 2–10× on repeat queries.
2. **Symbol index** (`smartgrep index build`): ctags-lite definition extraction
   (regex, per language), ~1M records, O(1) `sym` lookups; incremental by mtime.
3. **AST scope expansion**: for each hit, return the enclosing function/class
   (grep-ast / probe style) instead of a blind ±N window. Optional tree-sitter
   backend when available, brace/indent heuristic otherwise.
4. **Trigram/Bloom prefilter behind `--index`**: only for users who opt into an
   index and accept its staleness contract; with an explicit `coverage` field in
   the output so it can never silently under-report.
5. **Cross-session cache**: memoize (root, pattern, flags) → file list with mtime
   validation; agents repeat searches often.
6. **Agent-runtime integration**: ship the same ranking as an in-process grep
   tool (replacing the subprocess wrapper), plus a post-tool hook that records
   which results the agent actually read and feeds that back into ranking.
7. **Learned ranking**: after (6), accumulate (query, chosen file) pairs and
   fine-tune weights; the cold-start heuristic ranker is already the fallback.

---

## 5. Evaluation method

`bench/bench.mjs` compares, per scenario:

* **baseline**: `rg --no-config --json --regexp=<p> -- <path>`, 30 s timeout,
  20 MB stdout cap, first 250 match records — the shape of several agent CLIs'
  grep tools.
* **smartgrep**: default invocation (10 s budget, ranked, budgeted output).

Metrics: wall time, completion status, number of result files, matches, output
bytes, estimated tokens, whether a known target file is in the model-visible
result, and whether the result is partial. Scenarios are lifted from the real
failing/slow queries in the session logs (§1.1), so the comparison is not
synthetic. Results are in `bench/last-run.txt` and the README table; the
one honest regression is tiny single-project searches (≈0.7 s vs ≈0.3 s) where
fixed process cost dominates and the baseline is already the right tool — the
skill says to keep using the built-in grep there.

---

## 中文摘要

本文记录 smartgrep 的设计依据与实测数据（Windows 11 / NTFS / 32 核 AMD / Defender 实时保护 / Node 24 / 30GB、约 19 万文件的多项目工作区）：

1. **实测痛点**：解析 227 份 agent 会话日志里的 364 次 grep 调用，p50 397ms、p95 7.8s、8 次撞上 30s 硬超时、13 次失败。三类失败：一个不可读文件让整次搜索失败（rg exit 2 被当成错误）、20MB 输出上限报错、超时丢弃全部部分结果。
2. **时间花在哪**：工作区 30GB，但真正文本只有约 0.9GB / 4.9 万文件；内容扫描耗时随**文件数**而非字节数增长（1GB/7.8k 文件 3s，3GB/8.9k 文件 1.2s，4.9 万小文件 23s）。参考机器上**每个进程启动约 250ms**（杀软/EDR 实时扫描），因此"少起进程"比"换算法"更值钱。
3. **架构**：先砍搜索空间（默认排除 + `--max-filesize`）→ **单次** ripgrep 流式 pass，候选数/字节/截止时间任一超限即 kill 并保留已得结果 → 相关性排序 → token 预算输出。传输用 plain text（比 `--json` 小 2.4×、解析快约 18×，且行截断只在 plain printer 生效）。
4. **算法取舍**：hash 适合符号索引；SIMD/Boyer-Moore 是 rg 本体（无需重造）；trigram/后缀数组/Bloom 预筛对约 0.9GB 语料的建库/维护成本高于收益；HNSW/DiskANN/DSI 不做默认路径——需要 key/生命周期，且索引失效会**静默漏结果**，这是 agent 最坏的失败模式。真正的下一层收益是**常驻 daemon**（摊薄进程成本）与**符号索引**（O(1) 定义查找）。
5. **失败语义**：exit 2 = 部分路径不可读但结果有效；超时 = `partial` 而非错误；坏正则 = 带提示的类型化错误；`--path` 写错直接报错。
