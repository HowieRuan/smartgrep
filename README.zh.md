# smartgrep

**给 AI agent 用的代码/文本搜索（构建在 ripgrep 之上）。** 在又大又杂的工作区里，它比裸的 `rg --json` 包装层更快找到"该看的那几个文件"：不撑爆上下文窗口，也不会因为一个坏文件就让整次搜索失败。

**中文** · [English](README.md) · [设计文档](docs/DESIGN.md) · [调研](docs/RESEARCH.md) · [Skill](SKILL.zh.md)

```
smartgrep search "retry|backoff" --path src --mode files
smartgrep sym parseConfig
smartgrep files middleware
smartgrep search 'api[_-]?key' --path notes -C 2
```

交付形态：**单文件、零依赖的 Node CLI**，外加一份教 agent 何时用哪种模式的 skill（[`SKILL.md`](SKILL.md) 英文 / [`SKILL.zh.md`](SKILL.zh.md) 中文）。

---

## 为什么做这个

起因是对一次真实 agent 会话做了埋点统计：364 次 grep 调用，p50 397ms，**p95 7.8s、8 次撞上 30s 硬超时、13 次直接失败**——在一个 30GB / 约 19 万文件的多项目工作区里。失败原因并不离奇：

| 裸 `rg` 包装层的做法 | 后果 |
|---|---|
| 把 ripgrep 的 exit code 2 当成失败 | 一个被锁文件/坏软链就让**全部命中**被丢弃 |
| stdout 上限 20MB | 宽 pattern 变成 `output overflow` 报错，而不是结果 |
| 30s 超时直接 kill | 超时把已经拿到的部分结果全部扔掉 |
| 搜索 `node_modules`、`.git`、PDF、数据库、缓存 | 20–60s 花在根本不可能有答案的字节上 |
| 按目录顺序返回 | 模型看到的前 250 条可能是最差的 250 条 |
| 没有输出预算 | 一个单词的查询吐出几百万 token |

smartgrep 在成本最低的层面逐条修掉：

1. **先砍搜索空间，再读文件。** 默认排除依赖/构建/VCS/缓存目录、二进制/媒体/数据类扩展名、锁文件、source map、压缩产物，再加 `--max-filesize`（stat 级过滤，不读内容）。在参考工作区里，30GB 中真正可读的文本只有 **0.9GB / 4.9 万文件**，这一层同时省掉了大扫描里占主导的 per-file `open()` 成本。
2. **一次 ripgrep 进程，流式处理。** 输出边到边解析，达到候选数/字节/墙钟任一预算就 kill 子进程；已拿到的结果照常返回，并诚实地标 `partial: true` + 原因——绝不静默丢失。
3. **排序，而不是倾倒。** 路径/文件名相关性、代码优先于文档、定义行加权、测试/生成物/深层路径降权、近期修改加权。
4. **给输出做预算。** 按文件分组、行截断、token 预算（默认约 6000），并附上"下一步该怎么查"的提示。

---

## 实测对比

真实的查询形态（来自 agent 日志），同机、热缓存。可自行复现：`SMARTGREP_BENCH_ROOT=<工作区> node bench/bench.mjs`。

| 场景 | 旧方式（rg --json，30s，20MB） | smartgrep（10s 预算） | 提速 | 旧 token | 新 token |
|---|---|---|---|---|---|
| 多项目工作区·罕见词 | 30.1s 超时 | 10.6s 部分 | 2.8× | 33k | 2.4k |
| 同工作区·忽略大小写 | 30.1s 超时 | 10.6s 部分 | 2.8× | 27k | 2.3k |
| 同工作区·高频词 | 30.1s 超时 | **1.9s** 部分 | **16×** | 4.8M | 2.7k |
| 大笔记树·alternation 正则 | 10.0s | 3.1s | 3.2× | 7.3k | 1.1k |
| 大型已安装依赖树 | 30.1s 超时 | 4.3s 部分 | 7.1× | 1.5M | 2.6k |
| 小项目目录（诚实的退步） | 287ms | 749ms | 0.4× | 432 | 53 |

*小项目那一行是真的：参考机器上任何外部 CLI 的启动下限约 0.6s（Node 启动 + ripgrep 进程），所以单文件/极小目录继续用内置 grep 更好——skill 里也这么写。* 方法与代码：[`bench/bench.mjs`](bench/bench.mjs)；分析：[`docs/DESIGN.md`](docs/DESIGN.md)。

最该盯住的两个数字：高频词 **1.9s vs 30.1s**，以及 **4,800,000 → 2,700 token**。这不是"更快的 ripgrep"，而是"agent 不再为它永远不会读的结果付钱"。

---

## 快速开始

需要 **Node ≥ 18** 和任意 ripgrep 二进制（会从 `PATH`、打包的 `@vscode/ripgrep`、Codex 的 vendored `rg` 自动发现，或用 `SMARTGREP_RG` 指定）。

```bash
git clone https://github.com/HowieRuan/smartgrep
cd smartgrep
node scripts/smartgrep.mjs doctor         # 检查 rg 与工作区形态
node scripts/smartgrep.mjs search TODO --path .
node tests/run-tests.mjs                  # 19 个测试
node bench/bench.mjs                      # 基准测试
```

安装成命令：

```bash
npm link        # 全局 `smartgrep`
# 或：ln -s "$PWD/scripts/smartgrep.mjs" ~/.local/bin/smartgrep
```

### 作为 agent skill

`SKILL.md`（英文）/ `SKILL.zh.md`（中文）按 Claude Code 风格的 skill 加载器编写（YAML frontmatter + 指令）。把目录复制到 agent 的 skills 目录：

```bash
cp -r . ~/.claude/skills/smartgrep        # Claude Code / 兼容的 agent
cp -r . <harness-home>/data/skills/smartgrep   # 有全局 skills 目录的 harness
```

然后告诉 agent：*"搜索用 smartgrep，不要用 grep"*——skill 里有决策树、查询配方和反模式。

---

## 命令

| verb | 作用 |
|---|---|
| `search <pattern>` | 内容搜索（默认 verb） |
| `files <query>` | 按路径/文件名找文件——比内容搜索便宜 10–100 倍 |
| `sym <symbol>` | 定义查找（限定代码扩展名 + 定义行加权） |
| `doctor` | rg 定位、工作区规模、Defender 状态、配置建议 |
| `index status\|build` | 查看搜索配置（按设计不建内容索引） |

常用参数：`--path`、`--include '*.py'`、`--exclude dir`、`--mode auto\|files\|count\|lines\|context`、`-C`、`-F`、`-i`、`-w`、`-U`、`--max-files`、`--max-per-file`、`--budget`、`--timeout`、`--thorough`、`--json`、`--stats`。完整列表：`smartgrep help`。

`--json` 输出面向后续程序化处理：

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

## 一屏看懂设计

* **搜索空间优先**：默认排除规则 + `--max-filesize` + 每个工作区可选的 `.smartgrep/ignore`。
* **单次流式 pass**：候选数/字节/截止时间任一超限即 kill，保留部分结果。
* **纯文本传输**：`--heading -n --max-columns` 比 `--json` 小 2.4×、解析快约 18×，而且只有这个 printer 的行截断真正生效。
* **排序**：信号与权重见 [`docs/DESIGN.md`](docs/DESIGN.md) §2.3。
* **诚实的失败语义**：exit 2 = "部分路径读不了，结果仍有效"；超时 = `partial` 而非错误；坏正则 = 带 hint 的类型化错误；`--path` 写错会直接报错而不是假装"没匹配"。
* **不做内容索引、不做向量**：索引要全量读一遍建库、要维护生命周期、失效时会**静默漏结果**；0.9GB 文本下"流式 + 限域"更快到正确答案。trigram/Bloom/HNSW 的成本模型见 [`docs/DESIGN.md`](docs/DESIGN.md) §3。

对其它 agent 的调研（Claude Code 工具 schema、Gemini CLI 源码、Codex 的 vendored rg、OpenCode、ast-grep、zoekt、ctags、aider repo-map、MCP server）与取舍：[`docs/RESEARCH.md`](docs/RESEARCH.md)。

---

## 局限（提 issue 前请先读）

* **PARTIAL 就是"不完整"**：它是有效前缀，不是完整答案；需要完整性时用 `--thorough` 或缩小 `--path`。
* **固定的进程成本**：在进程启动慢的机器上（杀软/EDR 可让每次启动约 250ms），小搜索打不过进程内的 grep。常驻 server 模式是 roadmap 里的答案。
* **按行匹配/计数**：一次匹配行算一次，不按出现次数。
* **没有语义搜索**："重试逻辑在哪"要靠排序 + 阅读阶段，本工具只负责找候选。
* `--json` 只在多行/单文件搜索时作为内部传输；对外的 `--json` 是给调用方消费的。

## Roadmap

1. `smartgrep serve`：常驻 daemon（省掉每次查询约 0.5s 的进程成本，支持热清单与跨会话缓存）。
2. 符号索引（ctags-lite，按 mtime 增量）→ O(1) 的 `sym` 查询。
3. AST 作用域展开：返回命中所在的整个函数/类，而不是盲目的 ±N 行（grep-ast / probe 思路）。
4. 可选的 trigram/Bloom 预筛（`--index`），并显式报告覆盖范围，保证绝不静默漏结果。
5. 给 agent runtime 做 in-process 插件：把同一套排序直接做成内置 grep 工具，而不是外部 CLI。

## License

MIT。构建于 [ripgrep](https://github.com/BurntSushi/ripgrep)（Unlicense/MIT）。

## 致谢

ripgrep 的文档/issue、Claude Code 公开的 Grep 工具 schema、Gemini CLI 的 `ripGrep.ts`、Codex 的 vendored rg、OpenCode、[ast-grep](https://github.com/ast-grep/ast-grep)、[comby](https://github.com/comby-tools/comby)、[zoekt](https://github.com/sourcegraph/zoekt)、[universal-ctags](https://github.com/universal-ctags/ctags)、[aider repo-map](https://aider.chat/docs/repomap.html)、[probe](https://github.com/probelabs/probe)。
