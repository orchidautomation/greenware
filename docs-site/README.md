# Greenware docs site

The docs at [greenware-docs.vercel.app](https://greenware-docs.vercel.app), built with [Blume](https://useblume.dev) 2.2.7. The content is the Markdown and MDX in [`../docs`](../docs); this folder only holds the Blume config, so the CLI's own `package.json` never pulls in Blume or Astro.

```bash
cd docs-site
bun install
bun run dev        # http://localhost:4321, hot reload
bun run validate   # broken links, frontmatter, MDX syntax
bun run build      # Vercel server build (.vercel/output): pages, search, llms.txt, the MCP server at /mcp
```

Navigation comes from the folders under `docs/` and their `meta.ts` files. A new page is a new `.mdx` file; add its slug to the folder's `meta.ts` to place it.

## Deploy

Vercel project `greenware-docs` (Root Directory `docs-site`, Node 22). It's deployed from the **repository root**, so the upload includes `../docs`:

```bash
vercel link --project greenware-docs   # once, from the repo root
vercel deploy                          # preview
vercel deploy --prod                   # production
```

CI (`.github/workflows/docs.yml`) validates and builds the site on every pull request that touches `docs/` or `docs-site/`.

This is separate from `../site`, the greenware.sh install redirect (Vercel project `greenware-sh`).
