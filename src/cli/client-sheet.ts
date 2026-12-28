import { CopyError } from "../core/client-copy.ts";
import { emailsIn } from "../core/contact-details.ts";
import { AddressLineError, refuseLineAddresses, type ClientSheet, collectSheet, approveSheet, type AskedPage, buildSheet, inWords, notReadWhole, openQuestions, pageShown, parseCorrections, previewSheet, questionsLeft, readAgainFirst, readCorrections, recordShown, saidStillThere, soleQuestion, type SheetChange, type SheetRead, type SheetGap, type SheetOutcome, stillAnswers, UnansweredError, withoutNumbers } from "../core/client-sheet.ts";
import type { ClientPart, SheetFact } from "../core/client-facts.ts";
import { type Factory, FactoryError } from "../core/factory.ts";
import { gateBStandardsProblem } from "../core/gates.ts";
import { loadPlay } from "../core/play.ts";
import { nextStep, showFirst } from "../core/next.ts";
import { numberIn, plainAnswer } from "../core/plain-answer.ts";
import { quoted } from "../core/printable.ts";
import { hiderOf } from "../core/kept-addresses.ts";
import { oneLine } from "../core/reasons.ts";
import type { AffectedPlay } from "../core/reps.ts";
import { SecretError, shownBack, type Vouched } from "../core/secrets.ts";
import { isSizeQuestion, SIZE_LINE } from "../core/size-question.ts";
import { bold, dim, green, nextCommand, termWidth, wrap, yellow } from "./format.ts";
import { showReading } from "./progress.ts";
import { type Screen, showToEnd } from "./read-to-end.ts";

/** The client sheet as a person reads it (ORCHID-763). Every rule about it is in src/core/client-sheet.ts. */

const day = (iso: string) => iso.slice(0, 10);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** `branch`: the person is working with `--branch`, so the command that sends their words again keeps it. */
export const approveCommand = (client: string, hash: string, corrections: readonly string[] = [], vouched = false, branch = false) =>
  ["gw client approve", client, "--expect", hash, ...corrections.map((c) => `--correct ${quoted(c)}`), ...(vouched ? ["--not-a-secret"] : []), ...(branch ? ["--branch"] : [])].join(" ");

/** The command that says yes to this page: with a blank to fill in for every question only the person can answer. */
export const yesCommand = (sheet: ClientSheet, corrections: readonly string[] = [], vouched = false, branch = false, hash = sheet.hash) =>
  approveCommand(sheet.client, hash, [...corrections, ...openQuestions(sheet, corrections).map((q) => `${q.key}=<${q.numbers}>`)], vouched, branch);

/** The questions a yes with these corrections leaves as they are, and what that means: said beside the yes, because the questions themselves may have scrolled away. */
export function openLine(sheet: ClientSheet, corrections: readonly string[] = [], width = termWidth()): string[] {
  const typed = new Set(corrections.map((x) => x.split(/[=:]/)[0]!.trim().toLowerCase()));
  const left = sheet.sections.flatMap((s) => s.facts.filter((x) => x.ask && !typed.has(x.key.toLowerCase()) && !typed.has(`${s.id}.${x.key}`.toLowerCase())).map((x) => ({ meanwhile: x.ask!.meanwhile, needs: x.ask!.recommended === undefined })));
  if (!left.length) return [];
  const needs = left.filter((x) => x.needs).length;
  const owners = (is: "held" | "kept") => left.filter((x) => x.meanwhile === is && !x.needs).length;
  const [held, kept] = [owners("held"), owners("kept")];
  const taken = left.length - needs - held - kept;
  const of = (n: number) => (n < left.length ? `${n} of them` : n === 1 ? "it" : "them");
  return wrap([
    `${count(left.length, "question")} still open.`,
    ...(needs ? [`Nothing is approved until you answer ${of(needs)}.`] : []),
    ...(taken ? [`Approving takes the recommended answer to ${of(taken)}.`] : []),
    ...(held ? [`What ${count(held, "owner")} own${held === 1 ? "s" : ""} stays held until you say who ${held === 1 ? "that is" : "they are"}.`] : []),
    ...(kept ? [`${count(kept, "owner")} wait${kept === 1 ? "s" : ""} for your decision: the rep who has the work now keeps it until you choose.`] : []),
  ].join(" "), width).map((l) => yellow(l));
}

/** Whom a yes says still works there (saidStillThere), naming every one of them: it stands beside the yes, never only on their own lines further up. */
function stillThereLines(who: readonly string[], width = termWidth()): string[] {
  if (!who.length) return [];
  const one = who.length === 1;
  return wrap(oneLine(`Approving says ${one ? "this rep still works" : `these ${who.length} reps still work`} there and gives ${one ? "them" : "each"} the work they own: ${who.join(", ")}. If one left, correct that line instead.`), width).map((l) => yellow(l));
}
/** What a person has to know where they say yes: the questions it leaves open, and whom it says still works there. */
export const yesLines = (f: Factory, sheet: ClientSheet, corrections: readonly string[] = [], width = termWidth(), o: { parts?: readonly ClientPart[]; vouched?: Vouched } = {}): string[] => [...openLine(sheet, corrections, width), ...stillThereLines(saidStillThere(f, sheet, corrections, o), width)];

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

/** How many counts against a line it names before it says how many more there are. `--all` has them in the evidence. */
const AGAINST = 5;
const againstText = (all: NonNullable<SheetFact["against"]>) => `${all.slice(0, AGAINST).map((x) => x.says).join("; ")}${all.length > AGAINST ? `; and ${all.length - AGAINST} more like it, in --all` : ""}`;

/**
 * Every line is whole: a yes never covers words that weren't shown. A known one goes without its key and evidence, unless
 * the page leaves something of it out or something gw counted speaks against it. `all` shows every fact like a guess, with the rest of any list it shortens.
 */
function factLines(x: SheetFact & { full: string }, width: number, read: string, all: boolean): string[] {
  const label = standing(x).padEnd(7);
  const [first, ...rest] = wrap(oneLine(x.says), width, " ".repeat(9));
  if (standing(x) === "known" && !all && !x.words) return [`  ${dim(label)}${first!.slice(9)}`, ...rest, ...(x.against ? wrap(`${x.full}; ${againstText(x.against)}`, width, " ".repeat(9)).map((l) => yellow(l)) : [])];
  const since = x.asOf && day(x.asOf) !== read ? `as of ${day(x.asOf)}` : "";
  return [
    `  ${standing(x) === "known" ? dim(label) : yellow(label)}${first!.slice(9)}`,
    ...rest,
    ...wrap(oneLine([x.full, x.evidence, all && x.rest ? x.rest : "", since].filter(Boolean).join("; ")), width, " ".repeat(9)).map(dim),
  ];
}

const gapLines = (gaps: readonly SheetGap[], width: number) => gaps.flatMap((g) => wrap(`${g.title}: ${oneLine(g.why)}`, width, "    ").map((l, i) => (i ? l : `  ${l.trimStart()}`)));

/**
 * How a question is answered: by the number of an option, or in a person's own words where the part says how those are
 * written. `prompt`: the page is read at setup's own prompt, which takes the line itself, or for the `only` question left
 * the answer alone. A command takes the line behind its flag.
 */
function answerHint(full: string, ask: NonNullable<SheetFact["ask"]>, prompt: "only" | "one of several" | null): string {
  const typed = (answer: string) => (prompt === "only" ? answer : prompt ? `${full}=${answer}` : `--correct "${full}=${answer}"`);
  const number = `${ask.recommended === undefined ? "To answer" : "To pick another"}${prompt ? ", type" : ":"} ${prompt === "only" ? "its number" : typed("<number>")}${ask.several ? ' (more than one: "<number>, <number>")' : ""}`;
  if (!ask.form) return number;
  const words = typed(ask.form);
  return ask.options.some((o) => o !== ask.recommended) ? `${number}. In your own words, for example: ${words}` : `To answer, ${prompt ? "type " : ""}for example: ${words}`;
}

type Asked = { key: string; ask: NonNullable<SheetFact["ask"]>; evidence?: string };
/** Questions with their answers and how to give one. `only`: typed at a prompt, where no other question is open. Null: in a command. */
function askedLines(asks: readonly Asked[], width: number, only: boolean | null): string[] {
  return asks.flatMap(({ key, ask, evidence }) => [
    ...wrap(oneLine(ask.question), width, "    ").map((l, i) => (i ? l : yellow(`  ? ${l.trimStart()}`))),
    ...ask.options.flatMap((o, n) => wrap(`${n + 1}. ${oneLine(o)}${o === ask.recommended ? " (recommended)" : ""}`, width, "       ").map((l, i) => (i ? l : `    ${l.trimStart()}`))),
    ...wrap(oneLine(`${evidence ? `${evidence.replace(/\.$/, "")}. ` : ""}${answerHint(key, ask, only === null ? null : only ? "only" : "one of several")}`), width, "    ").map(dim),
  ]);
}

function questionLines(sheet: ClientSheet, width: number, all: boolean, prompt: boolean): string[] {
  const asks = sheet.sections.flatMap((s) => s.facts.flatMap((x): Asked[] => (x.ask ? [{ key: `${s.id}.${x.key}`, ask: x.ask, ...(all ? { evidence: [x.evidence, x.rest ?? ""].filter(Boolean).join("; ") } : {}) }] : [])));
  if (!asks.length) return [];
  const open = asks.filter((x) => x.ask.recommended === undefined).length;
  const how = !open ? "approving takes the recommended answer" : open === asks.length ? `nothing is approved until you answer ${open === 1 ? "it" : "them"}` : "approving takes a recommended answer; the others need yours";
  return ["", bold(`${count(asks.length, "question")} first`) + dim(` (${how})`), ...askedLines(asks, width, prompt ? asks.length === 1 : null)];
}

function sectionLines(g: ReturnType<typeof groups>[number], sheet: ClientSheet, width: number, read: string, all: boolean): string[] {
  // A line with a question is at the top of the page already.
  const facts = g.facts.filter((x) => !x.ask);
  if (!facts.length) return [];
  // What a part calls a detail is counted and waits in --all. Never a gap, and never a rule: those are what a person must see.
  // Nor a guess: a yes covers every line, so nobody says yes to a guess they weren't shown (ORCHID-798).
  const behind = all ? [] : facts.filter((x) => x.detail && standing(x) === "known" && !x.full.startsWith("rules."));
  const order = { guess: 0, gap: 1, known: 2 } as const;
  const shown = facts.filter((x) => !behind.includes(x));
  if (!all) shown.sort((a, b) => order[standing(a)] - order[standing(b)]);
  return [
    "",
    bold(g.title),
    ...shown.flatMap((x) => factLines(x, width, read, all)),
    ...(behind.length ? [...wrap(`and ${count(behind.length, "more line")}, ${behind.length === 1 ? "known" : "all known"}, which approving covers too:`, width, "         "), `         gw client sheet ${sheet.client} --all`].map(dim) : []),
  ];
}

const ago = (ms: number): string => {
  const [n, one] = ms < 3_600_000 ? [ms / 60_000, "minute"] as const : ms < 86_400_000 ? [ms / 3_600_000, "hour"] as const : [ms / 86_400_000, "day"] as const;
  return count(Math.max(1, Math.floor(n)), one);
};
/** How old the reading under the page is, when it isn't the one just made. */
function ageLines(sheet: ClientSheet, width: number): string[] {
  const ages = Object.values(sheet.readAt).map((at) => Date.now() - Date.parse(at));
  const [newest, oldest] = [Math.min(...ages), Math.max(...ages)];
  if (!ages.length || oldest < 60_000) return [];
  const says = ago(newest) === ago(oldest) ? `${ago(oldest)} ago` : newest < 60_000 ? `just now, and in part ${ago(oldest)} ago` : `between ${ago(oldest)} and ${ago(newest)} ago`;
  return wrap(`Read from Clay ${says}. To read it again: gw client refresh ${sheet.client}`, width).map(dim);
}

/** The page without how to approve it: what every way of showing it shares. `all` leaves nothing out. `prompt`: it is read where an answer is typed. */
export function pageLines(sheet: ClientSheet, width = termWidth(), all = false, prompt = false): string[] {
  const facts = sheet.sections.flatMap((s) => s.facts);
  // A question is counted once, as what it is: the one thing here that waits for the person.
  const asked = facts.filter((x) => x.ask).length;
  const n = (is: ReturnType<typeof standing>) => facts.filter((x) => !x.ask && standing(x) === is).length;
  const missing = n("gap") + sheet.gaps.length;
  const { approved } = sheet;
  // One date for the page; a line says its own only when it differs.
  const days = facts.flatMap((x) => (x.asOf ? [day(x.asOf)] : []));
  const read = [...days].sort((a, b) => days.filter((d) => d === b).length - days.filter((d) => d === a).length || b.localeCompare(a))[0] ?? "";
  const more = facts.some((x) => !x.ask && standing(x) === "known" && !x.words) || facts.some((x) => x.rest || x.ask);
  return [
    bold(`${sheet.name}: ${asked ? `${count(asked, "question")} for you, ` : ""}${n("known")} known, ${count(n("guess"), "guess", "guesses")}, ${count(missing, "gap")}`) + (read ? dim(` (read ${read})`) : ""),
    ...ageLines(sheet, width),
    ...wrap(
      approved?.current
        ? `Approved by ${approved.by} on ${day(approved.at)}, and nothing changed since. Every play started after that uses it.`
        : approved
          ? `Approved by ${approved.by} on ${day(approved.at)}, and it reads differently now.`
          : "Not approved yet. Fix what is wrong and approve it once; every later play uses it.",
      width,
    ),
    ...(sheet.interrupted ? wrap(`! An approval by ${sheet.interrupted.by} was cut short on ${day(sheet.interrupted.at)}: some of its lines may be saved, and it isn't on record. This page is what holds now; approve it to put that right.`, width, "  ").map((l, i) => yellow(i ? l : l.trimStart())) : []),
    ...questionLines(sheet, width, all, prompt),
    ...(!approved?.current && (n("guess") || missing) ? ["", ...wrap(`${asked ? "Nothing below needs an answer" : "Nothing here needs an answer"} from you. Correct a guess if it is wrong. A gap is what gw couldn't find out, and it doesn't stop you from approving.`, width)] : []),
    ...groups(sheet).flatMap((g) => sectionLines(g, sheet, width, read, all)),
    ...(sheet.gaps.length ? ["", bold("Not known"), ...gapLines(sheet.gaps, width)] : []),
    ...(sheet.unread.length ? ["", bold("Couldn't be read this time"), ...gapLines(sheet.unread, width)] : []),
    ...([...sheet.gaps, ...sheet.unread].some((g) => g.why.includes("couldn't read")) ? ["", dim("To read it again:"), dim(`  gw client refresh ${sheet.client}`)] : []),
    ...(!all && more ? ["", dim("With every line's key, evidence and full list of values:"), dim(`  gw client sheet ${sheet.client} --all`)] : []),
  ];
}

const nothingKnown = (sheet: ClientSheet) => !sheet.sections.some((s) => s.facts.some((x) => x.state !== "gap"));

/** The page, ending with the command that approves it, whether or not somebody already has: correcting a line takes its code too. */
export function sheetLines(f: Factory, sheet: ClientSheet, width = termWidth(), all = false, parts?: readonly ClientPart[]): string[] {
  const facts = sheet.sections.flatMap((s) => s.facts.map((x) => ({ ...x, full: `${s.id}.${x.key}` })));
  const lines = [...pageLines(sheet, width, all), ""];
  const example = facts.find((x) => standing(x) === "guess") ?? facts[0];
  if (!example) return [...lines, nextCommand(`gw client research ${sheet.client}`)];
  const how = `add for each: --correct "${example.full}=<what is right>"`;
  if (!sheet.approved?.current && !nothingKnown(sheet)) return [...lines, ...yesLines(f, sheet, [], width, { parts }), ...wrap(`To fix lines while approving, ${how}`, width).map(dim), nextCommand(yesCommand(sheet))];
  return [
    ...lines,
    ...yesLines(f, sheet, [], width, { parts }),
    ...wrap(`To ${nothingKnown(sheet) ? "fill" : "correct"} lines, ${how}`, width).map(dim),
    dim(`  ${yesCommand(sheet)}`),
    nextCommand(nothingKnown(sheet) ? `gw client research ${sheet.client}` : `gw idea ${sheet.client} "<the ask, in the client's words>"`),
  ];
}

/**
 * What changed, with the command that approves it below: every changed line, how sure it is and why where nobody has
 * confirmed it, and the whole question where one is asked, so no yes covers a guess that read like a settled line.
 */
export function sinceLines(sheet: ClientSheet, changes: readonly SheetChange[], width = termWidth()): string[] {
  const facts = new Map<string, SheetFact>(sheet.sections.flatMap((s) => s.facts.map((x) => [`${s.id}.${x.key}`, x] as const)));
  const under = (text: string) => wrap(oneLine(text), width, "           ").map((l, i) => (i ? l : `    ${l.trimStart()}`));
  return changes.flatMap((c) => {
    const x = facts.get(c.key);
    if (!x || (x.state === "confirmed" && !x.ask)) return changeLines([c], width);
    // A question that repeats the evidence stands for both.
    const why = x.ask?.counted ? x.ask.question : x.evidence && x.evidence !== c.after ? x.evidence : "nobody has confirmed it";
    return [
      ...changeLines([c], width),
      ...under(`${x.ask ? "asked" : standing(x)}: ${why}`).map((l) => yellow(l)),
      ...(x.ask && !c.after?.startsWith(x.ask.question) ? [...(x.ask.counted ? [] : [x.ask.question]), ...x.ask.options.map((o, i) => `${i + 1}. ${o}${o === x.ask!.recommended ? " (recommended)" : ""}`)].flatMap((l) => wrap(oneLine(l), width, "       ").map((r, i) => (i ? r : `    ${r.trimStart()}`))) : []),
    ];
  });
}

export function changeLines(changes: readonly SheetChange[], width = termWidth()): string[] {
  const said = (label: string, text: string | null) => wrap(`${label} ${oneLine(text ?? "nothing")}`, width, "           ").map((l, i) => (i ? l : `    ${l.trimStart()}`));
  return changes.flatMap((c) => [`  ${c.key}`, ...said("was:", c.before).map(dim), ...said("now:", c.after)]);
}

/** What somebody's words would save, whole, before they are asked for the yes. */
function readLines(reads: readonly SheetRead[], width: number): string[] {
  return reads.flatMap((x) => ["", `  ${x.keys.join(", ")}`, ...x.lines.flatMap((l) => wrap(oneLine(l), width, "    "))]);
}

/** Show the page, reading first what nobody has read yet or what failed the last time. `again`: read everything. */
export async function showSheet(f: Factory, client: string, { parts, again = false }: { parts?: readonly ClientPart[]; again?: boolean } = {}): Promise<ClientSheet> {
  await showReading(`${client}'s Clay`, () => collectSheet(f, client, { parts, onlyMissing: !again }));
  const sheet = buildSheet(f, client, parts);
  recordShown(f, sheet);
  return sheet;
}

/** The plays a changed rule stops, each with the command that is right for where it stands. */
function asksAgainLines(f: Factory, plays: readonly string[], width: number): string[] {
  if (!plays.length) return [];
  const step = (play: string) => {
    const [client, id] = play.split("/") as [string, string];
    const state = loadPlay(f, { client, id });
    return state.stage === "gate_a" ? showFirst(nextStep(f, state)).command : (state.stage === "gate_b" && gateBStandardsProblem(f, state, state)?.command) || `gw reopen ${play} --gate A --comment "<what changed>"`;
  };
  return ["", ...wrap(`! A rule or a mapped field changed, so Gate A asks again for ${plays.join(", ")}. Other running plays go on as they were.`, width).map((l) => yellow(l)), ...plays.map((p) => `  ${step(p)}`)];
}

/** The plays a changed rep list means something for: what each does now, with the command that moves it on. */
function playsLines(plays: readonly AffectedPlay[], width: number): string[] {
  if (!plays.length) return [];
  return ["", "Plays that hand work to these reps:", ...plays.flatMap((p) => [...wrap(`- ${p.says}${p.command ? ":" : ""}`, width, "  ").map((l, i) => (i ? l : l.trimStart())), ...(p.command ? [`  ${p.command}`] : [])])];
}

/** Rules a play needs and nobody has given. Approving doesn't make them known, so the yes says so. */
function notSetLines(sheet: ClientSheet, width: number): string[] {
  const unset = sheet.sections.filter((s) => s.id === "rules").flatMap((s) => s.facts.filter((x) => x.state === "gap"));
  if (!unset.length) return [];
  const who = unset.some((x) => x.key.startsWith("reach."));
  return [
    "",
    ...unset.flatMap((x) => wrap(`! ${x.says}`, width, "  ").map((l, i) => yellow(i ? l : l.trimStart()))),
    ...wrap(`${who ? "Plays leave nobody out by a rule that isn't set. " : ""}To set one: gw client standard ${sheet.client} ${unset[0]!.key.startsWith("reach.") || !who ? unset[0]!.key : unset.find((x) => x.key.startsWith("reach."))!.key} --rule "<the rule>"`, width),
  ];
}

const factAt = (sheet: ClientSheet, line: string): SheetFact | undefined => sheet.sections.flatMap((s) => s.facts.filter((x) => `${s.id}.${x.key}` === line))[0];
/** Whether this page asks which of two sizes is right: an answer that leaves the line as it reads picked research's. */
const sizeAsked = (sheet: ClientSheet, line: string): boolean => isSizeQuestion(line, factAt(sheet, line)?.ask);

/** A correction that left its line as it was: what the line says, so words that settled nothing aren't taken as settled. */
function sameSays(sheet: ClientSheet, key: string, asked: ClientSheet): string {
  return `${sizeAsked(asked, key) ? `Research's size kept: ${key} says` : `No change: ${key} still says`}: ${factAt(sheet, key)?.says ?? "nothing"}`;
}

function approvedLines(f: Factory, o: Extract<SheetOutcome, { kind: "approved" }>, width: number, asked: ClientSheet): string[] {
  const { sheet } = o;
  if (o.already) return [...wrap(`${o.already.by} approved ${sheet.client}'s sheet on ${day(o.already.at)}, and nothing changed since: there was nothing to approve again.`, width), ...openLine(sheet, [], width)];
  const said = o.stillThere.length;
  const known = sheet.sections.flatMap((s) => s.facts).filter((x) => x.state !== "gap").length;
  return [
    `${green("✓")} Approved ${sheet.client}'s sheet: ${count(known, "fact")}. Every play started from now on uses it.`,
    ...(o.corrected.length ? ["", "Corrected:", ...changeLines(o.corrected, width)] : []),
    ...(o.moved.length ? ["", "Changed with it:", ...changeLines(o.moved, width)] : []),
    ...(o.confirmed.length ? ["", `Newly confirmed ${o.confirmed.length === 1 ? "rep" : "reps"}:`, ...o.confirmed.flatMap((x) => wrap(oneLine(x), width, "    ").map((l, i) => (i ? l : `  ${l.trimStart()}`)))] : []),
    ...(said ? wrap(oneLine(`This yes says ${said === 1 ? "this rep still works" : `these ${said} reps still work`} there: ${o.stillThere.join(", ")}. If one left: gw client reps ${sheet.client} --rep '<owner ID> = left, <who> takes over'`), width).map((l) => yellow(l)) : []),
    ...(o.same.length ? ["", ...o.same.flatMap((key) => wrap(sameSays(o.sheet, key, asked), width))] : []),
    ...(o.settled.length ? ["", ...o.settled.flatMap((x) => wrap(`${x}.`, width))] : []),
    ...playsLines(o.plays, width),
    ...(sheet.gaps.length ? ["", "Still not known:", ...gapLines(sheet.gaps, width)] : []),
    ...(openLine(sheet).length ? ["", ...openLine(sheet, [], width)] : []),
    ...notSetLines(sheet, width),
    ...asksAgainLines(f, o.asksAgain, width),
  ];
}

/** Whether a correction is for this line, under its whole name or its short one. */
const isLine = (words: string, line: string): boolean => [line, line.slice(line.indexOf(".") + 1)].includes(words.split(/[=:]/)[0]!.trim().toLowerCase());
/** Whether gw takes this correction as it stands, beside the `others`. Nothing is printed for a person to type that it wouldn't. */
function takes(f: Factory, sheet: ClientSheet, words: string, o: { parts?: readonly ClientPart[]; vouched?: Vouched; others?: readonly string[] }): boolean {
  try {
    return previewSheet(f, sheet.client, { expect: sheet.hash, corrections: [...(o.others ?? []), words], parts: o.parts, vouched: o.vouched }).kind !== "changed";
  } catch (e) {
    if (!(e instanceof FactoryError)) throw e;
    return false;
  }
}

/** A refused answer about the size in double quotes, where gw takes it like that: the person's way to insist on their exact words. */
function insisted(f: Factory, sheet: ClientSheet, words: string, o: Parameters<typeof takes>[3]): string | null {
  if (!sizeAsked(sheet, SIZE_LINE) || !isLine(words, SIZE_LINE) || takes(f, sheet, words, o)) return null;
  const from = words.search(/[=:]/) + 1;
  const line = `${words.slice(0, from)}"${words.slice(from).trim()}"`;
  return takes(f, sheet, line, o) ? line : null;
}

export interface Approval {
  /** `kept`: the corrections that go on, in full words. `dropped`: answers to a question that reads differently now, or no longer has them. */
  outcome: Exclude<SheetOutcome, { kind: "reread" | "changed" }> | (Extract<SheetOutcome, { kind: "changed" }> & { kept: string[]; dropped: string[] }) | { kind: "reread"; sheet: ClientSheet; saved: string[]; changed: SheetChange[]; kept: string[]; dropped: string[]; asksAgain: string[] };
  lines: string[];
  next: string;
}

/**
 * Approve the page with the corrections a person typed. When it can't be taken, the message ends with the command that
 * sends the same words again, so nothing typed is lost. A number is read on the page it was typed for (`page`, else the
 * one its code was given with) before anything else, so no command and no later page ever has it as a number.
 */
export async function approve(f: Factory, client: string, a: { expect: string; corrections: readonly string[]; vouched?: Vouched; parts?: readonly ClientPart[]; width?: number; branch?: boolean; page?: AskedPage; /** The answer is typed at setup's prompt. */ prompt?: true }): Promise<Approval> {
  const width = a.width ?? termWidth();
  const before = buildSheet(f, client, a.parts);
  const page = a.page ?? (before.hash === a.expect ? before.sections : pageShown(f, client, a.expect));
  a = { ...a, corrections: page ? inWords(page, a.corrections) : a.corrections };
  const again = (sheet: ClientSheet, words: readonly string[], hash = sheet.hash) => yesCommand(sheet, words, a.vouched?.notASecret && words.length > 0, a.branch, hash);
  const notKept = (dropped: readonly string[]) => (dropped.length ? wrap(`Not kept: ${dropped.map((x) => oneLine(x)).join("; ")}. ${page ? "The page doesn't ask that any more, or no longer has that answer" : "A number says something only on the page it was read on, and that one isn't known here"}. Answer it again on the page as it is now.`, width).map((l) => yellow(l)) : []);
  /** Words that were refused, to fix: a number that is no answer of its question is a blank again. */
  const toFix = () => a.corrections.filter((x) => !sizeAsked(before, SIZE_LINE) || !isLine(x, SIZE_LINE) || takes(f, before, x, a)).map((x) => { const { dropped } = stillAnswers(before.sections, before, [x]); return dropped.length ? withoutNumbers([x])[0]! : x; });
  try {
    refuseLineAddresses(f, client, a.corrections, a.parts);
  } catch (e) {
    if (e instanceof AddressLineError) throw new FactoryError(`Nothing was saved: ${e.message.replace(/\.?$/, ".")}\nYour words, to fix and send again:\nnext: ${hiderOf(new Set(e.addresses))(again(before, toFix(), a.expect))}`);
    throw e;
  }
  if (readAgainFirst(f, client, a)) {
    const sheet = await showSheet(f, client, { parts: a.parts });
    const { kept, dropped } = stillAnswers(page, sheet, a.corrections);
    const failed = notReadWhole(f, client, a.parts);
    const why = `Nothing was approved yet: what gw had read of ${client} came from another Clay workspace, or from before gw noted which one. ${failed.length ? `It tried to read ${client} again, and couldn't read all of it (${failed.map((x) => `"${x}"`).join(", ")}): the page says what is missing. To try once more: gw client sheet ${client}. Or approve this page as it is:` : `It has read ${client} again. Approve this page instead:`}`;
    return { outcome: { kind: "changed", sheet, changes: null, kept, dropped }, lines: [...wrap(why, width).map((l) => yellow(l)), "", ...pageLines(sheet, width, false, !!a.prompt), "", ...notKept(dropped), ...yesLines(f, sheet, kept, width, a)], next: again(sheet, kept) };
  }
  const beside = () => { const lines = stillThereLines(saidStillThere(f, before, a.corrections, a), width); return lines.length ? `${lines.join("\n")}\n` : ""; };
  let outcome: SheetOutcome;
  try {
    outcome = approveSheet(f, client, a);
  } catch (e) {
    if (e instanceof UnansweredError) throw new UnansweredError(`Nothing was approved: ${e.message}\n${beside()}Put your answer in the command:\nnext: ${again(before, toFix(), a.expect)}`);
    if (!(e instanceof FactoryError) || e instanceof SecretError || !a.corrections.length) throw e;
    const hide = e instanceof AddressLineError ? hiderOf(new Set(e.addresses)) : (x: string) => x;
    const exact = a.corrections.map((x) => insisted(f, before, x, a) ?? x);
    const insist = exact.some((x, i) => x !== a.corrections[i]) && takes(f, before, exact.at(-1)!, { ...a, others: exact.slice(0, -1) }) ? `With your exact words as the rule:\n  ${again(before, exact, a.expect)}\n` : "";
    throw new FactoryError(`Nothing was saved: ${e.message.replace(/\.?$/, ".")}\n${beside()}${hide(insist)}Your words, to fix and send again:\nnext: ${hide(again(before, toFix(), a.expect))}`);
  }
  if (outcome.kind === "approved") return { outcome, lines: approvedLines(f, outcome, width, before), next: `gw idea ${client} "<the ask, in the client's words>"` };
  if (outcome.kind === "reread") {
    await showReading(`${client}'s Clay`, () => collectSheet(f, client, { parts: outcome.parts }));
    const sheet = buildSheet(f, client, a.parts);
    recordShown(f, sheet);
    const { kept, dropped } = stillAnswers(before.sections, sheet, outcome.kept);
    return {
      outcome: { kind: "reread", sheet, saved: outcome.saved, changed: outcome.changed, kept, dropped, asksAgain: outcome.asksAgain },
      lines: [
        ...wrap(`Saved ${outcome.saved.join(", ")}, and read ${client} again with it. The counts below are new, so nothing is approved yet. New plays already use ${outcome.saved.length === 1 ? "this correction" : "these corrections"}.`, width).map((l) => yellow(l)),
        ...changeLines(outcome.changed, width),
        ...(dropped.length ? wrap(`Not kept: ${dropped.map((x) => oneLine(x)).join(", ")}. It answered a question about the old counts.`, width).map((l) => yellow(l)) : []),
        ...asksAgainLines(f, outcome.asksAgain, width),
        "",
        ...pageLines(sheet, width, false, !!a.prompt),
        "",
        ...yesLines(f, sheet, kept, width, a),
      ],
      next: again(sheet, kept),
    };
  }
  if (outcome.kind === "read") {
    if (outcome.hash !== outcome.sheet.hash) recordShown(f, outcome.sheet, outcome.hash);
    return {
      outcome,
      lines: [
        ...wrap(outcome.again ? "Nothing is saved: this isn't what you read. Your words would save this:" : "Nothing is saved yet. Your words would save this:", width).map((l) => yellow(l)),
        ...readLines(outcome.reads, width),
        "",
        ...yesLines(f, outcome.sheet, outcome.corrections, width, a),
        ...wrap("If that is right, this approves the whole sheet with it:", width),
      ],
      next: again(outcome.sheet, outcome.corrections, outcome.hash),
    };
  }
  recordShown(f, outcome.sheet);
  const { sheet, changes } = outcome;
  const { kept, dropped } = stillAnswers(page, sheet, a.corrections);
  const by = sheet.approved?.current ? `Nothing was approved again: ${sheet.approved.by} approved ${client}'s sheet on ${day(sheet.approved.at)}.` : null;
  const [why, shown] = changes?.length
    ? [by ?? `Nothing was approved: ${client}'s sheet changed since you read it.`, sinceLines(sheet, changes, width)]
    : [changes ? `Nothing was approved: part of ${client}'s sheet can or can't be read since you saw it.` : `Nothing was approved: ${a.expect} isn't the code of ${client}'s sheet as it stands.`, pageLines(sheet, width, false, !!a.prompt)];
  return { outcome: { ...outcome, kept, dropped }, lines: [yellow(why), "", ...shown, "", ...notKept(dropped), ...yesLines(f, sheet, kept, width, a)], next: again(sheet, kept) };
}

/** What setup says when it goes on without showing the page: that nobody approved it, or null when there is nothing to say. */
export function unapprovedLine(f: Factory, client: string): string | null {
  const sheet = buildSheet(f, client);
  return sheet.approved?.current || nothingKnown(sheet) ? null : `${client}'s sheet ${sheet.approved ? "reads differently since it was approved" : "isn't approved yet"}: gw client sheet ${client}`;
}

/**
 * Show lines whose yes comes after them, a screenful at a time (read-to-end.ts). `correct` takes a correction the person
 * types instead of reading on, and says no to words that are none. Null when all of it was shown, else why it wasn't.
 */
export async function readThrough(lines: readonly string[], o: { ask: (q: string) => Promise<string | null>; print: (row: string) => void; size: Screen["size"]; correct?: (words: string) => boolean }): Promise<"stopped" | "small" | null> {
  let stopped = false;
  const all = await showToEnd(lines.map((text) => ({ text, indent: 2 })), {
    size: o.size,
    print: o.print,
    more: async (where) => {
      for (;;) {
        const typed = (await o.ask(`${where} · Enter for more, n to stop${o.correct ? ", or fix a line" : ""} › `))?.trim();
        if (typed === "") return true;
        if (typed === undefined || /^(?:n|no|stop|q|quit)$/i.test(typed)) return !(stopped = true);
        if (o.correct?.(typed)) return true;
        o.print(`Read it to the end first: a yes covers all of it. Nothing is approved yet.${o.correct ? " To fix a line here, start with its name: <line>=<what is right>" : ""}`);
      }
    },
  });
  return all ? null : stopped ? "stopped" : "small";
}
/** What a person who didn't see the end is told: `send` is the command for what they typed, with a blank for the code they get there. */
export const unreadLines = (end: "stopped" | "small", send: string | null, width = termWidth()): string[] => [
  ...wrap(end === "stopped" ? "You stopped before the end of the page, and its code comes after it: nothing was approved." : "This window is too small to show what a yes covers, so nothing was approved. Make it larger and open the page again.", width).map((l) => yellow(l)),
  ...(send ? ["Your words, to send with that code:", `  ${send}`] : []),
];

/**
 * Setup's one step for the sheet (`gw start`, the Herdr form): show the page, take corrections as they are typed, and
 * approve on Enter. `size`: the terminal it is read in, so that nothing a yes covers scrolls away. False when the person stops; their corrections are then in the command it logs, on Ctrl-C too.
 */
export async function reviewSheet(f: Factory, client: string, ask: (q: string) => Promise<string | null>, log: (line: string) => void, parts?: readonly ClientPart[], size: Screen["size"] = () => ({ columns: termWidth(), rows: null })): Promise<boolean> {
  let sheet = await showSheet(f, client, { parts });
  const width = Math.min(80, termWidth()) - 2; // indented by two under setup's own steps
  const say = (lines: string[]) => { for (const l of lines) log(l ? `  ${l}` : ""); };
  let corrections: string[] = [];
  /** Typed, and gw can't show yet what they would save. Nothing is approved while there is one. */
  let waiting: string[] = [];
  /** The last thing typed was refused, so an Enter now may be meant for a page that has it. */
  let refused = false;
  /** The lines whose answer was dropped since the last Enter: one that has none again holds the next Enter back. */
  let lost: string[] = [];
  const lineOf = (words: string) => words.split(/[=:]/)[0]!.trim().toLowerCase().replace(/^(?:icp|audiences|reps|fields|rules)\./, "");
  /** Whom an Enter now says still works there. */
  let staying: string[] = [];
  /** Typed while reading on, and not looked at yet. */
  let early: string[] = [];
  /** Something a yes covers hasn't been shown to its end, so no code goes with what was typed. */
  let unread: "stopped" | "small" | null = null;
  const show = async (lines: string[]): Promise<void> => {
    unread = "stopped";
    unread = await readThrough(lines.map((l) => (l ? `  ${l}` : "")), { ask, print: log, size, correct: (words) => {
      const line = asLine(words);
      if (line) early.push(...inWords(sheet.sections, [line]));
      return !!line;
    } });
  };
  const left = () => questionsLeft(sheet, [...corrections, ...waiting, ...early]);
  /** The questions on the page with an answer of this number, answered already or not. */
  const numbered = (n: string) => questionsLeft(sheet).filter((x) => x.ask.options[Number(n) - 1] !== undefined);
  /** What was typed as a correction: a line's name with what is right, or the answer alone where it can be for one question only. Null when it is neither. */
  const asLine = (words: string): string | null => {
    if (/^[^\s=:]+\s*[=:]/.test(words)) return words;
    const n = numberIn(words);
    const open = n ? numbered(n) : left();
    if (open.length !== 1 || /=/.test(words) || /^(?:y|yes|ok|drop)$/i.test(words)) return null;
    const [{ key, ask }] = open as [(typeof open)[number]];
    const said = n ?? plainAnswer(key, ask, words);
    return said === null ? null : `${key}=${said}`;
  };
  /** Why words without a line's name weren't taken: the lines that would take these very words, or else the questions again. */
  const notTaken = (words: string): string[] => {
    const n = numberIn(words);
    const open = left();
    const warn = (text: string) => wrap(`Not taken: ${text}`, width).map((l) => yellow(l));
    const lines: string[] = [];
    let exact: string | null = null;
    for (const { key, ask } of n ? numbered(n) : open) {
      const said = n ?? (!words.includes("=") && shownBack(words, 200) === words ? plainAnswer(key, ask, words) : null);
      const line = `${key}=${said}`;
      const beside = { parts, others: corrections.filter((c) => lineOf(c) !== lineOf(line)) };
      if (said === null) continue;
      if (takes(f, sheet, line, beside)) lines.push(line);
      else exact ??= insisted(f, sheet, line, beside);
    }
    const insist = exact ? [...wrap("If your words are the rule, type them in double quotes:", width), `  ${exact}`] : [];
    // Every line that takes the words is named: the one they are for may be the fourth.
    const more = lines.slice(3).map((l) => l.slice(0, l.indexOf("=")));
    if (lines.length) return [...warn(`gw can't tell which line that is for. Type it with the line's name${lines.length > 1 ? ", one of these" : ""}:`), ...lines.slice(0, 3).map((l) => `  ${l}`), ...(more.length ? wrap(`${count(more.length, "more line")} ${more.length === 1 ? "takes" : "take"} it too: ${more.join(", ")}. If it is for ${more.length === 1 ? "that one" : "one of those"}, type it the same way: ${more[0]}=<your answer>`, width) : []), ...insist];
    if (!open.length) return warn("no question is open. To fix a line, start with its name: <line>=<what is right>");
    return [...warn(`that answers no open question. ${open.length === 1 ? "It asks" : "They ask"}:`), ...askedLines(open.slice(0, 3), width, open.length === 1), ...(open.length > 3 ? wrap(`and ${open.length - 3} more, on the page above: ${open.slice(3).map((x) => x.key).join(", ")}. To answer one, start with its name: ${open[3]!.key}=<your answer>`, width) : []), ...insist];
  };
  /** What was typed makes gw read the client again, so a question on this page needn't be answered first. */
  let rereads = false;
  const key = (words: string) => [...parseCorrections(sheet, [words]).keys()][0]!;
  /** The corrections gw takes, one at a time: a refused one is named and dropped, one it can't work out yet waits, and the rest stay. */
  const keepGood = (words: readonly string[]) => {
    corrections = [];
    waiting = [];
    refused = false;
    rereads = false;
    let why = "";
    for (const one of words) {
      try {
        const same = key(one);
        waiting = waiting.filter((c) => key(c) !== same);
        const others = corrections.filter((c) => key(c) !== same);
        rereads = previewSheet(f, client, { expect: sheet.hash, corrections: [...others, one], parts }).kind === "reread";
        corrections = [...others, one];
      } catch (e) {
        if (!(e instanceof FactoryError)) throw e;
        if (e instanceof CopyError) {
          waiting.push(one);
          why = e.message;
          continue;
        }
        refused = true;
        say(wrap(`Not taken: ${e.message}`, width).map((l) => yellow(l)));
      }
    }
    if (waiting.length) say([...wrap(`Kept, but nothing can be approved yet: gw can't show what ${count(waiting.length, "correction")} would save. ${why}`, width).map((l) => yellow(l)), ...waiting.map((x) => `  ${oneLine(x)}`)]);
  };
  /** Everything the corrections would change, as it will read: shown before the yes, which is then a yes to exactly that. */
  let code = sheet.hash;
  const showSaved = async (): Promise<void> => {
    if (unread) return;
    if (early.length) keepGood([...corrections, ...waiting, ...early.splice(0)]);
    code = sheet.hash;
    if (!corrections.length) return void (staying = saidStillThere(f, sheet, [], { parts }));
    const read = readCorrections(f, client, corrections, parts);
    [corrections, code] = [read.corrections, read.hash];
    if (code !== sheet.hash) recordShown(f, sheet, code);
    const lines: string[] = [];
    if (read.reads.length) lines.push("Your words would save this:", ...readLines(read.reads, width), "");
    const o = previewSheet(f, client, { expect: sheet.hash, corrections, parts });
    const same = o.kind === "approved" ? o.same.filter((key) => !sizeAsked(sheet, key)) : [];
    if (o.kind === "approved") lines.push(`On Enter this will be saved${same.length ? ` (no change to ${same.join(", ")})` : ""}:`, ...changeLines([...o.corrected, ...o.moved], width), ...o.same.flatMap((key) => wrap(sameSays(o.sheet, key, sheet), width)));
    staying = o.kind === "approved" ? o.stillThere : [];
    if (o.kind === "reread") lines.push(...wrap(`On Enter ${o.saved.join(", ")} will be saved and ${client} read again with it, before anything else is approved.${o.changed.length ? " It then says:" : ""}`, width), ...changeLines(o.changed, width), ...(o.kept.length ? wrap(`Waiting for that: ${o.kept.join(", ")}`, width) : []));
    else if (staying.length) lines.push("", ...stillThereLines(staying, width));
    await show(lines);
    if (early.length) await showSaved();
  };
  // Ctrl-C ends gw (tty.ts) without coming back here. Where nobody else listens for it, it wouldn't get as far as `exit`.
  const again = () => {
    const words = [...corrections, ...waiting, ...early];
    if (unread) say(unreadLines(unread, words.length ? approveCommand(client, "<code>", words) : null, width));
    else if (words.length) log(nextCommand(yesCommand(sheet, words, false, false, waiting.length + early.length ? sheet.hash : code)));
  };
  const stopped = () => process.exit(130);
  const listens = process.listenerCount("SIGINT") === 0;
  process.on("exit", again);
  if (listens) process.on("SIGINT", stopped);
  try {
    const who = stillThereLines(saidStillThere(f, sheet, [], { parts }), width);
    await show([...pageLines(sheet, width, false, true), ...(who.length ? ["", ...who] : [])]);
    await showSaved();
    for (;;) {
      if (unread) {
        again();
        return false;
      }
      const [open] = waiting.length || rereads ? [] : openQuestions(sheet, corrections);
      if (!rereads) say(openLine(sheet, [...corrections, ...waiting], width));
      const answers = left();
      const line = "fix a line (<line>=<what is right>)";
      const answer = !answers.length ? "" : answers.length === 1 ? "type your answer, " : `answer a question (${answers[0]!.key}=<your answer>), `;
      const words = (await ask(open ? `${open.key}: answer ${open.numbers}, or ${line} › ` : waiting.length ? `Press Enter to try ${waiting.length === 1 ? "it" : "them"} again, type drop to leave ${waiting.length === 1 ? "it" : "them"} out, or fix a line › ` : `Press Enter to approve${corrections.length ? ` with ${count(corrections.length, "correction")}` : ""}${staying.length ? `, saying ${count(staying.length, "rep")} still work${staying.length === 1 ? "s" : ""} there` : ""}, ${answer}or ${line} › `))?.trim();
      const typed = words === undefined ? undefined : numberIn(words) ?? words;
      // "Does yes or no mean …?": those two words don't say which of the options, nor that the person is done.
      if (open && typed !== undefined && (/^(?:y|yes|ok|no)?$/i.test(typed) || (/^\d+$/.test(typed) && !open.ask.options[Number(typed) - 1]))) {
        say([...wrap(`Nothing is approved yet. Answer ${open.numbers} (n stops): ${open.ask.question}`, width).map((l) => yellow(l)), ...open.ask.options.map((o, i) => `  ${i + 1}. ${oneLine(o)}`)]);
        continue;
      }
      if (open && typed && /^\d+$/.test(typed)) {
        keepGood([...corrections, ...inWords(sheet.sections, [`${open.key}=${typed}`])]);
        await showSaved();
        continue;
      }
      const only = open || !typed ? null : soleQuestion(sheet, typed);
      if (only) {
        keepGood([...corrections, ...waiting, ...inWords(sheet.sections, [`${only}=${typed}`])]);
        await showSaved();
        continue;
      }
      if (typed === undefined || /^(?:n|no|stop|q|quit)$/i.test(typed)) {
        again();
        return false;
      }
      if (waiting.length && /^drop$/i.test(typed)) {
        say(wrap(`Left out: ${waiting.map((x) => oneLine(x)).join(", ")}`, width));
        waiting = [];
        await showSaved();
        continue;
      }
      if (typed && !/^(?:y|yes|ok)$/i.test(typed)) {
        const said = asLine(typed);
        if (!said) {
          refused = true;
          say(notTaken(typed));
          continue;
        }
        keepGood([...corrections, ...waiting, ...inWords(sheet.sections, [said])]);
        // Refused for the address in it, before the question had its say: a rep's answer where only another question is open.
        if (refused && said !== typed && emailsIn(typed).length) say(askedLines(left(), width, true));
        await showSaved();
        continue;
      }
      if (waiting.length) {
        keepGood([...corrections, ...waiting]);
        await showSaved();
        continue;
      }
      const unanswered = lost.filter((x) => !corrections.some((c) => lineOf(c) === x));
      lost = [];
      if (unanswered.length) {
        say(wrap("One of your answers wasn't kept, because the page changed. Press Enter again to approve without it, or answer again.", width).map((l) => yellow(l)));
        continue;
      }
      if (refused) {
        refused = false;
        say(wrap("What you typed last wasn't taken, so the page has nothing of it. Press Enter again to approve it as it is, or type the line again.", width).map((l) => yellow(l)));
        continue;
      }
      try {
        const { outcome, lines } = await approve(f, client, { expect: code, corrections, parts, width, page: sheet.sections, prompt: true });
        if (outcome.kind === "approved") {
          say(lines);
          return true;
        }
        sheet = outcome.sheet;
        corrections = [...(outcome.kind === "read" ? outcome.corrections : outcome.kept)];
        await show(lines);
        if (!unread) keepGood(corrections);
        // An answer that fell away was meant for a yes, so one Enter isn't enough to approve without it.
        if (outcome.kind !== "read" && outcome.dropped.length) lost = outcome.dropped.map(lineOf);
      } catch (e) {
        // Taken a moment ago and refused now: keep what still can be, and show it before asking for the yes again.
        log(yellow(`  ${(e as Error).message}`));
        if (!corrections.length) return false;
        keepGood(corrections);
      }
      await showSaved();
    }
  } finally {
    process.off("exit", again);
    if (listens) process.off("SIGINT", stopped);
  }
}
