/** A client with a made-up CRM and an onboarding agent's reading of its profile, for the checks of the two together (ORCHID-745). */
import { afterAll, afterEach } from "bun:test";
import type { z } from "zod";
import { loadClient } from "../src/core/factory.ts";
import { ICP_STANDARD, icpDecision, icpPart, keepAgentReading } from "../src/core/icp.ts";
import { AgentReading } from "../src/core/icp-reading.ts";
import { setStandard } from "../src/core/standards.ts";
import { tempFactory, type TempFactory } from "./helpers.ts";
import { fakeCrm, type Group, type Scenario } from "./icp-clay.ts";

export type Entry = z.input<typeof AgentReading>["clauses"][number];
export const entries = (clauses: readonly Entry[]) => AgentReading.parse({ clauses }).clauses;
export const keys = (names: readonly string[]) => names.map((x) => x.toLowerCase());
export const limits = (r: { size: { min: number | null; max: number | null } | null; countries: string[] | null; industries: string[] | null }) => `${r.size ? `${r.size.min}-${r.size.max}` : ""} | ${r.countries ?? ""} | ${[...(r.industries ?? [])].sort()}`;

/** The answer that gives these limits, with nothing more ruled out. */
export const answered = (l: string): Record<string, string> => ((x) => ({ size: x[0] || "any", countries: x[1] || "any", industries: x[2] || "any", never: "none" }))(l.split(" | ").map((y) => y.trim()));

export const made: TempFactory[] = [];
const before = { clay: process.env.GW_CLAY_BIN, claude: process.env.GW_CLAUDE_BIN };
/** Each file that uses these calls it once. */
export function cleanUp(): void {
  afterEach(() => {
    delete process.env.GW_ONBOARD_SCENARIO;
    for (const [name, was] of [["GW_CLAY_BIN", before.clay], ["GW_CLAUDE_BIN", before.claude]] as const) was === undefined ? delete process.env[name] : (process.env[name] = was);
  });
  afterAll(() => made.forEach((t) => t.cleanup()));
}

const YEAR = [30, 120, 210, 300];
export const g = (won: number, lost: number, size: number, country: string, industry: string): Group => ({ won, lost, size, country, industry, days: YEAR });
/** A client that states `text`, with the agent's reading of it, and the page it gives. */
export function client(text: string, groups: Group[], clauses?: readonly Entry[], crm: Partial<Scenario> = {}) {
  const t = tempFactory();
  made.push(t);
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeCrm(t.f.root, { name: "made", groups, ...crm }).bin;
  setStandard(t.f, "acme", { key: ICP_STANDARD, rule: text });
  const agent = (cs: readonly Entry[], of = text) => keepAgentReading(t.f, "acme", { source: "the standard", text: of }, { clauses: entries(cs) });
  if (clauses) agent(clauses);
  return {
    f: t.f, agent,
    page: async () => (await icpPart.collect(t.f, loadClient(t.f, "acme")), icpDecision(t.f, "acme")!),
    yes: (set: Record<string, string> = {}) => icpPart.accept(t.f, "acme", { ...set, expect: icpDecision(t.f, "acme")!.hash }, "dana"),
  };
}
