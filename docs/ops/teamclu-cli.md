# `@teamclu/cli` — install & publish

Ops CLI for TeamClu Cloud API (`marketplace` & `partner` ready; `mcp` / `env` / `knowledge` reserved).

Package source: `packages/cli/`.  
npm name: [`@teamclu/cli`](https://www.npmjs.com/package/@teamclu/cli).

## Install / run

```bash
# Preferred once the packument is synced
npx @teamclu/cli marketplace publish ./skill --slug x --changelog "…" --promote

# Or global
npm i -g @teamclu/cli
teamclu marketplace publish …
```

If `npx @teamclu/cli` 404s but a version is already published (new-scope lag), pin the version or use the tarball:

```bash
npx @teamclu/cli@0.1.0 --help
npm i -g https://registry.npmjs.org/@teamclu/cli/-/cli-0.1.0.tgz
```

From this monorepo without npm:

```bash
pnpm marketplace:publish ./skill --slug x --changelog "…" --promote
# or
node packages/cli/bin/teamclu.js marketplace publish …
```

### Marketplace env

| Variable | Role |
|----------|------|
| `MARKETPLACE_ADMIN_SECRET` or `TEAMCLU_ADMIN_SECRET` | Required (`x-webhook-secret`) |
| `MARKETPLACE_API_BASE` or `TEAMCLU_API_BASE` | Optional; default `https://api.teamclu.cn` |

### Partner env

| Variable | Role |
|----------|------|
| `TEAMCLU_PARTNER_PUBLISH_SECRET` | Required (`Authorization: Bearer`, independent of `MARKETPLACE_ADMIN_SECRET`) |
| `TEAMCLU_PARTNER_API_BASE` or `TEAMCLU_API_BASE` | Optional; default `https://api.teamclu.cn` |

## Publish to npm (GitHub Actions)

Workflow: [`.github/workflows/publish-cli.yml`](../../.github/workflows/publish-cli.yml).

### Auth: npm Trusted Publishing (OIDC)

Publishing uses **npm Trusted Publishing** via GitHub Actions OIDC (`permissions.id-token: write`) with automatic cryptographic provenance (`--provenance`) — no long-lived `NPM_TOKEN` secret is needed.

One-time setup on npmjs.com (`https://www.npmjs.com/package/@teamclu/cli/access` → **Trusted Publisher** → **GitHub Actions**):

- **Organization or user**: `different-ai-studio`
- **Repository**: `teamclu`
- **Workflow filename**: `publish-cli.yml`
- **Allowed actions**: `Allow npm publish`, `Allow npm dist-tag`

### How to cut a release

1. Bump `packages/cli/package.json` `"version"` (semver; npm forbids republishing the same version).
2. Commit and merge to the branch you ship from (`dev` or `main`).
3. Either:
   - **Actions → publish-cli → Run workflow** (or `gh workflow run publish-cli.yml --ref dev`), or  
   - Tag and push: `git tag cli-v0.2.0 && git push origin cli-v0.2.0`  
     (tag must equal `cli-v` + `package.json` version)

Dry-run (pack only): workflow_dispatch with **dry_run** checked.

### Local publish (fallback)

```bash
export NODE_AUTH_TOKEN=npm_…   # same class of token as NPM_TOKEN
cd packages/cli
npm publish --access public
```

Prefer a **token-only** `.npmrc` / `NODE_AUTH_TOKEN` over `npm login` when the account uses a Security Key (CLI `--otp` will not work).

## Domains

| Domain | Status |
|--------|--------|
| `marketplace` | ready (`publish`) |
| `partner` | ready (`skill publish`, `pack publish/status/rollback`) |
| `mcp` / `env` / `knowledge` | reserved stubs |
