# smartgrep v1.1

**面向 AI agent 的、带查询规划和来源证明的代码搜索（构建在 ripgrep 之上）。**
在又大又杂的工作区里更快找到“该看的那几个文件”：不撑爆上下文，不因一个坏文件超时，
也不把被预算截断的结果冒充完整答案。

**中文** · [English](README.md) · [v1.1 评审](docs/V1.1-REVIEW.md) · [设计](docs/DESIGN.md) · [调研](docs/RESEARCH.md) · [Skill](SKILL.zh.md)

> **v1.0.0 已冻结为只读基线。** v1.1 在 `v1.1` 分支，tag 为 `v1.1.0`；
> 不可变基线仍为 `v1.0.0`（`421d0d2`）。

```
smartgrep plan parseConfig                       # 先推荐作用域
smartgrep sym parseConfig --kind function        # 索引式定义查找
smartgrep search "retry|backoff" --path src --mode files
smartgrep files 'kafka|consumer' --path ~/work   # 路径搜索，支持 OR
smartgrep search 'api[_-]?key' --path notes -C 2 --explain
```

零依赖，Node ≥ 18 + 任意 ripgrep（自动发现，或用 `SMARTGREP_RG` 指定）。
既是 CLI，也是双语 agent skill。

---

## 为什么做 v1.1

v1.0 验证了核心方向：砍噪声、单次流式扫描、保留部分结果、排序、token 预算。
完整评审随后确认了 21 个具体缺陷和若干契约缺口。v1.1 修复它们，并新增四项实用能力：

| 能力 | agent 工作流：以前 → 现在 |
|---|---|
| **真实性 / 覆盖契约** | “0 结果”或截断计数可能被误当成 exhaustive answer → 每个动词都报告 `complete`、`partial`、`partialReason`、`coverage`、observed counts、display truncation、errors |
| **查询规划器** | 猜子项目或直接扫 meta-workspace → `plan` 只用元数据排序作用域，并给出下一条命令 |
| **增量符号索引** | `sym` 每次重扫所有出现位置 → 可验证的定义 postings、冷/热状态、SHA-256 校验、实时回退 |
| **可解释排序** | 分数黑盒、ASCII 路径启发式、元数据不完整 → 加法 `scoreParts`、CJK token、确定性 tie-break、正确的 mtime/size 收集 |

其它修复包括：NUL 分隔传输、严格 glob 优先级、配置发现、安全 rg 缓存、
信号/deadline 处理、非法文件类型错误、精确计数上限语义，以及 `status`/`plan`/`search` 的只读保证。

完整分析：[`docs/V1.1-REVIEW.md`](docs/V1.1-REVIEW.md)。

---

## 实测对比

Process-cold / OS-warm；2 次 warmup + 10 次测量；每次都是新进程。
不可变 v1.0 与 v1.1 在相同输入上对比。

| 场景 | v1.0 | v1.1 | 解读 |
|---|---|---|---|
| 小项目搜索 | ~753 ms median | ~749 ms median | 进程启动噪声范围内，目标文件仍命中 |
| 1000 文件符号查找 | ~1,501 ms median | ~819 ms warm / ~1,383 ms cold build | warm 更快；构建成本单列 |
| 规划器（100 文件 / 3 候选作用域） | — | ~791 ms，推荐正确，0 次内容读取 | 避免昂贵的无域搜索 |
| 大工作区高频词 | ~1,277 ms median | ~1,327 ms median | 无实质退化；两者都诚实标记 partial |
| 符号索引体积 | — | ~72 KB / 1000 文件 | 适合作为本地缓存 |

精确数字与 p95：[`bench/v1.1-comparison.md`](bench/v1.1-comparison.md)。
小项目那一行没有藏起来：慢杀软机器上 Node + ripgrep 进程启动 dominate 小查询，
所以单文件琐事仍应使用内置 grep。

---

## 快速开始

```bash
git clone -b v1.1 https://github.com/HowieRuan/smartgrep
cd smartgrep
node scripts/smartgrep.mjs doctor
node scripts/smartgrep.mjs plan parseConfig
node scripts/smartgrep.mjs sym parseConfig
node scripts/smartgrep.mjs search TODO --path .
node tests/run-tests.mjs                  # 44 个测试
node bench/compare.mjs                    # 所需环境变量见文件
```

安装成命令：

```bash
npm link        # 全局 `smartgrep`
# 或：ln -s "$PWD/scripts/smartgrep.mjs" ~/.local/bin/smartgrep
```

### 作为 agent skill

`SKILL.md`（英文）/ `SKILL.zh.md`（中文）按 Claude Code 风格 skill loader 编写。
把目录复制到 agent 的 skills 目录：

```bash
cp -r . ~/.claude/skills/smartgrep
cp -r . <harness-home>/data/skills/smartgrep
```

然后告诉 agent：*“搜索用 smartgrep，不要用 grep”*。

---

## 命令

| verb | 作用 |
|---|---|
| `search <pattern>` | 流式内容搜索，排序 + 预算 |
| `files <query>` | 路径/文件名搜索；空格=AND，`|`=OR；`--glob` 交给 rg |
| `sym <symbol>` | 增量定义索引，支持 kind/prefix/regex/max |
| `plan [query]` | 只读元数据的作用域推荐 + 下一条命令 |
| `init` | 仅在缺失时创建 `.smartgrep/config.json` 和 `ignore` |
| `index status\|build\|update\|verify` | 真正的索引生命周期；`verify` 用 SHA-256 |
| `doctor` | rg、工作区、Defender、配置、索引、规划器体检 |

### 真实性契约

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

- `complete=false`：答案不 exhaustive。
- `displayTruncated=true`：扫描完成，但渲染页被截断。
- `observedCounts=true`：计数描述观察到的候选，不是总量。
- 预算 kill 不再被误报为“文件不可读”。

### 配置

`smartgrep init` 会创建：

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

优先级：**CLI > 最近项目配置 > 默认值**。未知 key 警告；非法值直接 `EBADCONFIG`。
`init` 不覆盖已有文件。

### 符号索引

```bash
smartgrep index build --path .
smartgrep sym parseConfig --kind function --max 10
smartgrep sym parseConfig --prefix
smartgrep sym '^parse.*' --regex
smartgrep index verify --path .       # SHA-256，只读
smartgrep sym parseConfig --no-index  # 实时搜索回退
```

索引是词法、增量的。输出 coverage、policy hash、generation、excluded files、
verification mode。它是候选加速器，不是 parser：负结果始终建议用 `search` 复核。

---

## 一屏看懂设计

- **搜索空间优先**：安全 deny + size cap + config/ignore。
- **NUL 分隔传输**：路径中的冒号、数字前缀、换行、CRLF、非法 UTF-8 不再歧义。
- **单次流式 pass**：candidate/record/byte/deadline 预算，保留部分结果。
- **先规划再扫描**：项目标记 + 路径 token + 代码密度。
- **只索引符号**：mtime/ctime + SHA-256、policy hash、原子写、损坏恢复、实时回退。
- **可解释排序**：加法分量、CJK、确定性 tie-break。
- **默认不用 embedding**：精确搜索不能静默漏结果。

细节：[`docs/DESIGN.md`](docs/DESIGN.md)、[`docs/V1.1-REVIEW.md`](docs/V1.1-REVIEW.md)。

---

## 局限

- **PARTIAL 就是不完整**。要 exhaustive，用 `--thorough`、缩小 `--path`，或先看 `coverage`。
- **token 预算是近似值**，并且至少保留一个文件。
- **符号提取是词法启发式**，不是完整 parser；负结果不是“不存在”的证明。
- **进程固定成本**仍在；daemon / in-process plugin 是后续工作。
- **含换行的路径**由 NUL 传输处理；heading parser 使用标准空行分隔，极少数文件名本身含空行时，
  单文件/多行模式应使用 JSON 传输。
- 暂无语义搜索、完整内容索引、结果缓存、学习式排序。

## Roadmap

1. 常驻 daemon / in-process plugin。
2. 超大 monorepo 的分片符号索引。
3. 可选 tree-sitter 的 AST 作用域展开。
4. exact-realpath 去重，再做可验证结果缓存。
5. 显式 open-file feedback 作为有限 tie-breaker。

## License

MIT。构建于 [ripgrep](https://github.com/BurntSushi/ripgrep)（Unlicense/MIT）。

## 致谢

ripgrep 文档/issue、Claude Code 公开 Grep schema、Gemini CLI `ripGrep.ts`、Codex vendored rg、
OpenCode、[ast-grep](https://github.com/ast-grep/ast-grep)、[comby](https://github.com/comby-tools/comby)、
[zoekt](https://github.com/sourcegraph/zoekt)、[universal-ctags](https://github.com/universal-ctags/ctags)、
[aider repo-map](https://aider.chat/docs/repomap.html)、[probe](https://github.com/probelabs/probe)。
