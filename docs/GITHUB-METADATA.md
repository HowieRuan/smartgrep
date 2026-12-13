# GitHub repo metadata (ready to paste)

This file exists because repository **description** and **topics** can only be
set through the GitHub UI or an authenticated API call — not through `git push`.
Everything below is copy-paste ready.

---

## Short description (the "About" field, 350 chars max)

### English (recommended for the public repo)

> Agent-first code search over ripgrep: default noise excludes, one streamed pass with honest partial results, relevance ranking and a token budget. Ships as a zero-dependency CLI + an agent skill. 面向 AI agent 的代码搜索：砍空间、流式预算、排序输出。

### 中文

> 面向 AI agent 的代码/文本搜索（ripgrep 之上）：默认排除噪声目录、单次流式扫描且诚实标注部分结果、按相关性排序、卡 token 预算。零依赖 CLI + agent skill。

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
  --description "Agent-first code search over ripgrep: default noise excludes, one streamed pass with honest partial results, relevance ranking and a token budget. Zero-dependency CLI + agent skill. 面向 AI agent 的代码搜索。" \
  --add-topic agent --add-topic ai-agent --add-topic code-search \
  --add-topic ripgrep --add-topic grep --add-topic llm \
  --add-topic coding-agent --add-topic cli --add-topic developer-tools \
  --add-topic agent-skill --add-topic claude-code --add-topic search
```

### Option C — REST API

```bash
curl -X PATCH \
  -H "Authorization: Bearer $GITHUB_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/HowieRuan/smartgrep \
  -d '{
    "description": "Agent-first code search over ripgrep: default noise excludes, one streamed pass with honest partial results, relevance ranking and a token budget. Zero-dependency CLI + agent skill.",
    "topics": ["agent","ai-agent","code-search","ripgrep","grep","llm","coding-agent","cli","developer-tools","agent-skill","claude-code","search"]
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
