---
name: smartgrep
description: 面向 AI agent 的代码/文本搜索（ripgrep 之上的查询规划、增量符号索引、可解释排序、诚实覆盖报告、token 预算）。当需要 grep、搜代码、找符号定义、找文件、搜日志/笔记，或内置 grep 变慢、超时、结果太多、报错时使用。触发词：grep、搜索、找定义、找文件、全文检索、超时、结果太多、代码定位。
whenToUse: 需要在仓库/工作区里做任何文本或代码检索时；尤其是大多项目工作区、重复符号查找、关心完整性、需要相关性排序并控制上下文预算的场景。
---

# smartgrep v1.1 — 给 agent 用的搜索

内置 grep 是“一次性全量扫描 + 截断”。smartgrep 补上 agent 通常要临时拼起来的能力：
**先规划作用域 → 砍噪声 → 单次流式扫描 → 符号索引 → 可解释排序 → 诚实报告覆盖范围**。

CLI（在 skill 目录下运行；`smartgrep` 是同一个文件的别名）：

```bash
node scripts/smartgrep.mjs <verb> ...
```

动词：`search`（默认）、`files`、`sym`、`plan`、`init`、`index`、`doctor`。

---

## 0. 30 秒决策树

```
要找的是…
├─ 文件/路径/目录名             → smartgrep files <query>
├─ 函数/类/变量在哪定义          → smartgrep sym <name>
├─ 文本/代码/日志/配置里出现      → smartgrep search <pattern> --path <子目录>
├─ 不确定哪个项目负责           → smartgrep plan <query>
└─ 证明某个符号确实不存在        → smartgrep search <name> --thorough --mode files
```

**永远先想范围，再想正则。** `--path` 指对子项目，值 10–100×。
在 meta-workspace 里先跑 `plan`；它只读元数据，不读内容。

---

## 1. 七条铁律

1. **大搜索必须限域**：加 `--path` 或 `--include`。不熟悉的工作区先 `doctor` / `plan`。
2. **看 `complete`/`coverage`，不只看计数**：`complete=false` 答案不 exhaustive；
   `displayTruncated` 与扫描截断是两回事。
3. **定义用 `sym`，出现位置用 `search`**：符号索引增量、带覆盖报告；负结果仍建议用 `search` 复核。
4. **宽 pattern 先 `--mode files`**：确认文件后再加 `-C`。
5. **命中后直接 `read` 文件**：不要对同一个 pattern 反复搜。
6. **多文件搜索别用 shell `grep`/`rg`/`findstr`**：会丢掉规划、排序、预算、NUL 安全路径和容错。
7. **别 `| head`**：用 `--max-files`、`--offset`、`--budget`。

---

## 2. 命令速查

```bash
# 内容搜索
smartgrep search "TODO\b" --path src --include '*.py'
smartgrep search "retry|backoff" --path . --mode files
smartgrep search "panic" --path . --mode count
smartgrep search "def main" --path . -C 3
smartgrep search -F "a.b(c)" --path .
smartgrep search -i "timeout" --path .
smartgrep search -w "id" --path .
smartgrep search -U 'BEGIN[\s\S]*?END' --path .

# 文件/路径（空格=AND，|=OR；--glob 交给 ripgrep）
smartgrep files webpack --path .
smartgrep files 'kafka|consumer' --path ~/work
smartgrep files '*.test.ts' --glob '*.test.ts'

# 规划 + 符号
smartgrep plan parseConfig
smartgrep sym parseConfig
smartgrep sym parseConfig --kind function --max 10
smartgrep sym parseConfig --prefix
smartgrep sym '^parse.*' --regex
smartgrep sym parseConfig --no-index

# 配置 / 索引 / 体检
smartgrep init
smartgrep index status
smartgrep index build
smartgrep index update
smartgrep index verify
smartgrep doctor
```

### 常用参数

| 参数 | 用途 |
|---|---|
| `--path` | 搜索范围；大工作区几乎必填 |
| `--include` / `--exclude` | 白名单 / 额外排除；安全 deny 始终优先 |
| `--mode files\|count\|lines\|context` | 输出形态 |
| `--max-files`、`--offset` | 分页 |
| `--budget`、`--timeout` | 输出 / 墙钟预算 |
| `--thorough` | 25s + 更大上限；仍要看 `complete` |
| `--full-scan` | 关闭 2 MiB 文件大小上限 |
| `--explain` | 加法分数分量 |
| `--include-tests` | 关闭测试/ fixture 路径惩罚 |
| `--json` | 带 coverage 的结构化结果 |

---

## 3. 真实配方

```bash
# 函数在哪定义 / 调用？
smartgrep sym parse_config --path .
smartgrep search '\bparse_config\s*\(' --path . --mode files

# 错误信息从哪来？
smartgrep search 'ECONNREFUSED|connection refused' --path src

# 配置键 / 环境变量在哪用？
smartgrep search 'API_TOKEN|WEB_TOKEN' --path . --mode files

# 该搜哪个项目？
smartgrep plan 'rate limit' --path ~/work

# 只看最近的实现
smartgrep search 'def handle_' --path . --sort mtime --max-files 10

# 证明不存在（完成声明必须 complete=true）
smartgrep search 'myOldFunction' --path . --thorough --mode files --json

# 翻页
smartgrep search 'TODO' --path . --mode files --offset 50 --max-files 50
```

---

## 4. 读懂输出

```
smartgrep: 32 files / 46 matches · 1.2s
src\parser.py  ×3  [1 def]  [score=87 density+12 basename+45 definition+10 ...]
  12: def parse_config(...)
  88: ...
… 12 more files not shown
hint: ...
```

- `PARTIAL:…`：扫描提前停，有效但不完整。
- `INCOMPLETE:…`：扫描完成，但部分路径不可读。
- `complete=true`：扫描完成且没有不可读路径。
- `displayTruncated=true`：扫描完成，渲染被截断。
- `×5+`：达到每文件上限，`countCapped=true`。
- `[N def]`：命中行像定义。
- `scoreParts`：所有分量之和 = `score`。
- 退出码：`0` 正常（含无命中/部分结果）；`2` 参数/正则/配置错误；`3` 找不到 rg。

---

## 5. 符号索引契约

```bash
smartgrep index build --path .
smartgrep sym parseConfig --kind function
smartgrep index verify --path .     # SHA-256，只读
```

- 当前文件列表始终来自 ripgrep，新增文件不会隐形。
- 修改/新增文件重解析，删除文件剪枝。
- policy hash 覆盖版本、root、索引上限、hidden/ignore/follow、excludes、config root、默认 deny。
- 查询级 `--include/--exclude/--hidden/--no-ignore/--follow/--type` 会禁用索引，走实时搜索。
- 超时 / 文件上限 / 不可读 / 缓存损坏 → 实时回退。
- coverage 明确 `semantic:"lexical-heuristic"`、`verification:"metadata"`。
- 索引负结果是**候选**，不是“不存在”的证明。

---

## 6. 配置与大工作区

`smartgrep init` 仅在缺失时创建 `.smartgrep/config.json` + `ignore`。
优先级：**CLI > 最近项目配置 > 默认值**。

```
# <workspace>/.smartgrep/ignore
vendor-mirror
build-output
*.generated.ts
```

Windows Defender 实时保护会让每次文件打开变贵；`doctor` 会报告状态。
管理员一次性排除：

```powershell
Add-MpPreference -ExclusionPath "<workspace>"
```

高频词必须限域：`function`、`TODO`、`import`、`test`、`error`。

---

## 7. 反模式

| 反模式 | 改为 |
|---|---|
| meta-workspace 根上无域搜索 | 先 `plan`，再 `--path` |
| 把 `0 files` 当成不存在证明 | 看 `complete`；用 `--thorough` / 实时搜索 |
| `PARTIAL` 后原样重跑 | 缩范围或提高预算 |
| 用 `\b` 匹配中文 | 直接搜字面量 |
| 用 `.` 当字面量 | `-F` 或 `\.` |
| 搜到后不读、继续换 pattern | `read` 命中文件 |
| shell grep / `Select-String` | smartgrep |
| 整段 grep 输出贴进上下文 | `--max-files 10 --budget 3000` |

---

## 8. 何时用内置 grep

- 单文件/极小目录，只要几行。
- 你自己知道怎么配的高级 rg 参数（`--pre`、压缩搜索、自定义 `--type-add`）。
- 其它情况 → smartgrep。

## 9. 排障

```bash
smartgrep doctor
smartgrep search x --path . --json
SMARTGREP_RG=/path/to/rg node scripts/smartgrep.mjs ...
SMARTGREP_DEBUG=1 node scripts/smartgrep.mjs ...
```

源码 / 评审 / 基准：`README.zh.md`、`docs/V1.1-REVIEW.md`、`docs/DESIGN.md`、`bench/`。
