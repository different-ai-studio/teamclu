# `@teamclu/cli`

Ops CLI for TeamClu Cloud API. **Marketplace & Partner catalog publish are ready**; `mcp` / `env` / `knowledge` domains are reserved stubs.

## Install

```bash
# One-shot (recommended)
npx @teamclu/cli marketplace publish ./path/to/skill \
  --slug my-skill \
  --changelog "首发" \
  --promote

# Global
npm i -g @teamclu/cli
teamclu marketplace publish ./path/to/skill --slug my-skill --changelog "…" --promote
```

Until the package is on the public npm registry, from this monorepo:

```bash
# link local package
pnpm --filter @teamclu/cli exec npm link   # or: cd packages/cli && npm link
teamclu marketplace publish …

# or without linking
pnpm marketplace:publish ./path/to/skill --slug my-skill --changelog "…" --promote
node packages/cli/bin/teamclu.js marketplace publish …
```

## Marketplace

Each skill directory needs `SKILL.md`. Optional `catalog.yaml` (CLI input only):

```yaml
displayName: My Skill
publisher: TeamClu
summary: One-line summary (≤200 chars)
category: general
whenToUse: …
whenNotToUse: …
tags: [teamclu]
```

```bash
# Create or update + promote
teamclu marketplace publish ./skill --slug my-skill --changelog "v2: …" --promote

# Upload version without promoting
teamclu marketplace publish ./skill --slug my-skill --changelog "…" --no-create
```

### Env

| Variable | Role |
|----------|------|
| `MARKETPLACE_ADMIN_SECRET` or `TEAMCLU_ADMIN_SECRET` | Required. Sent as `x-webhook-secret`. |
| `MARKETPLACE_API_BASE` or `TEAMCLU_API_BASE` | Optional. Default `https://api.teamclu.cn`. |

Examples:

```bash
# TeamClu dev
export MARKETPLACE_API_BASE=https://api.dev.teamclu.cn
export MARKETPLACE_ADMIN_SECRET=…

# belayo / betly (when that deploy has marketplace)
export TEAMCLU_API_BASE=https://teamclaw-api.ucar.cc
export TEAMCLU_ADMIN_SECRET=…
```

## Partner Catalog (SaaS Partners)

Publish partner-scoped skills and capability packs (`pack.yaml`) to TeamClu using an independent `TEAMCLU_PARTNER_PUBLISH_SECRET` (never shared with `MARKETPLACE_ADMIN_SECRET`):

```bash
export TEAMCLU_PARTNER_PUBLISH_SECRET=…
export TEAMCLU_API_BASE=https://api.teamclu.cn

# 1. Publish a partner skill (hidden files like .DS_Store are automatically excluded)
teamclu partner skill publish ./skills/dynamic-query \
  --provider betly \
  --changelog "切换到 betly-cli"

# 2. Publish or update a capability pack manifest (verifies exact npm versions, declarative uiTemplates, and bundles knowledgeMounts/knowledgeSeeds)
teamclu partner pack publish ./pack.yaml \
  --provider betly \
  --changelog "升级 @betly/cli 到 0.2.0 并新增门店日报卡片模板"

# 3. Inspect current revision & history
teamclu partner pack status --provider betly --pack betly-core

# 4. Roll back to an earlier revision snapshot
teamclu partner pack rollback \
  --provider betly \
  --pack betly-core \
  --to-revision 1 \
  --changelog "回滚 0.2.0 回归"
```

## Domains

| Domain | Status |
|--------|--------|
| `marketplace` | ready (`publish`) |
| `partner` | ready (`skill publish`, `pack publish/status/rollback`) |
| `mcp` | planned |
| `env` | planned |
| `knowledge` | planned |

```bash
teamclu --help
```

## Publish this package to npm

From `packages/cli` after version bump (needs npm write access to `@teamclu`):

```bash
npm publish --access public
```

Zero runtime dependencies — Node ≥20 (`fetch` built-in).

Ops docs (install, `NPM_TOKEN`, GitHub Action): [`docs/ops/teamclu-cli.md`](../../docs/ops/teamclu-cli.md).
