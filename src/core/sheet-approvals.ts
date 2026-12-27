import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { clientDir, type Factory } from "./factory.ts";
import { parseClientLine } from "./standards.ts";

/**
 * Every yes to a client sheet (ORCHID-763), oldest first: what was approved, word for word, and the corrections as they
 * were typed. A record of what a person said, not a home for facts: each fact lives in its own part's file.
 */
export const APPROVALS_FILE = "sheet-approvals.jsonl";

const ApprovedFact = z.object({ key: z.string(), says: z.string(), state: z.enum(["confirmed", "proposed", "gap"]), words: z.string().optional(), /** A fingerprint of the question the line still had. */ ask: z.string().optional(), against: z.array(z.object({ what: z.string(), count: z.number(), says: z.string() })).optional() });
export const SheetApproval = z.object({
  at: z.string(),
  by: z.string(),
  /** The sheet the person was looking at. */
  shown: z.string(),
  /** Each section as it stands after the yes, corrections applied. */
  sections: z.array(z.object({ id: z.string(), title: z.string(), hash: z.string(), facts: z.array(ApprovedFact) })),
  /** `section.key` to the words typed. */
  corrections: z.record(z.string(), z.string()),
});
export type SheetApproval = z.infer<typeof SheetApproval>;

/** Approvals in order. With `until`, only those made by then: what a play that started at that time goes by. */
export function sheetApprovals(f: Factory, clientId: string, until?: string): SheetApproval[] {
  const p = join(clientDir(f, clientId), APPROVALS_FILE);
  if (!existsSync(p)) return [];
  const all = readFileSync(p, "utf8").split("\n").flatMap((l, i) => (l.trim() ? [parseClientLine(l, i, SheetApproval, clientId, APPROVALS_FILE)] : []));
  return until ? all.filter((a) => a.at <= until) : all;
}

/** What the last approval says about each fact of one section, by key. */
export function approvedFacts(f: Factory, clientId: string, section: string): Map<string, string> {
  const last = sheetApprovals(f, clientId).at(-1)?.sections.find((s) => s.id === section);
  return new Map((last?.facts ?? []).map((x) => [x.key, x.says]));
}
