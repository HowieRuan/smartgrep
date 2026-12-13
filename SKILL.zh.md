---
name: smartgrep
description: 面向 agent 的代码/文本搜索 CLI（ripgrep 之上的预算化、流式、排序版）。当需要 grep、搜代码、找符号定义、找文件、搜日志/笔记，或内置 grep 变慢、结果太多、超时、报错时使用。触发词：grep、搜索、搜一下、找一下、在哪定义、在哪个文件、全文检索、search code、find symbol、太久/超时/结果太多。
whenToUse: 需要在仓库/工作区里做任何文本或代码检索时（含中文文档、JSON、配置、日志）；特别是工作区很大（>1GB 或多项目父目录）、内置 grep 慢或超时、需要结果按相关性排序且控制在上下文预算内、或需要「先文件列表再细节」的两段式检索时。
---

# smartgrep — 给 agent 用的搜索

内置 `grep` 工具是「一次性全量扫描 + 截断」，在**大工作区**里会慢、会超时、会在遇到坏文件时整体失败，也从不排序。
`smartgrep` 把搜索拆成三件事：**先砍搜索空间 → 流式收集并按时/按量停 → 按对 agent 有用的信号排序并卡 token 预算**。

CLI（在 skill 目录下运行；`smartgrep` 是同一个文件的别名）：

```bash
node scripts/smartgrep.mjs <verb> ...
```

`<verb>` 只有五个：`search`（默认，可省略）、`files`、`sym`、`doctor`、`index`。

---

## 0. 30 秒决策树

```
要找的是…
├─ 文件/路径/目录名            → smartgrep files <关键词>
├─ 某函数/类/变量/常量在哪定义   → smartgrep sym <名字>
├─ 一段文本/代码/日志/配置里出现 → smartgrep search <pattern> [--path <子目录>]
└─ 不确定关键词                → 先 files 猜路径，再 search
```

**永远先想「范围」再想「正则」**：`--path` 指到具体子项目，比任何 flag 都快 10–100 倍。

---

## 1. 五条铁律

1. **必须限域**。在 meta-workspace（多项目父目录）里**永远**加 `--path`（或 `--include '*.py'`）。先跑 `smartgrep doctor` 看它多大：会给出文件数/文本体积/Defender 状态/建议。>5000 文本文件就该限域。
2. **先 `--mode files` 再 `lines`**（宽泛 pattern 时）。第一轮只要「哪几个文件命中」，第二轮再带 `-C` 看细节，比一次吐出 250 行省 10–50 倍 token。
3. **看到 `PARTIAL` 要读懂**。`PARTIAL:time budget 10000ms reached` = 只扫了一部分，**结果有效但不完整**。要完整就 `--thorough`（25s）或缩小 `--path`/`--include`。不要把它当成失败原样重跑。
4. **命中后直接 `read` 对应文件**，不要对同一个 pattern 反复 search。`lines` 输出已经带行号，读文件时省去二次定位。
5. **不要用 shell 的 `grep`/`rg`/`findstr`**，那会丢掉排序、预算、错误容忍和排除规则；也不要 `| head`/`Select-Object -First N` 截断，用 `--max-files/--budget`。

---

## 2. 命令速查

```bash
# 内容搜索（默认 auto：文件列表 + 每文件若干命中行）
smartgrep search "TODO\b" --path src --include '*.py'

# 只要文件清单（最省 token，宽泛 pattern 第一轮）
smartgrep search "retry|backoff" --path . --mode files

# 只要计数（判断哪里最密集）
smartgrep search "panic" --path . --mode count

# 带上下文（1 个命中时给 3 行上下文最划算）
smartgrep search "def main" --path . -C 3

# 精确/忽略大小写/整词/多行
smartgrep search -F "a.b(c)" --path .            # 纯文本，不走正则
smartgrep search -i "timeout" --path .           # 忽略大小写
smartgrep search -w "id" --path .                # 整词
smartgrep search -U 'BEGIN[\s\S]*?END' --path .  # 多行模式

# 文件/路径
smartgrep files webpack --path .
smartgrep files '*.test.ts' --glob '*.test.ts'
smartgrep files 'session|auth' --regex

# 符号定义（自动只搜代码扩展名 + 定义行加权）
smartgrep sym buildArgs
smartgrep sym buildArgs --lang py

# 机器可读（后续用 jq / ConvertFrom-Json 处理）
smartgrep search "ERROR" --path logs --json

# 环境/工作区体检
smartgrep doctor
```

### 常用参数

| 参数 | 用途 | 建议 |
|---|---|---|
| `--path` | 搜索根 | **几乎必填**，指到项目/子目录 |
| `--include` | 白名单 glob，可重复 | 已知语言时用（`'*.py'`），比 `--type` 直观 |
| `--exclude` | 额外排除（目录名或 glob） | 工作区私有噪声目录 |
| `--mode` | `auto/files/count/lines/context` | 宽泛 pattern 用 `files` |
| `-C` | 上下文行 | 命中少时 `-C 3`，命中多时别用 |
| `--max-files` | 输出文件数（默认 30） | 想让 agent 看到更多就调大 |
| `--budget` | 输出 token 预算（默认 6000） | 长文档/中文仓库可降到 3000 |
| `--timeout` | 墙钟预算 ms（默认 10000） | 交互式循环想快：`3000` |
| `--thorough` | 25s + 更大结果上限 | **要完整性**时才用 |
| `--max-per-file` | 每文件命中行数（默认 5） | 定位到文件后看细节用 `10` |
| `-F/-i/-w/-U` | literal/忽略大小写/整词/多行 | 见上 |
| `--json` | 结构化输出 | 需要程序化处理时 |

---

## 3. 真实场景配方（照抄）

```bash
# ① 某个函数在哪定义/调用
smartgrep sym parse_config --path .
smartgrep search '\bparse_config\s*\(' --path . --mode files

# ② 某错误信息从哪来（中文也 OK）
smartgrep search '连不上|ECONNREFUSED|connection refused' --path src

# ③ 配置键/环境变量在哪用
smartgrep search 'API_TOKEN|WEB_TOKEN' --path . --mode files

# ④ 只看最近的实现（按修改时间排序）
smartgrep search 'def handle_' --path . --sort mtime --max-files 10

# ⑤ 跨语言找同一概念（先文件，再逐个 read）
smartgrep search 'rate.?limit' --path . --mode files --max-files 20

# ⑥ 从大工作区里定位项目（父目录有几十个仓库）
smartgrep files 'kafka|consumer' --path ~/work       # 先找路径
smartgrep search 'enableAutoCommit' --path ~/work/svc-order   # 再钻进去

# ⑦ 搜日志（日志目录默认被排除，要显式指到文件/目录）
smartgrep search 'timeout' --path ./logs --include '*.log' --timeout 5000

# ⑧ 全部搜完（确认某符号确实不存在）
smartgrep search 'myOldFunction' --path . --thorough --mode files

# ⑨ 只要 JSON 给下一步程序处理
smartgrep search 'TODO' --path . --json | jq -r '.files[].path'
```

---

## 4. 读懂输出

```
smartgrep: 32 files / 46 matches · 3.84s
src\parser.py  ×3            ← 文件名  +  命中行数
  12: def parse_config(...)   ← 12 = 行号；`:` 命中行，`-` 上下文行
  88: ...
config.yaml  ×1  [1 def]      ← [1 def] = 这一行像「定义行」，可信度高
… 12 more files not shown     ← 输出被 max-files/budget 截断
hint: …                       ← 工具给下一步的建议，照着做
```

- `PARTIAL:…`：**没扫完**。有效但别当完整结论；需要完整用 `--thorough` 或缩范围。
- `×5+`：该文件命中 ≥5 行（每文件上限 5），`+` 表示被截断。
- `N unreadable paths skipped`：有文件读不了（锁/坏软链），**其余结果仍然有效**——这是特性，不是失败。
- 退出码：`0` 一切正常（含无命中/部分结果）；`2` 参数或正则错误；`3` 找不到 rg。

---

## 5. 大工作区

- **meta-workspace**（多项目父目录、数 GB）不要不带 `--path` 直接搜：无域内容搜索可能要 20–60s，默认 10s 预算会返回 `PARTIAL`。正确姿势：
  ```bash
  smartgrep doctor                                   # 先看体量
  smartgrep search 'xxx' --path ./subproject         # 指到子项目
  smartgrep search 'xxx' --path . --include '*.py'   # 或限定语言
  ```
- 常驻噪声目录用 `.smartgrep/ignore` 一处配置（每行一个 glob，`#` 注释），放在 `--path` 根目录下：
  ```
  # <workspace>/.smartgrep/ignore
  vendor-mirror
  build-output
  node_modules
  ```
- **Windows Defender / 杀软**：实时保护会让「每文件打开」变贵（某些机器上每个进程启动就要 ~250ms）。管理员一次性排除可显著加速：
  `Add-MpPreference -ExclusionPath "<workspace>"`（`doctor` 会提示当前状态）。
- 已知这类查询必须限域：`function`、`TODO`、`import`、`test`、`error` 等高频词。

---

## 6. 为什么它更快（也是为什么不建议自己写 flag）

1. **先砍搜索空间**：默认排除 `node_modules/.git/dist/build/.venv/__pycache__/vendor...`、锁文件、sourcemap、压缩产物、二进制/媒体/数据库扩展名，再加 `--max-filesize 2M`（stat 级过滤，不读内容）。在参考工作区里，30GB 中真正可读文本只有 ~0.9GB / 4.9 万文件——这一层就省掉 20s+ 的无效 I/O。
2. **一次 ripgrep 流式扫描**：输出边到边解析（默认走 plain text 流，比 `--json` 小 2.4×、解析快约 18×），达到候选数/字节/墙钟任一上限立刻 kill 子进程并**保留已得结果**，绝不「超时=全丢」。宽泛 pattern 常在 1–2s 内主动收敛。
3. **排序 + token 预算**：路径/文件名相关、代码>文档、定义行加权、测试/生成物/深路径降权、近期修改加权；按 6000 token 预算输出，不把上下文塞满。
4. **错误容忍**：ripgrep 遇坏文件会 exit 2，naive wrapper 会当成失败丢弃全部结果；smartgrep 把 exit 2 当「部分成功」继续用 stdout。
5. **不做索引的原因**：内容索引要全量读一遍建库、要维护失效、缺失时会**静默漏结果**（对 agent 是最坏的失败模式）。本机文本只有 ~1GB，流式+限域已经够快；索引留作 roadmap（见 `docs/DESIGN.md`）。
   向量/HNSW/DiskANN 同理：语义召回对「精确符号/字符串」不是更优解，还要 key 和生命周期；`smartgrep` 选择 **精确 + 排序**，语义需求交给 read/理解阶段。

---

## 7. 反模式

| 反模式 | 为什么错 | 改为 |
|---|---|---|
| `smartgrep search '.*'` / 超宽 alternation | 匹配一切，必然 PARTIAL | 具体 pattern，或先 `--mode files` |
| 在 meta-workspace 根上直接搜 | 数 GB 的 I/O | `--path` 到子项目 |
| `PARTIAL` 后原样重跑 | 只会再等一轮 | `--thorough` 或缩 `--path/--include` |
| 用 `\b` 匹配中文 | 中文没有 word boundary | 直接写中文串 |
| 用 `.` 当字面量 | `.` 是正则通配 | `-F` 或 `\.` |
| 搜到文件后不读、继续换 pattern 搜 | 浪费轮次 | 直接 `read` 该文件 |
| 用 shell `grep`/`Select-String` | 无排除/排序/预算 | 本工具 |
| 把 grep 结果整段贴进上下文 | 挤爆窗口 | `--max-files 10 --budget 3000` |

---

## 8. 何时用内置 `grep` 而不是它

- 单文件/极小目录、要的是「就是这几行」：内置 grep 够用。
- 需要 `-A/-B/-C` 以外的 rg 高级特性（`--pre`、压缩搜索、`--type-add` 自定义）且只有你知道怎么配：直接用 `rg`。
- 其余**一切多文件/大工作区检索**，用 `smartgrep`。

## 9. 排障

```bash
smartgrep doctor                                          # rg 路径、工作区规模、Defender、ignore 配置
smartgrep search x --path . --json                        # 出错时 json 里有 {ok:false,error:{code,message},hint}
SMARTGREP_RG=/path/to/rg node scripts/smartgrep.mjs ...   # 指定 rg
SMARTGREP_DEBUG=1 node scripts/smartgrep.mjs ...          # 打印真实 argv
```

源码/设计/评测：`README.zh.md`、`docs/DESIGN.md`、`docs/RESEARCH.md`、`bench/`。
