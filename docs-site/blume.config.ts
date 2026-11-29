import { defineConfig } from "blume";
import { vercel } from "blume/deploy";

// The Greenware docs site. Content lives in ../docs (Markdown and MDX, with meta.ts files for navigation),
// so the CLI's own package.json never pulls in Blume. Build: `bun install && bun run build` in this folder.
export default defineConfig({
  title: "Greenware",
  description:
    "From raw idea to verified Clay workflow: an open-source, local-first factory for GTM engineers. Agents decompose the idea, ask only blocking questions, plan, build through the official clay CLI, verify independently, and wait for your approval at two gates.",
  logo: { image: "/icon.svg", text: "Greenware" },
  content: { root: "../docs" },
  github: { owner: "orchidautomation", repo: "greenware", branch: "main" },
  theme: {
    accent: "green",
    radius: "md",
    mode: "system",
  },
  footer: {
    copyright: "MIT licensed · Greenware contributors",
    links: [
      { label: "Install", href: "/install" },
      { label: "CLI reference", href: "/reference/cli" },
      { label: "Releases", href: "https://github.com/orchidautomation/greenware/releases" },
    ],
  },
  agents: {
    llmsTxt: true,
    mcp: {
      enabled: true,
      route: "/mcp",
      name: "Greenware docs",
      instructions:
        "Greenware's documentation: the gw CLI, factory.yaml, stages and gates, client onboarding, Herdr and the Claude Code plugin. Check commands against the CLI reference page before running them.",
    },
  },
  deployment: vercel({ site: "https://docs.greenware.sh" }),
});
