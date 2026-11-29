import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { appendJsonl, nowIso, writeAtomic, writeJson } from "./fsutil.ts";

/**
 * Client standards (`gw client standard`): always-on, keyed rules every play for this client must follow,
 * such as what "customer" means, which companies may be contacted, the default personas and geography. They
 * aren't questions (they're already answered); they're gotchas an agent building a new play must not miss.
 *
 * Enforcement is deterministic: every plan maps every standard to a node (or says why it doesn't apply),
 * every standard with golden records gets a contract assertion tagged `std:<key>`, and Verify runs those
 * records. Only a person changes a standard; each change bumps its version and is kept in the history.
 */

export const Golden = z.object({
  entityType: z.enum(["people", "companies"]),
  recordId: z.number().int().positive(),
  /** What the play must do with this record, in words a verifier checks: "excluded as customer". */
  expect: z.string().min(1),
  note: z.string().optional(),
});

export const Standard = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)+$/),
  rule: z.string().min(1),
  /** How it's implemented in this workspace: fields, functions, audiences. */
  implementation: z.string().default(""),
  golden: z.array(Golden).default([]),
  version: z.number().int().positive(),
  by: z.string(),
  at: z.string(),
});
export type Standard = z.infer<typeof Standard>;

const File = z.object({ standards: z.array(Standard) });

/** What onboarding proposes (no version or author yet; golden records are added by a person). */
export const ProposedStandards = z.object({
  standards: z.array(z.object({ key: Standard.shape.key, rule: z.string().min(1), implementation: z.string().default("") })),
});

/** Adopt clients/<id>/standards.proposed.json: each proposal becomes (or updates) a versioned standard. */
export function acceptProposedStandards(f: Factory, clientId: string, by?: string): Standard[] {
  const p = join(clientDir(f, clientId), "standards.proposed.json");
  if (!existsSync(p)) throw new FactoryError(`${clientId} has no standards.proposed.json; run \`gw client research ${clientId}\` first`);
  const proposed = ProposedStandards.parse(JSON.parse(readFileSync(p, "utf8")));
  const out = proposed.standards.map((s) => setStandard(f, clientId, { key: s.key, rule: s.rule, implementation: s.implementation, by }));
  rmSync(p);
  return out;
}

function path(f: Factory, clientId: string): string {
  return join(clientDir(f, clientId), "standards.json");
}

export function loadStandards(f: Factory, clientId: string): Standard[] {
  const p = path(f, clientId);
  return existsSync(p) ? File.parse(JSON.parse(readFileSync(p, "utf8"))).standards : [];
}

/** Read a play context's standards snapshot (what the validator checks a plan against). */
export function standardsIn(dir: string): Standard[] {
  const p = join(dir, ".greenware", "context", "client", "standards.json");
  if (!existsSync(p)) return [];
  try {
    return File.parse(JSON.parse(readFileSync(p, "utf8"))).standards;
  } catch {
    return [];
  }
}

/** Parse "companies:123=excluded as customer" (repeatable on the CLI). */
export function parseGolden(spec: string): z.infer<typeof Golden> {
  const m = /^(people|companies):(\d+)=(.+)$/.exec(spec.trim());
  if (!m) throw new FactoryError(`golden record ${JSON.stringify(spec)} must look like companies:123=excluded as customer`);
  return { entityType: m[1] as "people" | "companies", recordId: Number(m[2]), expect: m[3]!.trim() };
}

export function setStandard(
  f: Factory,
  clientId: string,
  s: { key: string; rule: string; implementation?: string; golden?: Array<z.infer<typeof Golden>>; by?: string },
): Standard {
  loadClient(f, clientId);
  const all = loadStandards(f, clientId);
  const prev = all.find((x) => x.key === s.key);
  const next = Standard.parse({
    key: s.key,
    rule: s.rule.trim(),
    implementation: (s.implementation ?? prev?.implementation ?? "").trim(),
    golden: s.golden ?? prev?.golden ?? [],
    version: (prev?.version ?? 0) + 1,
    by: s.by ?? process.env.USER ?? "human",
    at: nowIso(),
  });
  writeJson(path(f, clientId), { standards: [...all.filter((x) => x.key !== s.key), next].sort((a, b) => a.key.localeCompare(b.key)) });
  appendJsonl(join(clientDir(f, clientId), "standards-history.jsonl"), next);
  renderStandards(f, clientId);
  return next;
}

export function renderStandards(f: Factory, clientId: string): void {
  const all = loadStandards(f, clientId);
  const body = all.length
    ? all
        .map(
          (s) =>
            `### \`${s.key}\` (v${s.version})\n- Rule: ${s.rule}\n${s.implementation ? `- Implementation: ${s.implementation}\n` : ""}${
              s.golden.length ? `- Golden records: ${s.golden.map((g) => `${g.entityType} ${g.recordId} → ${g.expect}`).join("; ")}\n` : ""
            }- Set by ${s.by}, ${s.at.slice(0, 10)}`,
        )
        .join("\n\n")
    : "None yet.";
  writeAtomic(
    join(clientDir(f, clientId), "standards.md"),
    `# Client standards\n\nEvery play must follow these. Under \`## Standards\`, map each one to its implementation or say why it doesn't apply. Use plan.md for a workflow, spec.md for a saved segment or function. Generated from standards.json by \`gw client standard\`; don't edit.\n\n${body}\n`,
  );
}

function mappingRow(text: string, key: string): string | undefined {
  const body = text.split(/^## /m).slice(1).find((s) => s.split("\n", 1)[0]?.trim() === "Standards");
  return body?.split("\n").find((r) => r.trim().startsWith("|") && (r.includes(`\`${key}\``) || r.includes(`| ${key} `)));
}

export function standardApplies(text: string, key: string): boolean {
  const row = mappingRow(text, key);
  return !!row && !/\bn\/a\b/i.test(row);
}

export function checkStandards(dir: string, text: string, file: "plan.md" | "spec.md", segment = false): string[] {
  const standards = standardsIn(dir);
  if (!standards.length) return [];
  const errors: string[] = [];
  if (!/^## Standards\s*$/m.test(text)) return [`${file} is missing the heading "## Standards" (the client has standards every play must map)`];
  let contract = "";
  try {
    contract = readFileSync(join(dir, "contract.json"), "utf8");
  } catch {}
  for (const s of standards) {
    const row = mappingRow(text, s.key);
    if (!row) {
      errors.push(`${file} "## Standards" leaves out \`${s.key}\`: map it to ${file === "spec.md" ? "the deliverable" : "a node"}, or write "n/a" and why`);
      continue;
    }
    const applies = !/\bn\/a\b/i.test(row);
    if (!segment && applies && s.golden.length && !contract.includes(`std:${s.key}`)) {
      errors.push(`contract.json needs an assertion tagged std:${s.key} that runs its golden records (${s.golden.map((g) => `${g.entityType} ${g.recordId}`).join(", ")})`);
    }
  }
  return errors;
}
