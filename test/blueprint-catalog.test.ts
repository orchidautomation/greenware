import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { createPlay } from "../src/core/play.ts";
import { FactoryConfig } from "../src/core/schemas.ts";
import { validateStage } from "../src/core/validate.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// The shipped blueprint folders (ORCHID-255): one per catalog card in knowledge/synthesis/03-workflow-blueprints.md.

const BLUEPRINTS = join(PACKAGE_ROOT, "blueprints");
const CATALOG = join(PACKAGE_ROOT, "knowledge", "synthesis", "03-workflow-blueprints.md");

/** The classifier table's card → folder id, written down here so a renamed folder or card fails loudly. */
const CARD_IDS: Record<string, string> = {
  B01: "inbound-routing",
  B02: "lookalikes",
  B03: "signal-outbound",
  B04: "web-intent",
  B05: "champion-tracking",
  B06: "scoring",
  B07: "crm-hygiene",
  B08: "reply-handling",
  B09: "tam-build",
  B10: "abm-ad-sync",
  B11: "meeting-prep",
  B12: "social-engagers",
  B13: "multi-campaign",
  B14: "waterfall-function",
  B15: "closed-lost",
  B16: "pql-expansion",
};

const REQUIRED_SECTIONS = ["## Trigger and source", "## Node graph", "## Intake questions", "## Gates", "## Cost levers", "## Contract (starting assertions)", "## Reusable functions"];

function shippedIds(): string[] {
  return readdirSync(BLUEPRINTS)
    .filter((d) => existsSync(join(BLUEPRINTS, d, "blueprint.md")))
    .sort();
}

function blueprint(id: string): string {
  return readFileSync(join(BLUEPRINTS, id, "blueprint.md"), "utf8");
}

/** The text of a `## Heading…` section, up to the next `## `. */
function section(md: string, heading: string): string {
  const start = md.split("\n").findIndex((l) => l.startsWith(heading));
  if (start < 0) return "";
  const rest = md.split("\n").slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

/** A bold `**Label:**` line's text. */
function line(md: string, label: string): string {
  return md.split("\n").find((l) => l.startsWith(`**${label}:**`)) ?? "";
}

interface ClassifierRow {
  card: string;
  id: string;
  keywords: string[];
  alternatives: string[];
}

function classifier(): ClassifierRow[] {
  const md = readFileSync(CATALOG, "utf8");
  const body = md.slice(md.indexOf("## 18. Classifier"));
  return body
    .split("\n")
    .filter((l) => /^\| .*\*\*B\d\d\*\*/.test(l))
    .map((l) => {
      const [keywords = "", card = "", folder = "", disambiguate = ""] = l.split("|").slice(1, -1).map((c) => c.trim());
      return {
        card: /\*\*(B\d\d)\*\*/.exec(card)?.[1] ?? "",
        id: folder.replace(/`/g, ""),
        keywords: keywords.split(", ").map((k) => k.trim()),
        alternatives: [...disambiguate.matchAll(/\bB\d\d\b/g)].map((m) => m[0]),
      };
    });
}

test("every catalog card has a blueprint folder, and every folder is a catalog card", () => {
  expect(shippedIds()).toEqual(Object.values(CARD_IDS).sort());
  expect(shippedIds()).toHaveLength(16);
});

test("each blueprint has the required structure", () => {
  for (const id of shippedIds()) {
    const md = blueprint(id);
    const where = `blueprints/${id}/blueprint.md`;
    expect(md.split("\n")[0], where).toMatch(new RegExp(`^# Blueprint: .+ \\(\`${id}\`\\)$`));
    for (const label of ["Job", "Matches ideas like", "Not this blueprint"]) expect(line(md, label), `${where} **${label}:**`).not.toBe("");
    for (const heading of REQUIRED_SECTIONS) expect(section(md, heading).trim(), `${where} ${heading}`).not.toBe("");
    // Clients without Audiences are a first-class path (ORCHID-252): name it, or say why there is none.
    expect(section(md, "## Trigger and source"), `${where} No-Audiences path`).toMatch(/^- No-Audiences path: \S/m);
    expect(section(md, "## Node graph"), `${where} graph`).toContain("```mermaid");
    expect(section(md, "## Intake questions"), `${where} questions`).toMatch(/^1\. /m);
    expect(section(md, "## Contract (starting assertions)"), `${where} A1`).toMatch(/^- \*\*A1 \((deterministic|holdout|judgment)/m);
  }
});

test("a no-Audiences path uses the data-plan origins the Plan stage accepts", () => {
  for (const id of shippedIds()) {
    const path = /^- No-Audiences path: (.*)$/m.exec(section(blueprint(id), "## Trigger and source"))?.[1] ?? "";
    if (/^none\b/i.test(path)) continue;
    // knowledge 01 §1.3a: origins start with csv, webhook, schedule, search, list or export; the run export is the output.
    expect(path, id).toMatch(/`(csv|webhook|schedule|search):/);
    expect(path, id).toContain("`export: deliverables/results.csv`");
    expect(path, id).not.toMatch(/net-new/);
  }
});

test("the classifier names each card's folder, and each blueprint carries its keywords and alternatives", () => {
  const rows = classifier();
  expect(rows.map((r) => r.card)).toEqual(Object.keys(CARD_IDS));
  for (const row of rows) {
    expect(row.id, row.card).toBe(CARD_IDS[row.card] ?? `(no id for ${row.card})`);
    const md = blueprint(row.id);
    const matches = line(md, "Matches ideas like").toLowerCase();
    for (const k of row.keywords) expect(matches, `${row.id} matches "${k}"`).toContain(k.toLowerCase());
    const notThis = line(md, "Not this blueprint");
    for (const alt of row.alternatives) {
      if (alt === row.card) continue;
      expect(notThis, `${row.id} points to ${alt}`).toContain(`\`${CARD_IDS[alt]}\``);
    }
  }
});

let t: TempFactory;
afterEach(() => t?.cleanup());

test("the Decompose prompt offers every classifier id as a blueprint Decompose may name", () => {
  t = tempFactory();
  const prompt = renderStagePrompt(t.f, createPlay(t.f, "acme", "route demo requests to the right AE"), "decompose", []);
  const offered = /blueprint folder ids: ([^;]+);/.exec(prompt)?.[1] ?? "";
  const ids = offered.split(",").map((s) => s.trim());
  for (const row of classifier()) expect(ids, row.card).toContain(row.id);
});

test("Decompose validation accepts every classifier id and still refuses a near miss", () => {
  const d = mkdtempSync(join(tmpdir(), "gw-bp-"));
  try {
    cpSync(join(SCRIPTED_DIR, "lookalikes", "decompose"), d, { recursive: true });
    const config = FactoryConfig.parse({ schema: "greenware.factory/v1" });
    const breakdown = JSON.parse(readFileSync(join(d, "breakdown.json"), "utf8"));
    const withBlueprint = (id: string) => {
      writeFileSync(join(d, "breakdown.json"), JSON.stringify({ ...breakdown, blueprint: id }));
      return validateStage("decompose", d, config);
    };
    for (const row of classifier()) expect(withBlueprint(row.id), row.id).toEqual([]);
    expect(withBlueprint("tam")[0]).toContain('blueprint "tam" has no folder under blueprints/');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("no shipped blueprint carries a client's ids (audiences, workflows, tables, workspaces)", () => {
  const ids = /\baudseg_|\bwf_|\bt_[A-Za-z0-9]|\bws_[A-Za-z0-9]/;
  for (const id of shippedIds()) {
    const hits = blueprint(id)
      .split("\n")
      .filter((l) => ids.test(l));
    expect(hits, `blueprints/${id}/blueprint.md`).toEqual([]);
  }
});
