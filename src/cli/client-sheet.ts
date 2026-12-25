import { type ClientSheet, collectSheet, approveSheet, buildSheet, recordShown, type SheetChange, type SheetGap, type SheetOutcome } from "../core/client-sheet.ts";
import type { ClientPart, SheetFact } from "../core/client-facts.ts";
import { saysExclusion } from "../core/client-text.ts";
import { type Factory, FactoryError } from "../core/factory.ts";
import { quoted } from "../core/printable.ts";
import { oneLine } from "../core/reasons.ts";
import { SecretError, type Vouched } from "../core/secrets.ts";
import { bold, dim, green, nextCommand, termWidth, truncate, wrap, yellow } from "./format.ts";

/** The client sheet as a person reads it (ORCHID-763). Every rule about it is in src/core/client-sheet.ts. */

const day = (iso: string) => iso.slice(0, 10);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const approveCommand = (client: string, hash: string, corrections: readonly string[] = [], vouched = false) =>
  ["gw client approve", client, "--expect", hash, ...corrections.map((c) => `--correct ${quoted(c)}`), ...(vouched ? ["--not-a-secret"] : [])].join(" ");

/** The page's sections in the order a person needs them: who must never be contacted comes out of the rules. */
function groups(sheet: ClientSheet): Array<{ title: string; facts: Array<SheetFact & { full: string }> }> {
  const of = (id: string, want: (key: string) => boolean = () => true) =>
    sheet.sections.filter((s) => s.id === id).flatMap((s) => s.facts.filter((x) => want(x.key)).map((x) => ({ ...x, full: `${s.id}.${x.key}` })));
  const title = (id: string) => sheet.sections.find((s) => s.id === id)?.title ?? "";
  const reach = (key: string) => key.startsWith("reach.");
  const decision = (key: string) => key.startsWith("decision.");
  return [
    { title: title("icp"), facts: of("icp") },
    { title: title("audiences"), facts: of("audiences") },
    { title: "Who must never be contacted", facts: of("rules", reach) },
    { title: title("reps"), facts: of("reps") },
    { title: title("rules"), facts: of("rules", (k) => !reach(k) && !decision(k)) },
    { title: "What the client decided", facts: of("rules", decision) },
    { title: title("fields"), facts: of("fields") },
  ].filter((g) => g.facts.length);
}

/** Known: a person said so, or the evidence is plain. Everything else is a guess to judge, or a gap. */
const standing = (x: SheetFact) => (x.state === "gap" ? "gap" : x.state === "confirmed" || x.settled ? "known" : "guess");

/**
 * A known fact goes without its key and evidence, and one already approved is cut to a line. One nobody approved yet is
 * whole, so no yes covers words that weren't shown, and so is one that says who is left out. `all` shows every fact like a guess.
 */
function factLines(x: SheetFact & { full: string }, width: number, read: string, all: boolean): string[] {
  const label = standing(x).padEnd(7);
  if (x.state === "confirmed" && !all && !saysExclusion(x.key, x.says)) return [`  ${dim(label)}${truncate(oneLine(x.says), width - 9)}`];
  const [first, ...rest] = wrap(oneLine(x.says), width, " ".repeat(9));
  if (standing(x) === "known" && !all) return [`  ${dim(label)}${first!.slice(9)}`, ...rest];
  return [
    `  ${standing(x) === "known" ? dim(label) : yellow(label)}${first!.slice(9)}`,
    ...rest,
    ...wrap(oneLine([x.full, x.evidence, day(x.asOf) !== read ? `as of ${day(x.asOf)}` : ""].filter(Boolean).join("; ")), width, " ".repeat(9)).map(dim),
  ];
}

const gapLines = (gaps: readonly SheetGap[], width: number) => gaps.flatMap((g) => wrap(`${g.title}: ${oneLine(g.why)}`, width, "    ").map((l, i) => (i ? l : `  ${l.trimStart()}`)));

function questionLines(sheet: ClientSheet, width: number, all: boolean): string[] {
  const asks = sheet.sections.flatMap((s) => s.facts.flatMap((x) => (x.ask ? [{ full: `${s.id}.${x.key}`, ask: x.ask, evidence: x.evidence }] : [])));
  if (!asks.length) return [];
  return [
    "",
    bold(`${count(asks.length, "question")} first`) + dim(" (approving takes the recommended answer)"),
    ...asks.flatMap(({ full, ask, evidence }) => [
      ...wrap(oneLine(ask.question), width, "    ").map((l, i) => (i ? l : yellow(`  ? ${l.trimStart()}`))),
      ...ask.options.flatMap((o, n) => wrap(`${n + 1}. ${oneLine(o)}${o === ask.recommended ? " (recommended)" : ""}`, width, "       ").map((l, i) => (i ? l : `    ${l.trimStart()}`))),
      ...wrap(oneLine(`${all ? `${evidence.replace(/\.$/, "")}. ` : ""}To pick another: --correct "${full}=<number>"`), width, "    ").map(dim),
    ]),
  ];
}

/** Lines of one section on the page. A longer section shows what needs a person first and says how many it left out. */
const SECTION_LINES = 10;

function sectionLines(g: ReturnType<typeof groups>[number], sheet: ClientSheet, width: number, read: string, all: boolean): string[] {
  // A line with a question is at the top of the page already.
  const facts = g.facts.filter((x) => !x.ask);
  if (!facts.length) return [];
  const must = (x: SheetFact) => x.state === "gap" || saysExclusion(x.key, x.says);
  const page = all ? facts : facts.filter((x) => !x.detail || must(x));
  const long = !all && page.length > SECTION_LINES;
  const order = { guess: 0, gap: 1, known: 2 } as const;
  const sorted = [...page].sort((a, b) => order[standing(a)] - order[standing(b)]);
  const shown = long ? sorted.filter((x, i) => i < SECTION_LINES || must(x)) : all ? facts : sorted;
  const left = facts.filter((x) => !shown.includes(x));
  const guesses = left.filter((x) => standing(x) === "guess").length;
  return [
    "",
    bold(g.title),
    ...shown.flatMap((x) => factLines(x, width, read, all)),
    ...(left.length ? [...wrap(`and ${count(left.length, "more line")}${guesses ? `, ${count(guesses, "guess", "guesses")} among them` : ""}, which approving covers too:`, width, "         "), `         gw client sheet ${sheet.client} --all`].map(dim) : []),
  ];
}

/** The page, ending with the command that approves it. `all` leaves nothing out. */
export function sheetLines(sheet: ClientSheet, width = termWidth(), all = false): string[] {
  const facts = sheet.sections.flatMap((s) => s.facts);
  const n = (is: ReturnType<typeof standing>) => facts.filter((x) => standing(x) === is).length;
  const missing = n("gap") + sheet.gaps.length;
  const { approved } = sheet;
  // One date for the page; a line says its own only when it differs.
  const days = facts.map((x) => day(x.asOf));
  const read = [...days].sort((a, b) => days.filter((d) => d === b).length - days.filter((d) => d === a).length || b.localeCompare(a))[0] ?? "";
  const lines = [
    bold(`${sheet.name}: ${n("known")} known, ${count(n("guess"), "guess", "guesses")}, ${count(missing, "gap")}`) + (read ? dim(` (read ${read})`) : ""),
    ...wrap(
      approved?.current
        ? `Approved by ${approved.by} on ${day(approved.at)}, and nothing changed since. Every play started after that uses it.`
        : approved
          ? `Approved by ${approved.by} on ${day(approved.at)}, and it reads differently now.`
          : "Not approved yet. Fix what is wrong and approve it once; every later play uses it.",
      width,
    ),
    ...questionLines(sheet, width, all),
    ...groups(sheet).flatMap((g) => sectionLines(g, sheet, width, read, all)),
  ];
  if (sheet.gaps.length) lines.push("", bold("Not known"), ...gapLines(sheet.gaps, width));
  if (sheet.unread.length) lines.push("", bold("Couldn't be read this time"), ...gapLines(sheet.unread, width));
  if (!all && facts.some((x) => !x.ask && standing(x) === "known")) lines.push("", dim("Every line whole, with its key and evidence:"), dim(`  gw client sheet ${sheet.client} --all`));
  lines.push("");
  if (!facts.length) return [...lines, nextCommand(`gw client research ${sheet.client}`)];
  if (approved?.current) return [...lines, nextCommand(`gw idea ${sheet.client} "<the ask, in the client's words>"`)];
  const example = facts.find((x) => standing(x) === "guess") ?? facts[0]!;
  const full = `${sheet.sections.find((s) => s.facts.includes(example))!.id}.${example.key}`;
  return [...lines, ...wrap(`To fix lines while approving, add for each: --correct "${full}=<what is right>"`, width).map(dim), nextCommand(approveCommand(sheet.client, sheet.hash))];
}

export function changeLines(changes: readonly SheetChange[], width = termWidth()): string[] {
  const said = (label: string, text: string | null) => wrap(`${label} ${oneLine(text ?? "nothing")}`, width, "           ").map((l, i) => (i ? l : `    ${l.trimStart()}`));
  return changes.flatMap((c) => [`  ${c.key}`, ...said("was:", c.before).map(dim), ...said("now:", c.after)]);
}

/** Show the page, reading the client's fields first when nobody has yet. */
export async function showSheet(f: Factory, client: string, parts?: readonly ClientPart[]): Promise<ClientSheet> {
  await collectSheet(f, client, { parts, onlyMissing: true });
  const sheet = buildSheet(f, client, parts);
  recordShown(f, sheet);
  return sheet;
}

const asksAgainLines = (plays: readonly string[], width: number) =>
  plays.length ? ["", ...wrap(`! A rule or a mapped field changed, so Gate A asks again for ${plays.join(", ")}. Other running plays go on as they were.`, width).map((l) => yellow(l))] : [];

function approvedLines(o: Extract<SheetOutcome, { kind: "approved" }>, width: number): string[] {
  const { sheet } = o;
  const known = sheet.sections.flatMap((s) => s.facts).filter((x) => x.state !== "gap").length;
  return [
    `${green("✓")} Approved ${sheet.client}'s sheet: ${count(known, "fact")}. Every play started from now on uses it.`,
    ...(o.corrected.length ? ["", "Corrected:", ...changeLines(o.corrected, width)] : []),
    ...(sheet.gaps.length ? ["", "Still not known:", ...gapLines(sheet.gaps, width)] : []),
    ...asksAgainLines(o.asksAgain, width),
  ];
}

export interface Approval {
  outcome: Exclude<SheetOutcome, { kind: "reread" }> | { kind: "reread"; sheet: ClientSheet; saved: string[]; kept: string[]; asksAgain: string[] };
  lines: string[];
  next: string;
}

/**
 * Approve the page with the corrections a person typed. When it can't be taken, the message ends with the command that
 * sends the same words again, so nothing typed is lost.
 */
export async function approve(f: Factory, client: string, a: { expect: string; corrections: readonly string[]; vouched?: Vouched; parts?: readonly ClientPart[]; width?: number }): Promise<Approval> {
  const width = a.width ?? termWidth();
  const again = (hash: string, words = a.corrections) => approveCommand(client, hash, words, a.vouched?.notASecret && words.length > 0);
  let outcome: SheetOutcome;
  try {
    outcome = approveSheet(f, client, a);
  } catch (e) {
    if (!(e instanceof FactoryError) || e instanceof SecretError || !a.corrections.length) throw e;
    throw new FactoryError(`Nothing was saved: ${e.message.replace(/\.?$/, ".")}\nYour words, to fix and send again:\nnext: ${again(a.expect)}`);
  }
  if (outcome.kind === "approved") return { outcome, lines: approvedLines(outcome, width), next: `gw idea ${client} "<the ask, in the client's words>"` };
  if (outcome.kind === "reread") {
    await collectSheet(f, client, { parts: outcome.parts });
    const sheet = buildSheet(f, client, a.parts);
    recordShown(f, sheet);
    return {
      outcome: { kind: "reread", sheet, saved: outcome.saved, kept: outcome.kept, asksAgain: outcome.asksAgain },
      lines: [
        ...wrap(`Saved ${outcome.saved.join(", ")}, and read ${client} again with it. The counts below are new, so nothing is approved yet.`, width).map((l) => yellow(l)),
        ...asksAgainLines(outcome.asksAgain, width),
        "",
        ...sheetLines(sheet, width).slice(0, -1),
      ],
      next: again(sheet.hash, outcome.kept),
    };
  }
  recordShown(f, outcome.sheet);
  const { sheet, changes } = outcome;
  const by = sheet.approved?.current ? `Nothing was approved again: ${sheet.approved.by} approved ${client}'s sheet on ${day(sheet.approved.at)}.` : null;
  const lines = changes?.length
    ? [yellow(by ?? `Nothing was approved: ${client}'s sheet changed since you read it.`), "", ...changeLines(changes, width), ""]
    : changes
      ? [yellow(`Nothing was approved: part of ${client}'s sheet can or can't be read since you saw it.`), "", ...sheetLines(sheet, width).slice(0, -2), ""]
      : [yellow(`Nothing was approved: ${a.expect} isn't the code of ${client}'s sheet as it stands.`), "", ...sheetLines(sheet, width).slice(0, -2), ""];
  return { outcome, lines, next: again(sheet.hash) };
}

/**
 * Setup's one step for the sheet (`gw start`, the Herdr form): show the page, take corrections as they are typed, and
 * approve on Enter. False when the person stops; their corrections are then in the command it logs.
 */
export async function reviewSheet(f: Factory, client: string, ask: (q: string) => Promise<string | null>, log: (line: string) => void, parts?: readonly ClientPart[]): Promise<boolean> {
  let sheet = await showSheet(f, client, parts);
  const width = Math.min(80, termWidth()) - 2; // indented by two under setup's own steps
  const page = (s: ClientSheet) => { for (const l of sheetLines(s, width).slice(0, -2)) log(`  ${l}`); };
  page(sheet);
  const corrections: string[] = [];
  for (;;) {
    const typed = (await ask(`Press Enter to approve${corrections.length ? ` with ${count(corrections.length, "correction")}` : ""}, or fix a line (<line>=<what is right>) › `))?.trim();
    if (typed === undefined || /^(?:n|no|stop|q|quit)$/i.test(typed)) {
      if (corrections.length) log(nextCommand(approveCommand(client, sheet.hash, corrections)));
      return false;
    }
    if (typed && !/^(?:y|yes|ok)$/i.test(typed)) {
      try {
        const { parseCorrections } = await import("../core/client-sheet.ts");
        parseCorrections(sheet, [...corrections, typed]);
        corrections.push(typed);
      } catch (e) {
        log(yellow(`  ${(e as Error).message}`));
      }
      continue;
    }
    try {
      const { outcome, lines } = await approve(f, client, { expect: sheet.hash, corrections, parts, width });
      for (const l of lines) log(`  ${l}`);
      if (outcome.kind === "approved") return true;
      sheet = outcome.sheet;
      if (outcome.kind === "reread") corrections.splice(0, corrections.length, ...outcome.kept);
    } catch (e) {
      // One of the corrections can't be taken: they are shown again, and typed anew.
      log(yellow(`  ${(e as Error).message}`));
      corrections.length = 0;
    }
  }
}
