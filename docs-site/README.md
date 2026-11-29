# Greenware docs site

The docs at [docs.greenware.sh](https://docs.greenware.sh), built with [Blume](https://useblume.dev) 2.2.7. The content is the Markdown and MDX in [`../docs`](../docs); this folder only holds the Blume config, so the CLI's own `package.json` never pulls in Blume or Astro.

```bash
cd docs-site
bun install
bun run dev        # http://localhost:4321, hot reload
bun run validate   # broken links, frontmatter, MDX syntax
bun run build      # Vercel server build (.vercel/output): pages, search, llms.txt, the MCP server at /mcp
```

Navigation comes from the folders under `docs/` and their `meta.ts` files. A new page is a new `.mdx` file; add its slug to the folder's `meta.ts` to place it.

## Deploy

Vercel project `greenware-docs` (Root Directory `docs-site`, Node 22, Bun install), at docs.greenware.sh (also greenware-docs.vercel.app), connected to this GitHub repository:

- **Only `main` deploys.** [`vercel.json`](vercel.json) sets `git.deploymentEnabled` so pushes to any other branch, and pull requests, create no Vercel deployment at all. CI checks docs changes on pull requests instead.
- **A push to `main` redeploys production only when the docs changed.** The `ignoreCommand` in `vercel.json` (it overrides the dashboard's Ignored Build Step) compares the checkout with the last successful deployment of `main` (`VERCEL_GIT_PREVIOUS_SHA`) and skips the build unless `docs/`, `docs-site/` or the root `.vercelignore` changed since then, so a run of code-only merges never hides a docs change. With no previous deployment to compare against, or a git error, it builds.
- `.vercelignore` at the repo root uploads only `docs/` and `docs-site/`.

By hand, from the **repository root** (so the upload includes `../docs`):

```bash
vercel link --project greenware-docs   # once
vercel deploy                          # preview
vercel deploy --prod                   # production
```

CI (`.github/workflows/docs.yml`) validates and builds the site on every pull request that touches `docs/` or `docs-site/`.

This is separate from `../site`, the greenware.sh install redirect (Vercel project `greenware-sh`).
