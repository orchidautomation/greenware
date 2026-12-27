import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayxReads } from "../clay/clayx.ts";
import type { Factory } from "./factory.ts";
import { writeAtomic, writeJson } from "./fsutil.ts";
import { approvedProfile, callOptions, fieldList, fieldsNamed, ICP_STANDARD, IN_CLAY, keepAgentReading, RESEARCH_SAID, secretIn, statedInClay, statedInContext, statedInStandard, type StatedText, valueList, VALUES_LISTED } from "./icp.ts";
import { AgentReading, quoteProblems, readTogether } from "./icp-reading.ts";
import { countryKey, crmLabel, valueKey } from "./icp-rule.ts";
import type { ClientConfig } from "./schemas.ts";
import { ProposedStandards } from "./standards.ts";

/**
 * What `gw client research` adds for the customer profile (ORCHID-745): it hands its agent the profile as the client words
 * it and the names the client's companies hold in Clay, and keeps the agent's reading for `gw client icp` to check. The
 * reading is optional: without a usable one, gw reads the words alone, as it always could.
 */

export const READING_OUTPUT = "icp-reading.json";
export const PROFILE_FACT = "stated-profile.md";
export const NAMES_FACT = "clay-names.json";
/** Names an agent can choose from; the most common come first. */
const NAMES_GIVEN = 1_000;

export interface ReadingBrief {
  /** The client's own words, or null when nothing is stated and the agent reads the standard it proposes. */
  stated: StatedText | null;
  /** The keys of the industries the client's companies hold. */
  industries: string[];
  /** Why no reading is asked for. Null when one is. */
  skip: string | null;
  facts: Array<{ source: string; ok: boolean; detail: string }>;
}

/** Writes the two facts files the agent reads the profile from. `edited`: a person wrote CLAUDE.md. Free, read-only Clay calls. */
export async function readingBrief(f: Factory, client: ClientConfig, factsDir: string, edited: boolean): Promise<ReadingBrief> {
  const none = (skip: string): ReadingBrief => ({ stated: null, industries: [], skip, facts: [] });
  if (approvedProfile(f, client.id)) return none("a person approved this client's profile already");
  const context = join(factsDir, "business-context.json");
  const inClay = existsSync(context) ? statedInClay({ exitCode: 0, json: JSON.parse(readFileSync(context, "utf8")) as unknown }) : null;
  const stated = statedInStandard(f, client.id) ?? (edited ? statedInContext(f, client.id) : null) ?? inClay ?? null;
  const secret = secretIn(stated);
  if (secret) return none(secret);

  const o = callOptions(f, client);
  const [list] = await clayxReads([["audiences", "fields", "list", "--entity-type", "companies", "--include-fill-rates"]], o);
  // Simulated Clay has no fill rates.
  const all = fieldList(list!) ?? fieldList((await clayxReads([["audiences", "fields", "list", "--entity-type", "companies"]], o))[0]!) ?? [];
  const names = async (what: "industries" | "countries", key: (v: string) => string): Promise<string[]> => {
    const field = fieldsNamed(f, client.id, all, "companies", what)[0];
    if (!field) return [];
    const [got] = await clayxReads([["audiences", "fields", "list-values", field.id, "--entity-type", "companies", "--limit", String(VALUES_LISTED)]], o);
    const plain = (valueList(got!)?.values ?? []).flatMap((v) => crmLabel(v.value) ?? []);
    return plain.filter((v, i) => plain.findIndex((x) => key(x) === key(v)) === i);
  };
  const industries = await names("industries", valueKey);
  const countries = await names("countries", countryKey);
  writeJson(join(factsDir, NAMES_FACT), { industries: industries.slice(0, NAMES_GIVEN), countries: countries.slice(0, NAMES_GIVEN) });
  if (stated) writeAtomic(join(factsDir, PROFILE_FACT), `${stated.text}\n`);
  return {
    stated, industries: industries.map(valueKey), skip: null,
    facts: [
      { source: "the client's stated profile", ok: stated !== null, detail: stated ? `${stated.source}, word for word (${PROFILE_FACT})` : "none is stated yet" },
      { source: "clay audiences fields list-values (company industry and country)", ok: industries.length + countries.length > 0, detail: `${industries.length} industries, ${countries.length} countries (${NAMES_FACT})` },
    ],
  };
}

/** What the prompt says about where the words to read are. */
export const wordsToRead = (b: ReadingBrief, factsDir: string, workDir: string): string =>
  b.stated ? `\`${join(factsDir, PROFILE_FACT)}\`: the profile as this client states it (${b.stated.source}). Read those words and no others, your own \`${ICP_STANDARD}\` rule included.`
    : `the \`rule\` you wrote for \`${ICP_STANDARD}\` in \`${join(workDir, "standards.json")}\`, because this client states no profile yet. Write that rule first, then read it as if somebody else had.`;

type Found = { text: { source: string; text: string }; reading: AgentReadingOut } | { problems: string[] };
type AgentReadingOut = ReturnType<typeof AgentReading.parse>;

function found(workDir: string, b: ReadingBrief): Found {
  const path = join(workDir, READING_OUTPUT);
  if (!existsSync(path)) return { problems: [`${READING_OUTPUT} is missing`] };
  let reading: AgentReadingOut;
  try {
    const got = AgentReading.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!got.success) return { problems: got.error.issues.slice(0, 10).map((i) => `${READING_OUTPUT}: ${i.path.join(".") || "the file"}: ${i.message}`) };
    reading = got.data;
  } catch {
    return { problems: [`${READING_OUTPUT} isn't JSON`] };
  }
  if (b.stated) return { text: b.stated, reading };
  let rule: string | undefined;
  try {
    rule = ProposedStandards.parse(JSON.parse(readFileSync(join(workDir, "standards.json"), "utf8"))).standards.find((s) => s.key === ICP_STANDARD)?.rule;
  } catch {
    /* reported as no rule to read */
  }
  return rule ? { text: { source: RESEARCH_SAID, text: rule }, reading } : { problems: [`standards.json has no valid ${ICP_STANDARD} rule, so ${READING_OUTPUT} reads nothing`] };
}

/** What the agent has to mend in its reading, in words it can act on. Empty when it stands, or none was asked for. */
export function readingErrors(workDir: string, b: ReadingBrief): string[] {
  if (b.skip) return [];
  const x = found(workDir, b);
  if ("problems" in x) return x.problems;
  const { text } = x.text;
  const problems = quoteProblems(text, x.reading.clauses, b.industries);
  return problems.length ? problems : readTogether(text, x.reading.clauses, b.industries)!.problems;
}

/** Keeps a reading whose quotes add up to the client's words. Says what became of it, and whether it is one of the client's own words. */
export function keepReading(f: Factory, clientId: string, workDir: string, b: ReadingBrief): { says: string; ofClient: boolean } {
  const no = (says: string) => ({ says, ofClient: false });
  if (b.skip) return no(`The customer profile wasn't read: ${b.skip}.`);
  const x = found(workDir, b);
  const problems = "problems" in x ? x.problems : [...(secretIn({ ...x.text, how: "" }) ? ["the words it reads look like they hold a password or key"] : []), ...quoteProblems(x.text.text, x.reading.clauses, b.industries)];
  if ("problems" in x || problems.length) return no(`The agent's reading of the customer profile isn't used (${problems.slice(0, 3).join("; ")}), so gw reads the words alone.`);
  keepAgentReading(f, clientId, x.text, x.reading);
  const { lines, doubt, nameless } = readTogether(x.text.text, x.reading.clauses, b.industries)!;
  const agents = lines.filter((l) => l.by === "agent");
  const open = doubt.length || nameless.length;
  return { says: `Read the customer profile in ${x.text.source}: ${open ? "some of it is a question for you" : agents.length ? `compare ${agents.length === 1 ? "one line" : `${agents.length} lines`} with the client's words before you approve` : "every line of it is plain, so there is nothing to compare"}. See it: gw client icp ${clientId}`, ofClient: b.stated !== null };
}
