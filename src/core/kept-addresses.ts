/**
 * Email addresses in what a person types for a play that hands work to the client's reps (ORCHID-793). A reason, an
 * answer or a correction is written to the play's history, which goes to git; who a rep is belongs on the client's
 * private list. gw doesn't guess which address is whose. While the plan's question about the reps is open, a text with
 * an address is saved only when a person says that the address belongs in it, or when the address already stands in the
 * plan or the client's settings. Without an open question the same holds for one on the same line as an owner ID, and the
 * address of somebody on the list always needs the yes. A text without an address is never touched.
 *
 * The yes is the person's, to the lines they were shown: at their own terminal, in the popup or on the board. No flag gives
 * it, and it says nothing of the gate. A reason they typed for an approval is shown back whole anyway (own-reason.ts), so
 * there the address is named in what that one yes is about.
 *
 * A client's decisions and standards go to git too, and every stage reads them, so the same holds for what is typed there.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir, type Factory, FactoryError } from "./factory.ts";
import { listPlays, loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { askedAbout, listedReps, routesToReps } from "./play-reps.ts";
import { inStage } from "./questions.ts";
import { oneLine, quoteArg, WordsError } from "./reasons.ts";
import { ownerKey } from "./reps.ts";
import { type PlayState, STAGES } from "./schemas.ts";
import { refuseSecrets, type Vouched } from "./secrets.ts";
import { typedWords } from "./typed-flags.ts";

const AT = "[@＠﹫]";
/** What ends an address on either side, in a sentence or a command. */
const STOP = "\\s\"'`<>()\\[\\]{}|=;,:";
const ONE = new RegExp(`[^${STOP}@＠﹫]+${AT}[^${STOP}@＠﹫]+`, "gu");
/** With spaces around the sign: "riley @ acme.example". A time or a handle ("lunch @ noon") has no dotted end. */
const SPACED = new RegExp(`[^${STOP}@＠﹫]+\\s*${AT}\\s*[\\p{L}\\p{N}-]+(?:\\s?[.．。]\\s?[\\p{L}\\p{N}-]{2,})+`, "gu");
/** Broken right after the sign, by a line's end or a semicolon: "riley@;acme.example". */
const BROKEN = new RegExp(`[^${STOP}@＠﹫]+${AT}[\\s;,]+[\\p{L}\\p{N}-]+(?:[.．。][\\p{L}\\p{N}-]{2,})+`, "gu");
/** Anything else with the sign inside a word: gw can't tell what it is, so it counts as an address. */
const LOOSE = new RegExp(`\\S+${AT}\\S+`, "gu");
const PLAIN = /[a-z0-9._%+'-]+@(?:[a-z0-9-]+\.)+[a-z0-9-]{2,}/;
/** Scripts written without spaces, so a word may stand right beside the address. */
const NO_SPACES = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}ー]*$/u;

const plainly = (typed: string): string => {
  const text = typed.normalize("NFKC").toLowerCase().replace(/[\s\p{Cf}]/gu, "").replace(/@[;,]+/g, "@").replace(/^\p{P}+|\p{P}+$/gu, "");
  const inside = PLAIN.exec(text);
  return inside && NO_SPACES.test(text.replace(inside[0], "")) ? inside[0] : text;
};

/** Each address in the text, where it stands and as it compares with another. */
function addressesAt(text: string): { start: number; end: number; address: string }[] {
  const found: { start: number; end: number; address: string }[] = [];
  if (!/[@＠﹫]/.test(text)) return found;
  for (const rule of [ONE, SPACED, BROKEN, LOOSE]) {
    for (const m of text.matchAll(rule)) {
      const start = m.index;
      const end = start + m[0].length;
      if (!found.some((x) => x.start < end && start < x.end)) found.push({ start, end, address: plainly(m[0]) });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

export const addressesIn = (text: string): string[] => addressesAt(text).map((x) => x.address);

/** The line or answer an address stands in; both lines, where it is broken over two. */
function lineAround(text: string, start: number, end: number): string {
  const from = Math.max(text.lastIndexOf("\n", start - 1), text.lastIndexOf(";", start - 1)) + 1;
  const to = text.slice(end).search(/[\n;]/);
  return text.slice(from, to < 0 ? text.length : end + to).trim();
}

/** What stands for an address in a command gw prints: nothing with it left in is saved. */
const BLANK = "<the same address>";
const LEFT_BLANK = /<\s*the same address\s*>/i;

/** The plan as the gate shows it, and what the client's settings hold: an address in one of these is on record already. */
const PLAN = ["spec.md", "contract.json", "plan.md", "workflow.mmd", "prereqs.json", "golive.md", "requirements.json"];
const SETTINGS = ["client.yaml", "CLAUDE.md", "fields.yaml", "functions.json", "standards.json"];

export interface AddressRule {
  /** The question about the client's reps while it is open: its number at the gate and the owners it asks about. */
  asked: { name: string; owners: string[] } | null;
  /** The addresses in a text that need a person's word before they are kept. */
  needs: (text: string) => string[];
  /** The same, each with the line it stands in. */
  found: (text: string) => { address: string; line: string }[];
}

/** What holds for this play now, or null when it hands nothing to a rep. `reopens`: the words send it back to Gate A, where the question is asked again. */
export function addressRule(f: Factory, play: PlayState, reopens = false): AddressRule | null {
  const dir = playDir(f, play);
  if (play.deliverable !== "workflow" || !routesToReps(dir)) return null;
  const question = questionIn(dir);
  const past = !reopens && STAGES.indexOf(play.stage) > STAGES.indexOf("gate_a");
  return ruleOf(f, play.client, past ? null : question, question?.owners ?? [], PLAN.map((x) => join(dir, x)));
}

/** The same for what is typed into the client's own settings. The question is open while any of its plays waits at Gate A with it. */
export function clientAddressRule(f: Factory, clientId: string): AddressRule {
  const open = listPlays(f, clientId).flatMap((play) => {
    const dir = playDir(f, play);
    const asked = play.deliverable === "workflow" && play.stage === "gate_a" && play.status === "gate" && routesToReps(dir) ? questionIn(dir) : null;
    return asked ? [{ ...asked, name: [refString(play), asked.name].filter(Boolean).join(", question ") }] : [];
  });
  if (!open.length) return ruleOf(f, clientId, null, [], []);
  // Every play that waits with it, and every owner one of them asks about.
  const name = `${open.slice(0, 3).map((x) => x.name).join("; ")}${open.length > 3 ? `; and ${open.length - 3} more` : ""}`;
  const owners = [...new Map(open.flatMap((x) => x.owners).map((x) => [ownerKey(x), x])).values()];
  return ruleOf(f, clientId, { name, owners }, owners, []);
}

function questionIn(dir: string): AddressRule["asked"] {
  try {
    const asked = askedAbout(dir);
    // A plan nobody can read asks what nobody can tell.
    if (!asked && existsSync(join(dir, "prereqs.json"))) JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8"));
    return asked;
  } catch {
    return { name: "", owners: [] };
  }
}

/** `more`: owners a plan asked about, who may not be on the list. `plan`: the plan's files, where an address is on record already. */
function ruleOf(f: Factory, clientId: string, asked: AddressRule["asked"], more: readonly string[], plan: readonly string[]): AddressRule {
  const list = listedReps(f, clientId);
  const owners = new Set([...more, ...list.owners].map(ownerKey));
  const emails = new Set(list.emails.map(plainly));
  let known: Set<string> | null = null;
  const onRecord = (address: string): boolean => (known ??= new Set([...plan, ...SETTINGS.map((x) => join(clientDir(f, clientId), x))].flatMap((path) => (existsSync(path) ? addressesIn(readFileSync(path, "utf8")) : [])))).has(address);
  // The whole text first: cut into lines, an address broken over two is none.
  const found: AddressRule["found"] = (text) =>
    addressesAt(text).flatMap(({ start, end, address }) => {
      const line = lineAround(text, start, end);
      const beside = asked !== null || (line.normalize("NFKC").match(/[A-Za-z0-9_-]+/g) ?? []).some((x) => owners.has(ownerKey(x)));
      // Whose address it is, only the client's own list says: one of theirs that stands anywhere else is still theirs.
      return emails.has(address) || (beside && !onRecord(address)) ? [{ address, line }] : [];
    });
  return { asked, found, needs: (text) => found(text).map((x) => x.address) };
}

const keepIn = (what: string) => `Does the address belong there, and in git with ${what}? [y/N] › `;
/** What a person is asked of words that are kept with a play. */
export const KEEP_ADDRESS = keepIn("the play");

/** Refused because it holds an address gw doesn't save on its own judgment. The yes is a person's: at their own terminal, in the popup or on the board. */
export class AddressError extends FactoryError {
  constructor(
    /** The lines as typed, for the person's screen alone. */
    readonly lines: string[],
    readonly why: string,
    /** Where a rep's details go instead. */
    readonly onList: string,
    again: string,
    /** What they are asked, once, wherever they can answer. */
    readonly question: string = KEEP_ADDRESS,
  ) {
    super(`${why} ${onList} If the address belongs in what you wrote, only you can say so: run this in your own terminal, and answer its question: ${again}`);
  }
}


/** Refuses the blank a printed command has for an address, left as it was. */
export function refuseBlanks(texts: readonly (string | null | undefined)[], nothing: string): void {
  if (texts.some((x) => x && LEFT_BLANK.test(x))) throw new WordsError(`${nothing}: ${BLANK} is a blank to fill in. Type the address there, or leave it out.`);
}

/** The addresses in these reasons that a person has to say yes to, and what they are told of them where the reasons are shown back. */
export function addressesNamed(f: Factory, ref: PlayRef, reasons: readonly string[]): { addresses: string[]; says: string } {
  const rule = reasons.some((x) => addressesIn(x).length) ? addressRule(f, loadPlay(f, ref)) : null;
  const addresses = rule ? [...new Set(reasons.flatMap(rule.needs))] : [];
  return { addresses, says: addresses.length ? `It holds an email address, which is saved with it in the play's history, and that goes to git. A rep's details belong on the client's own rep list instead: gw client reps ${ref.client}.` : "" };
}

/** The texts without a line that has an address nobody has said belongs there. `nothing`: "Nothing was rejected". `again`: the same command, with blanks for the words. */
export function refuseAddresses(f: Factory, play: PlayState, rule: AddressRule | null, texts: readonly (string | null | undefined)[], o: Refusal): void {
  refuse(play.client, rule, texts, o, "in the play's history, which goes to git", KEEP_ADDRESS);
}

/** The same for what is typed into the client's own settings: a decision, or a standard's rule. */
export function refuseClientAddresses(f: Factory, clientId: string, texts: readonly (string | null | undefined)[], o: Refusal): void {
  const held = [...texts, ...typedWords(o.vouched?.typed)].filter((x) => x && addressesIn(x).length);
  // What holds a password is refused for that, before any of it is shown again.
  for (const x of held) refuseSecrets(x ?? undefined, "What you typed", o.vouched);
  refuse(clientId, held.length ? clientAddressRule(f, clientId) : null, texts, o, `in ${clientId}'s settings, which every stage reads and which go to git`, keepIn(`${clientId}'s settings`));
}

interface Refusal { nothing: string; again: string; vouched?: Vouched }

/** `words` are what the caller keeps. Every flag the person typed is read beside them, so no command has to name its flags here (typed-flags.ts). */
function refuse(client: string, rule: AddressRule | null, words: readonly (string | null | undefined)[], o: Refusal, kept: string, question: string): void {
  const texts = [...words, ...typedWords(o.vouched?.typed)];
  refuseBlanks(texts, o.nothing);
  if (!rule) return;
  // Inside a stage nobody is there to have said it.
  const said = new Set(inStage() ? [] : (o.vouched?.address ?? []).flatMap(addressesIn));
  const lines = [...new Set(texts.flatMap((x) => (x ? rule.found(x) : [])).filter((x) => !said.has(x.address)).map((x) => x.line))];
  if (!lines.length) return;
  const { asked } = rule;
  const owners = asked?.owners.length ? asked.owners : ["<owner ID>"];
  const command = `gw client reps ${client}${owners.slice(0, 5).map((x) => ` --rep ${quoteArg(`${x} = <name>, <work email>, active`)}`).join("")}`;
  const one = lines.length === 1;
  throw new AddressError(
    lines,
    `${o.nothing}, and nothing was saved: ${lines.map((x) => `"${oneLine(x)}"`).join(", ")} ${one ? "has" : "have"} an email address, ${asked ? `and the question about who ${client}'s reps are${asked.name ? ` (${asked.name})` : ""} is open` : `and ${one ? "it names" : "they name"} one of ${client}'s deal owners`}. A rep's details belong on the client's own rep list, not ${kept}.`,
    `If it says who a rep is, put that on the list by itself${owners.length > 5 ? `, one --rep for each owner (${owners.join(", ")})` : ""}: ${command}. Then send the rest again without it.`,
    o.again,
    question,
  );
}

/** From one of gw's own commands to the end of its line: what a person may copy, and an agent may run. */
const COMMAND = /\bgw (?:approve|reject|reopen|stop|answer|accept|idea|inbox)\b[^\n]*/g;

/**
 * Runs `fn` so that no command it prints, in a refusal or through a callback wrapped in `hide`, repeats an address that
 * needs a person's word: each has a blank there. The words themselves are still on the person's screen, and in what they typed.
 */
export function hidingAddresses<T>(f: Factory, ref: PlayRef, texts: readonly (string | null | undefined)[], fn: (hide: <X>(x: X) => X) => T, reopens = false): T {
  let typed: Set<string> | null = null;
  if (texts.some((x) => x && addressesIn(x).length)) {
    try {
      const rule = addressRule(f, loadPlay(f, ref), reopens);
      // All of them, where one needs it: which of two is the rep's is not for gw to say.
      if (rule) typed = new Set(texts.flatMap((x) => (x ? rule.needs(x) : [])));
    } catch {
      typed = new Set(texts.flatMap((x) => (x ? addressesIn(x) : []))); // a play that can't be read says nothing of its own
    }
  }
  if (!typed?.size) return fn((x) => x);
  const hidden = typed;
  // One broken after its sign may stand on two lines of a printed command, or have the break written out.
  const broken = [...hidden].map((x) => new RegExp(x.split("@").map((y) => y.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("@(?:[\\s;,]|\\\\n)+"), "giu"));
  const inCommand = (command: string) => addressesAt(command).reverse().reduce((s, x) => (hidden.has(x.address) ? `${s.slice(0, x.start)}${BLANK}${s.slice(x.end)}` : s), command);
  const hide = <X>(x: X): X => {
    if (typeof x === "string") {
      const at = x.search(COMMAND);
      const whole = at < 0 ? x : x.slice(0, at) + broken.reduce((s, one) => s.replace(one, BLANK), x.slice(at));
      return whole.replace(COMMAND, inCommand) as X;
    }
    if (Array.isArray(x)) return x.map(hide) as X;
    return x !== null && typeof x === "object" ? (Object.fromEntries(Object.entries(x).map(([k, v]) => [k, hide(v)])) as X) : x;
  };
  try {
    return fn(hide);
  } catch (e) {
    if (!(e instanceof FactoryError)) throw e;
    const shown = hide(e.message);
    e.message = shown === e.message ? shown : `${shown} (${BLANK}: type the address there. gw leaves it out of every command it prints.)`;
    // The board and the popup print a refusal's commands by themselves (WordsRefused, ListChanged).
    const said = e as { commands?: unknown; command?: unknown };
    if (said.commands !== undefined) said.commands = hide(said.commands);
    if (said.command !== undefined) said.command = hide(said.command);
    throw e;
  }
}

/** The same `gw` command again, its words left to the person. */
export const sameCommand = (command: string, ref: PlayRef, flags: string, words = ' --comment "<the same words>"'): string => `gw ${command} ${refString(ref)}${flags}${words}`;

/** Words from the record in a command, for one that needs a yes: its address is left to fill in too. */
export const hiddenIn = (f: Factory, ref: PlayRef, words: string, reopens = false): string => {
  let out = words;
  try {
    hidingAddresses(f, ref, [words], (hide) => void (out = hide(`gw stop ${words}`).slice("gw stop ".length)), reopens);
  } catch {
    return oneLine(words);
  }
  return out;
};
