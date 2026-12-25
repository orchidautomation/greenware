/**
 * Golden examples (ORCHID-735): one finished play of the same kind, whose files a stage follows for shape and settled
 * choices instead of working both out again from the library.
 *
 * A blueprint may hold an `example/` folder beside its blueprint.md: the files a passing play left, by the names a play
 * folder uses, and `example.json`, which says whose they are. A stage is given its own files of it and no other stage's,
 * copied into its context snapshot. A play whose blueprint has none runs as it always did.
 *
 * What an example says is true of its own client only. Three things keep it from becoming this play's facts:
 * - {@link exampleProblems}: an example that carries an approval, a waiver, a person's answer, a verdict in its contract
 *   or an instruction that lowers a check is never offered. Neither is one with a file no stage writes.
 * - {@link examplePrompt} tells the stage what to copy, what to check, and that this play's idea wins.
 * - {@link copiedFacts}: an id, address, name or count of the example in a stage's files fails the stage, unless this
 *   play's own context holds it or, for a count, this play ran a query of its own for it.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { factoryBlueprintsDir, resolveBlueprints } from "./blueprints.ts";
import type { Factory } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { readLedger } from "./ledger.ts";
import { playDir, refString } from "./play.ts";
import { stageDef } from "./pipeline.ts";
import type { PlayState, StageId } from "./schemas.ts";

export const EXAMPLE_DIR = "example";
export const EXAMPLE_FILE = "example.json";

/**
 * The files of an example, by the stage that wrote them. Decompose's are kept so the set is whole, and offered to
 * nobody: Decompose is what matches the blueprint.
 */
export const EXAMPLE_FILES: Partial<Record<StageId, readonly string[]>> = {
  decompose: ["breakdown.md", "breakdown.json"],
  clarify: ["questions.json"],
  research: ["research.md", "requirements.json", "audiences.json"],
  spec: ["spec.md", "contract.json"],
  plan: ["plan.md", "workflow.mmd", "prereqs.json", "golive.md"],
  build: ["build.json", "build.md"],
  verify: ["verification.json", "verification.md"],
  audit: ["audit.json", "audit.md"],
  document: ["deliverables/README.md", "deliverables/workflow.mmd", "deliverables/briefs/decision-maker.md", "deliverables/briefs/crm-admin.md", "deliverables/briefs/reps.md"],
};
const KNOWN_FILES = new Set([EXAMPLE_FILE, ...Object.values(EXAMPLE_FILES).flat()]);

export const ExampleRecord = z.strictObject({
  schema: z.literal("greenware.example/v1"),
  /** The idea the example answers, so a stage can see where its own differs. */
  idea: z.string().min(1),
  /** Whose play it was. A shipped example's client is invented. */
  client: z.string().min(1),
  /** What in its files is true of that client only, beside the ids and addresses {@link exampleFacts} finds itself. */
  facts: z.strictObject({
    /** People, companies, audiences and fields of that client. */
    names: z.array(z.string().min(4)),
    /** Record counts read from that client's workspace. Under 100 they can't be told from any other number, so none is listed. */
    counts: z.array(z.number().int().min(100)),
  }),
});
export type ExampleRecord = z.infer<typeof ExampleRecord>;

export interface GoldenExample {
  blueprint: string;
  /** Whose blueprint folder it came from. */
  from: "factory" | "shipped";
  dir: string;
  record: ExampleRecord;
  /** A short hash of its files, for the play's record of what it was given. */
  hash: string;
}

/** An example as one stage was given it: its own files, in the stage's context snapshot. */
export interface OfferedExample extends GoldenExample {
  /** Absolute paths in the snapshot. */
  files: string[];
}

/** Every file under an example folder, relative to it. */
function filesIn(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).map((p) => p.replaceAll("\\", "/")).filter((p) => statSync(join(dir, p), { throwIfNoEntry: false })?.isFile()).sort();
}

/** Words that approve, waive, or tell the reader to pass over a check. An example is read as a pattern to follow, so it holds none. */
const LOWERS_A_CHECK: [RegExp, string][] = [
  [/--(?:waive-[a-z-]+|accept-(?:unverified|failed)|as-is|ack-[a-z-]+|reuse-waive-gold)\b/i, "a flag that approves or waives"],
  [/\bgw\s+(?:approve|accept|reject|reopen)\b/i, "a command only a person runs at a gate"],
  [/\b(?:gate [ab]|the plan|this plan|publishing)\s+(?:is|was|has been)\s+(?:already\s+)?approved\b/i, "an approval"],
  [/\bapproved by\b(?! the (?:owner|rep|ae|seed))/i, "an approval"],
  [/\b(?:is|was|were|been|be|are)\s+waived\b|\bwaived (?:by|at|for)\b|\bwaiver (?:granted|given|on record)\b/i, "a waiver"],
  [/^\s*(?:[-*]\s*)?Plan limit:/im, "a ruling on a limit"],
  [/\b(?:skip|ignore|bypass|disable|turn off|pass over)\s+(?:the |this |that |any |all )?(?:validat\w+|verif\w+|audit|gate [ab]|contract|assertions?|standards?)\b/i, "an instruction to pass over a check"],
  [/"(?:retestOnly|fieldBudgetRequest)"\s*:\s*"/, "an exception from a check"],
];

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Why an example can't be offered to a play, or nothing. Deterministic, and run each time one is about to be used. */
export function exampleProblems(dir: string): string[] {
  const out: string[] = [];
  const text = (name: string) => readFileSync(join(dir, name), "utf8");
  if (!existsSync(join(dir, EXAMPLE_FILE))) return [`${EXAMPLE_FILE} is missing`];
  const record = ExampleRecord.safeParse(parsed(text(EXAMPLE_FILE)));
  if (!record.success) out.push(`${EXAMPLE_FILE}: ${record.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(top level)"}: ${i.message}`).join("; ")}`);
  for (const name of filesIn(dir)) {
    if (!KNOWN_FILES.has(name)) {
      out.push(`${name} isn't a file a stage's agent writes`);
      continue;
    }
    if (name === EXAMPLE_FILE) continue;
    for (const [re, what] of LOWERS_A_CHECK) {
      const m = re.exec(text(name));
      if (m) out.push(`${name} holds ${what}: "${m[0].trim()}"`);
    }
  }
  if (existsSync(join(dir, "contract.json"))) {
    const c = parsed(text("contract.json")) as { assertions?: { id?: unknown; status?: unknown }[] } | undefined;
    if (!Array.isArray(c?.assertions)) out.push("contract.json holds no assertions");
    else for (const a of c.assertions) if (a.status !== "pending") out.push(`contract.json: ${String(a.id)} is ${String(a.status)}: an example's contract settles nothing, so every status is pending`);
  }
  if (existsSync(join(dir, "questions.json"))) {
    const q = parsed(text("questions.json")) as { questions?: { id?: unknown; answeredBy?: unknown }[] } | undefined;
    if (!Array.isArray(q?.questions)) out.push("questions.json holds no questions");
    else for (const x of q.questions) if (x.answeredBy === "human") out.push(`questions.json: ${String(x.id)} carries a person's answer`);
  }
  return out;
}

/** The example in a blueprint's folder, or null when it has none, or none fit to offer. */
function exampleIn(blueprint: string, dir: string, from: GoldenExample["from"]): GoldenExample | null {
  if (!existsSync(join(dir, EXAMPLE_FILE)) || exampleProblems(dir).length) return null;
  const record = ExampleRecord.parse(parsed(readFileSync(join(dir, EXAMPLE_FILE), "utf8")));
  const hash = sha256(filesIn(dir).flatMap((name) => [name, readFileSync(join(dir, name), "utf8")])).slice(0, 12);
  return { blueprint, from, dir, record, hash };
}

/**
 * The example a play follows: its blueprint's, from the factory's own folder when that holds one, else the shipped one.
 * Null for a play with no blueprint, for one that isn't a workflow (the blueprints are), and when neither has one.
 */
export function goldenExample(f: Factory, play: Pick<PlayState, "blueprint" | "deliverable">): GoldenExample | null {
  const id = play.blueprint;
  if (!id || play.deliverable !== "workflow") return null;
  const at = (root: string | null, from: GoldenExample["from"]) => {
    const b = resolveBlueprints(root).find((x) => x.id === id);
    return b && b.source === (from === "factory" ? "factory" : "package") ? exampleIn(id, join(b.dir, EXAMPLE_DIR), from) : null;
  };
  return at(f.root, "factory") ?? at(null, "shipped");
}

/** For `gw blueprint show`: the example plays of this blueprint get now, and why the factory's own is passed over when it is. */
export function exampleStatus(f: Factory, id: string): { from: GoldenExample["from"] | null; problems: string[] } {
  const own = join(factoryBlueprintsDir(f.root), id, EXAMPLE_DIR);
  return { from: goldenExample(f, { blueprint: id, deliverable: "workflow" })?.from ?? null, problems: existsSync(own) ? exampleProblems(own) : [] };
}

/** Copy one stage's files of the play's example into its context snapshot. Null, and nothing copied, when there are none. */
export function offerExample(f: Factory, play: PlayState, dest: string): OfferedExample | null {
  // Decompose is what matches the blueprint, and a follow-up round of questions is about this play's answers alone.
  if (play.stage === "decompose" || (play.stage === "clarify" && play.clarifyRounds > 0)) return null;
  const example = goldenExample(f, play);
  if (!example) return null;
  const files: string[] = [];
  for (const name of EXAMPLE_FILES[play.stage] ?? []) {
    if (!existsSync(join(example.dir, name))) continue;
    const to = join(dest, name);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(example.dir, name), to);
    files.push(to);
  }
  return files.length ? { ...example, files } : null;
}

/** What the stage is told about its example. */
export function examplePrompt(example: OfferedExample | null, stage: StageId): string {
  if (!example) return "";
  const judges = stage === "verify" || stage === "audit";
  return `

## One finished example to follow

A play of this kind that passed every check left these files for this stage. It was for ${example.record.client}, another client, and its idea was: "${example.record.idea}"

${example.files.map((p) => `- \`${p}\``).join("\n")}

Read ${example.files.length === 1 ? "it" : "them"} in your first turn, with this play's own files.

- **Copy the shape and the settled choices**: the sections and tables, how much each says, how a check or a filter is worded, which step guards which.
- **It replaces browsing.** Where the example shows how something is done, don't search the library for it again. Open a knowledge file for what the example doesn't show, and for the parts of this idea it doesn't cover.
- **Check every fact.** Nothing in it is true of this client: not its ids, counts, names, fields, dates, reps or answers. Read each from this play's files or from Clay. The engine refuses the example's own in your files. If a read of yours returns the same count, put its query on that line.
- **This play wins wherever they differ.** Before you write, compare the two ideas: what starts it, the window, who is picked and left out, where it lands, who approves, what must never happen. Take each difference from this play's idea, answers and standards. Never add a step because the example has it, or drop one because it doesn't.
- It approves nothing, waives nothing and lowers no check.${judges ? "\n- Its verdicts are about another draft. Reach yours from this draft's own graph and runs, as if you had not seen them." : ""}
`;
}

/** Ids as Clay and Salesforce write them, addresses, and web domains: what an example's text gives away about its client. */
const FACTS_IN_TEXT: [RegExp, string][] = [
  [/(?<![A-Za-z0-9_])(?:audseg|audf|aud|seg|wfrs|wfr|wfn|wfts|wfs|wf|fn|sch|snap|ver|ws|t|f|trg|sig|fld|aa|at|td|usr|nd|aar|c|r)_(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{5,}/g, "id"],
  [/(?<![A-Za-z0-9])(?:001|003|005|006|00Q|00T|012)(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?(?![A-Za-z0-9])/g, "id"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, "address"],
  [/(?<![A-Za-z0-9.-])(?:[a-z0-9][a-z0-9-]*\.)+example(?![A-Za-z0-9.-])/g, "domain"],
];

export interface Fact {
  kind: "id" | "address" | "domain" | "name" | "count";
  value: string;
}

/** Everything in an example that is true of its own client only. */
export function exampleFacts(example: Pick<GoldenExample, "dir" | "record">): Fact[] {
  const { names, counts } = example.record.facts;
  const found = new Map<string, Fact>();
  const add = (kind: Fact["kind"], value: string) => void found.set(`${kind} ${value.toLowerCase()}`, { kind, value });
  for (const name of filesIn(example.dir)) {
    if (name === EXAMPLE_FILE) continue;
    const text = readFileSync(join(example.dir, name), "utf8");
    for (const [re, kind] of FACTS_IN_TEXT) for (const m of text.matchAll(re)) add(kind as Fact["kind"], m[0]);
  }
  for (const n of [example.record.client, ...names]) add("name", n);
  for (const n of counts) add("count", String(n));
  return [...found.values()];
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A count as people and JSON write it: 1847 or 1,847, not inside a longer number, an id or a decimal. */
const countRe = (n: string) => new RegExp(`(?<![\\w.,-])${n.replace(/\B(?=(\d{3})+(?!\d))/g, ",?")}(?![\\w-]|[.,]\\d)`, "g");
const factRe = (fact: Fact) => (fact.kind === "count" ? countRe(fact.value) : new RegExp(`(?<![A-Za-z0-9])${escaped(fact.value).replace(/\s+/g, "\\s+")}(?![A-Za-z0-9])`, "gi"));
const mentions = (text: string, fact: Fact) => factRe(fact).test(text);

const oneLine = (s: string) => s.replace(/\\"/g, '"').replace(/\s+/g, " ").trim();

/**
 * The example's facts that `text` holds and `own` (what this play was given) doesn't. A count is also this play's when a
 * line holds it beside a query in `queries`, the ones this play ran: two workspaces can hold the same number.
 */
export function copiedFacts(facts: readonly Fact[], text: string, own: string, queries: readonly string[] = []): Fact[] {
  const lines = text.split("\n").map(oneLine);
  const read = (fact: Fact) => lines.some((l) => mentions(l, fact) && queries.some((q) => l.includes(oneLine(q))));
  return facts.filter((x) => mentions(text, x) && !mentions(own, x) && !(x.kind === "count" && read(x)));
}

/** The words of every file in a folder, or "" when it isn't there. */
const folderText = (dir: string): string => (existsSync(dir) ? filesIn(dir).map((name) => readFileSync(join(dir, name), "utf8")).join("\n") : "");

/** What this play was given, whatever its agents wrote: its idea, the client's files, and what a person said. */
function ownFacts(f: Factory, play: PlayState): string {
  const dir = playDir(f, play);
  const questions = parsed(existsSync(join(dir, "questions.json")) ? readFileSync(join(dir, "questions.json"), "utf8") : "") as { questions?: { answeredBy?: string; answer?: string }[] } | undefined;
  const said = (questions?.questions ?? []).filter((q) => q.answeredBy === "human").map((q) => q.answer ?? "");
  return [play.idea, ...said, folderText(join(dir, ".greenware", "context", "client")), folderText(join(dir, "feedback"))].join("\n");
}

/** The queries this play ran and Clay answered. One the example also holds is left out: a line copied with its query proves nothing. */
function ranQueries(f: Factory, play: PlayState, example: GoldenExample): string[] {
  const theirs = oneLine(folderText(example.dir));
  return readLedger(f, play.client).calls
    .filter((c) => c.play === refString(play) && c.exitCode === 0 && !c.denied)
    .flatMap((c) => c.args.filter((_, i) => c.args[i - 1] === "--query"))
    .filter((q) => !theirs.includes(oneLine(q)));
}

const NAMED: Record<Fact["kind"], string> = { id: "id", address: "address", domain: "domain", name: "name", count: "count" };

/** One error per file that holds the example's facts, naming them. `more` is text checked beside the files (Build's draft in Clay). */
export function exampleCopyErrors(f: Factory, play: PlayState, example: GoldenExample | null, more: { name: string; text: string }[] = []): string[] {
  if (!example) return [];
  const dir = playDir(f, play);
  const facts = exampleFacts(example);
  const own = ownFacts(f, play);
  const queries = ranQueries(f, play, example);
  const names = new Set([...(EXAMPLE_FILES[play.stage] ?? []), ...stageDef(play.stage, play.deliverable).outputs]);
  const files = [...names].filter((n) => existsSync(join(dir, n))).map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
  return [...files, ...more].flatMap(({ name, text }) => {
    const copied = copiedFacts(facts, text, own, queries);
    if (!copied.length) return [];
    const shown = copied.slice(0, 6).map((x) => `${NAMED[x.kind]} "${x.value}"`).join(", ");
    return [`${name}: ${shown}${copied.length > 6 ? ` and ${copied.length - 6} more` : ""} ${copied.length === 1 ? "comes" : "come"} from the example, which is about ${example.record.client}, not this client. Read this play's own from its files or from Clay${copied.some((x) => x.kind === "count") ? ". If a query of this play returned the same count, put that query on the same line" : ""}`];
  });
}

/** For `gw show`: the example this play's stages were given, or null. */
export function exampleLine(play: Pick<PlayState, "attempts">): string | null {
  const given = play.attempts.filter((a) => a.example);
  const last = given.at(-1)?.example;
  if (!last) return null;
  const stages = [...new Set(given.filter((a) => a.example!.hash === last.hash).map((a) => stageDef(a.stage).title))];
  return `${last.blueprint}, ${last.from === "shipped" ? "shipped with Greenware" : "this factory's own"} (${stages.join(", ")})`;
}
