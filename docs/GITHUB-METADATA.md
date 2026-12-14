# GitHub repo metadata (ready to paste)

This file exists because repository **description** and **topics** can only be
set through the GitHub UI or an authenticated API call — not through `git push`.
Everything below is copy-paste ready.

---

## Short description (the "About" field, 350 chars max)

### English (recommended for the public repo)

> Planned, provenance-first code search over ripgrep: scope planner, incremental symbol index, explainable ranking, honest coverage and token budgets. Zero-dependency CLI + bilingual agent skill. 面向 AI agent 的代码搜索：查询规划、增量符号索引、可解释排序、诚实覆盖报告。

### 中文

> 面向 AI agent 的代码/文本搜索（ripgrep 之上）：查询规划、增量符号索引、可解释排序、诚实覆盖报告、token 预算。零依赖 CLI + 双语 agent skill。

### 极简版（≤ 120 字符）

> Agent-first code search over ripgrep: budgeted, streamed, ranked. Zero-dep CLI + skill. 面向 AI agent 的搜索。

---

## Topics (tags)

```
agent
ai-agent
code-search
ripgrep
grep
llm
coding-agent
cli
developer-tools
agent-skill
claude-code
query-planner
symbol-index
search
```

---

## How to set them

### Option A — web UI (no token needed)

1. Open <https://github.com/HowieRuan/smartgrep>
2. Right side, **About** → ⚙️ **Edit repository details**
3. Paste the short description, add the topics above, save.

### Option B — GitHub CLI

```bash
gh repo edit HowieRuan/smartgrep \
  --description "Planned, provenance-first code search over ripgrep: scope planner, incremental symbol index, explainable ranking, honest coverage and token budgets. Zero-dependency CLI + bilingual agent skill. 面向 AI agent 的代码搜索。" \
  --add-topic agent --add-topic ai-agent --add-topic code-search \
  --add-topic ripgrep --add-topic grep --add-topic llm \
  --add-topic coding-agent --add-topic cli --add-topic developer-tools \
  --add-topic agent-skill --add-topic claude-code --add-topic query-planner \
  --add-topic symbol-index --add-topic search
```

### Option C — REST API

```bash
curl -X PATCH \
  -H "Authorization: Bearer $GITHUB_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/HowieRuan/smartgrep \
  -d '{
    "description": "Planned, provenance-first code search over ripgrep: scope planner, incremental symbol index, explainable ranking, honest coverage and token budgets. Zero-dependency CLI + bilingual agent skill.",
    "topics": ["agent","ai-agent","code-search","ripgrep","grep","llm","coding-agent","cli","developer-tools","agent-skill","claude-code","query-planner","symbol-index","search"]
  }'
```

---

## Username migration

> The account was renamed to **HowieRuan** on 2026-12-13. Every URL in this repository points at HowieRuan/smartgrep; GitHub keeps 301 redirects from the previous login for web, git and API URLs; raw file URLs also keep resolving (a CDN cache may serve the old copy for a few minutes). The generic checklist below is kept for future renames.

## If the GitHub username changes

Changing a GitHub username (Settings → Account → Change username) renames the
repo URL to `https://github.com/<new-id>/smartgrep`. GitHub redirects old web
and git URLs, but the redirect is best-effort — update these places in one go:

```bash
NEW_ID=<new-id>
cd path/to/smartgrep
git remote set-url origin "ssh://git@ssh.github.com:443/${NEW_ID}/smartgrep.git"   # or git@github.com:${NEW_ID}/smartgrep.git
grep -rl 'HowieRuan/smartgrep' --exclude-dir=.git . | xargs sed -i "s|HowieRuan/smartgrep|${NEW_ID}/smartgrep|g"
git commit -am "docs: update repo URL after username change" && git push
```

Files that contain the URL: `README.md`, `README.zh.md`, `package.json`,
`docs/GITHUB-METADATA.md` (this file). Nothing else in the repo or in the code
depends on the account name — the CLI is account-agnostic.
