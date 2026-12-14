# What other agents and tools do (and what smartgrep borrowed)

A survey done while designing this tool, with the explicit goal of stealing
ideas rather than inventing everything. Claims are marked as **verified** when
checked against primary sources locally or in the upstream repo, otherwise
they are attributed and treated as directional.

> 中文摘要见文末（Summary in Chinese at the end）。
>
> **v1.1 note:** the survey below informed the original design. v1.1's planner,
> symbol index and coverage contract are evaluated in
> [`V1.1-REVIEW.md`](V1.1-REVIEW.md).

## 1. Claude Code

**Verified locally** from the installed package's type definitions
(`@anthropic-ai/claude-code@2.1.251`, `sdk-tools.d.ts`), the Grep tool input is:

| param | meaning |
|---|---|
| `pattern`, `path`, `glob`, `type` | same as ripgrep |
| `output_mode` | `content` \| `files_with_matches` \| `count`, **default `files_with_matches`** |
| `-A`/`-B`/`-C`/`context`, `-n`, `-i`, `-o` | classic grep knobs |
| `head_limit` | default 250, `0` = unlimited |
| `offset` | pagination (`tail -n +N \| head -N`) |
| `multiline` | `rg -U --multiline-dotall` |

And from the binary's embedded prompt strings: *"A powerful search tool built on
ripgrep"*. The public prompt archive
[Piebald-AI/claude-code-system-prompts](https://github.com/Piebald-AI/claude-code-system-prompts)
reports the guidance "ALWAYS use Grep for search tasks. NEVER invoke `grep` or
`rg` as a Bash command" and a separate read-only search subagent ("broad fan-out
searches … you only need the conclusion, not the file dumps … reads excerpts
rather than whole files").

**Borrowed:**
* file-list-first is the correct default for broad queries → `--mode files`;
* pagination → `offset` is not implemented (budget + narrowing covers the same
  need) but `--max-files/--budget` serve the same purpose;
* "ban raw shell grep" → the skill says the same.

**Not borrowed:** Claude Code's default `head_limit` still emits up to 250
matches of content in `content` mode, which is exactly the 20–40k-token output
we try to avoid; and its tool has no built-in excludes, so agents must remember
`node_modules` themselves.

## 2. Gemini CLI (open source, Apache-2.0)

The best public reference implementation:
[`packages/core/src/tools/ripGrep.ts`](https://github.com/google-gemini/gemini-cli).
Verified techniques from its source/report:

* `DEFAULT_TOTAL_MAX_MATCHES = 100`, `DEFAULT_SEARCH_TIMEOUT_MS = 30000`;
* parses `--json` records **incrementally and breaks at `maxMatches`** (early
  termination instead of buffering to completion);
* `--max-count` per file, `--threads 4`, `--glob '!…'` noise excludes;
* `names_only` mode (file list only);
* adaptive context: exactly 1 match → re-run with ±50 lines; 2–3 matches →
  ±15 lines (source comment claims ~10% fewer agent turns in SWE-bench —
  internal, unverified, but directionally sensible);
* per-line truncation (2000 chars) and a 64 KB stored-output cap;
* timeout errors *teach the model* to narrow `dir_path`/`include_pattern`.

**Borrowed:** incremental parse + early termination, per-file match cap, line
truncation, file-list mode, error messages that coach. **Changed:** we stream
plain text instead of JSON (2.4× smaller, 18× cheaper to parse, and
`--max-columns` works there), use one pass instead of a separate skill, and
replace the 30 s hard timeout with a budget that returns partial results.

## 3. OpenAI Codex CLI

**Verified locally:** `@openai/codex` ships a
[dotslash](https://github.com/oxidecomputer/dotslash)-managed **ripgrep 15.1.0**
(`bin/rg`) and prepends `vendor/<triple>/path/` to `PATH` before launching the
agent binary, so the model's shell commands find `rg`. Codex's docs tell the
model to prefer `rg` over `grep`.

**Takeaway:** Codex has no dedicated grep tool — it relies on the model driving
ripgrep and its own sandbox. That works because the *model* supplies caps; agents
without that discipline produce exactly the failure modes in `docs/DESIGN.md`
§1. It also confirmed the idea of vendoring a pinned rg binary rather than
depending on the host — smartgrep auto-detects packaged rgs the same way.

## 4. OpenCode

MIT, ripgrep-based tool, same family: pattern/path/glob, `max_results`, output
as file+line+text. No published design rationale found; useful mainly as
evidence that "one search tool + a separate read-range tool" is the convergent
shape. smartgrep follows it (`search`/`files` vs the agent's own `read`).

## 5. Structural / syntax-aware search

* **ast-grep** ([17.1k★, MIT](https://github.com/ast-grep/ast-grep)):
  parses the pattern *as code* and matches tree-sitter subtrees with
  metavariables; `--strictness smart` ignores trivia; `-k/--kind` accepts
  tree-sitter kinds and ESQuery selectors; YAML rules add relational operators
  (`inside`, `has`, `precedes`). Docs: [how it works](https://ast-grep.github.io/advanced/how-ast-grep-works),
  [CLI](https://ast-grep.github.io/reference/cli/run). Complexity: parsing per
  file, no type info. **Decision:** opt-in escape hatch, not the hot path.
  Roadmap item "AST scope expansion" is the highest-value part of it.
* **comby** ([2.7k★, Apache-2.0](https://github.com/comby-tools/comby)):
  parser-free structural holes `:[x]` via balanced delimiters — 80% of ast-grep's
  precision for a fraction of the weight, but fails on indentation-sensitive
  languages. Interesting, not adopted.
* **semgrep**: rules-as-data plus dataflow; slower as a CLI. Not adopted.
* **Aider's `grep-ast`**: given files, return *definitions plus enclosing scope*
  instead of ±N lines — best information-density-per-token idea in the survey.
  → roadmap item 3.

## 6. Symbol / index-based search

* **universal-ctags** ([7.3k★, GPL-2.0](https://github.com/universal-ctags/ctags)):
  one line per symbol, O(1) "where is X defined". GPL → shell out, never link.
  smartgrep's `sym` command currently approximates this with a definition-regex
  ranking boost; a ctags-lite index is roadmap item 2.
* **Sourcegraph zoekt** ([2.1k★, Apache-2.0](https://github.com/sourcegraph/zoekt)):
  trigram index + boolean query language, ranking signals including "match is on
  a symbol" and optional ctags/BM25. The **symbol-hit ranking boost** is cheap
  and portable — implemented lexically in `scoreFile`.
* **livegrep**: RE2 linear-time regex over a git-history index. Not portable to
  a single-shot CLI.
* **aider repo-map** ([docs](https://aider.chat/docs/repomap.html),
  [design post](https://aider.chat/2023/10/22/repomap.html)): files = nodes,
  cross-file references = edges, PageRank, boost files already in the chat,
  emit signature lines under a token budget (`--map-tokens`, 1k default).
  The *transferable* part — "rank files, not matches" and "emit signatures, not
  bodies" — is the backbone of smartgrep's ranking and output shaping.

## 7. Dense / semantic retrieval — deliberately rejected

CORE-Bench (EMNLP 2026 main, [arXiv:2606.11864](https://arxiv.org/abs/2606.11864))
reports dense retrieval collapsing from snippet to repo level (Qwen3-8B NDCG@10
71.7 → 20.3 on issue-to-edit localization) and fixes it with supervised
fine-tuning on repo-level data, not a better index. Independently: an embedding
index needs an API key, a build/refresh lifecycle, and — worst failure mode for
an agent — **silent incompleteness when stale**. HNSW/DiskANN are the right
tools for semantic search over millions of chunks; they are not better than
ripgrep at "find the literal `enableAutoCommit`".

HNSW ([Malkov & Yashunin](https://arxiv.org/abs/1603.09320)) and DiskANN
([Subramanya et al.](https://suhasjs.github.io/files/diskann_neurips19.pdf))
therefore stay out of the default path; the design note §3.1 explains why even a
*lexical* index is a poor cost/benefit here and what would change that (daemon +
symbol index + optional trigram prefilter).

## 8. MCP servers / skill ecosystem

Anthropic's [anthropics/skills](https://github.com/anthropics/skills) ships no
search/grep skill (18 skills, docx/pdf/pptx/xlsx/mcp-builder/...; GitHub API
reports `license: null`, so its content is not safely vendorable). Third-party
rg skills are prose ("use rg, don't read whole files") — cheap, low ceiling.
Closest tools: [mcollina/mcp-ripgrep](https://github.com/mcollina/mcp-ripgrep)
(minimal schema), [probelabs/probe](https://github.com/probelabs/probe)
(ripgrep + tree-sitter, returns enclosing AST block),
[MinishLab/semble](https://github.com/MinishLab/semble) (claims "99% fewer tokens
than grep+read" — vendor marketing, unverified).

**Conclusion:** there is no canonical published "agent grep" design to copy;
the convergent shape is `search(pattern, path, glob, max_results)` returning
file+line+excerpt plus a separate read tool. smartgrep adds the parts that were
missing everywhere: default noise excludes, honest partial results, ranking, and
token budgeting.

## 9. ripgrep internals (the engine we stand on)

From the [ripgrep README](https://github.com/BurntSushi/ripgrep) and docs
(`--help`, [GUIDE](https://github.com/BurntSushi/ripgrep/blob/master/GUIDE.md),
[FAQ](https://github.com/BurntSushi/ripgrep/blob/master/FAQ.md)):

* default engine = finite automata (`regex` crate), linear time, no
  backreferences/lookaround, so agent-generated patterns cannot cause classic
  ReDoS unless `-P/--pcre2` is reachable (+38% time);
* 0.082 s for a word search over the Linux kernel tree; high *match counts*
  dominate cost ("`rg the` → 83.5M matches in 6.9 s");
* `--json` implicitly enables statistics collection; `-l`/`--count` skip it;
* `--vimgrep` is quadratic for multi-match lines (the project says to prefer
  `--json` for editors) — [#2505](https://github.com/BurntSushi/ripgrep/issues/2505)
  shows an 18 GB RSS blow-up for match-dense output;
* `--max-count`, `--max-bytes`, `--max-filesize`, `--max-depth` are the cheap
  early-exit levers;
* ignore-file pathologies exist: a `.gitignore` with >3000 patterns once made a
  search 3500× slower ([#134](https://github.com/BurntSushi/ripgrep/issues/134)).
* large alternations hit the 10 MiB regex limit
  ([#362](https://github.com/BurntSushi/ripgrep/issues/362),
  [#2712](https://github.com/BurntSushi/ripgrep/issues/2712)) — `-F` is the
  documented workaround; smartgrep auto-literalizes plain patterns and reports
  the error with a hint.

**Adopted:** all of the above informed the argv construction, the plain-text
stream, the early-exit caps, and the decision to never enable PCRE2/multiline by
default.

---

## 中文摘要（Summary in Chinese）

调研目标：不重复造轮子，找出其它 agent/工具里值得"偷"的做法。

- **Claude Code**（本机安装包的 `sdk-tools.d.ts` 实证）：Grep 工具 `output_mode` 默认 `files_with_matches`、`head_limit=250`、`offset` 分页、`multiline` 可选 → "先文件列表"是正确默认；但它没有默认排除规则。
- **Gemini CLI**（Apache-2.0 开源）：增量解析 + 达到 maxMatches 立刻停止、`--max-count`、自适应上下文（1 个命中→±50 行）、超时错误会"教模型缩小范围"。
- **Codex CLI**：vendor 了 ripgrep 15.1.0 放进 PATH，让模型用 shell 调 rg（无专用工具、无预算）。
- **OpenCode**：同类 rg 工具；"一个 search + 一个 read-range"是收敛形态。
- **结构化检索**：ast-grep（tree-sitter，按代码结构匹配）、comby（平衡定界符 holes）、semgrep；解析成本高，适合作为 opt-in 逃生口。
- **索引/排序**：zoekt（trigram 索引 + 符号命中加权）、universal-ctags（O(1) 定义表）、aider repo-map（引用图 PageRank + 签名行）、livegrep。
- **语义检索**：CORE-Bench 显示 repo 级稠密检索明显弱于片段级；HNSW/DiskANN 需要 key 与生命周期，且失效会静默漏结果 → 不作为默认路径。
- **官方 skills**：Anthropic 的 skills 仓库没有 grep/search skill，也没有 LICENSE，因此没有可直接照搬的规范。

**借鉴结论**：文件列表优先、增量解析+早停、自适应上下文、错误信息教模型、按文件分组、token 预算、符号命中加权；**拒绝**默认向量化、PCRE2、索引强依赖。具体实现见 `docs/DESIGN.md`。
