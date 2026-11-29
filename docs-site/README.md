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

- **A push to `main` redeploys production** through Vercel's Git integration. Pull requests and branches get preview deployments (behind Vercel login).
- The Ignored Build Step (`git diff --quiet HEAD^ HEAD -- . ../docs`) skips the build when the pushed commit touches neither `docs/` nor `docs-site/`. It compares the last commit only: on `main` that's the whole squash-merged PR, but a branch whose latest push changes only code gets no new docs preview.
- `.vercelignore` at the repo root uploads only `docs/` and `docs-site/`.

By hand, from the **repository root** (so the upload includes `../docs`):

```bash
vercel link --project greenware-docs   # once
vercel deploy                          # preview
vercel deploy --prod                   # production
```

CI (`.github/workflows/docs.yml`) validates and builds the site on every pull request that touches `docs/` or `docs-site/`.

This is separate from `../site`, the greenware.sh install redirect (Vercel project `greenware-sh`).
