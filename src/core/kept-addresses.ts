/**
 * Email addresses in what a person types for a play that hands work to the client's reps (ORCHID-793). A reason, an
 * answer or a correction is written to the play's history, which goes to git; who a rep is belongs on the client's
 * private list. gw doesn't guess which address is whose. While the plan's question about the reps is open, a text with
 * an address is saved only when a person says that the address belongs in it, or when the address already stands in the
 * plan or the client's settings. Without an open question the same holds for the address of somebody on the list, and
 * for one on the same line as an owner ID. A text without an address is never touched.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir, type Factory, FactoryError } from "./factory.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { askedAbout, listedReps, routesToReps } from "./play-reps.ts";
import { linesOf, oneLine, quoteArg, WordsError } from "./reasons.ts";
import { ownerKey } from "./reps.ts";
import { type PlayState, STAGES } from "./schemas.ts";
import type { Vouched } from "./secrets.ts";

const AT = "[@＠﹫]";
/** What ends an address on either side, in a sentence or a command. */
const STOP = "\\s\"'`<>()\\[\\]{}|=;,:";
const ONE = new RegExp(`[^${STOP}@＠﹫]+${AT}[^${STOP}@＠﹫]+`, "gu");
/** With spaces around the sign: "riley @ acme.example". A time or a handle ("lunch @ noon") has no dotted end. */
const SPACED = new RegExp(`[^${STOP}@＠﹫]+\\s*${AT}\\s*[\\p{L}\\p{N}-]+(?:\\s?[.．。]\\s?[\\p{L}\\p{N}-]{2,})+`, "gu");
/** Anything else with the sign inside a word: gw can't tell what it is, so it counts as an address. */
const LOOSE = new RegExp(`\\S+${AT}\\S+`, "gu");
const PLAIN = /[a-z0-9._%+'-]+@(?:[a-z0-9-]+\.)+[a-z0-9-]{2,}/;
/** Scripts written without spaces, so a word may stand right beside the address. */
const NO_SPACES = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}ー]*$/u;

const plainly = (typed: string): string => {
  const text = typed.normalize("NFKC").toLowerCase().replace(/[\s\p{Cf}]/gu, "").replace(/^\p{P}+|\p{P}+$/gu, "");
  const inside = PLAIN.exec(text);
  return inside && NO_SPACES.test(text.replace(inside[0], "")) ? inside[0] : text;
};

/** Each address in the text, where it stands and as it compares with another. */
function addressesAt(text: string): { start: number; end: number; address: string }[] {
  const found: { start: number; end: number; address: string }[] = [];
  if (!/[@＠﹫]/.test(text)) return found;
  for (const rule of [ONE, SPACED, LOOSE]) {
    for (const m of text.matchAll(rule)) {
      const start = m.index;
      const end = start + m[0].length;
      if (!found.some((x) => x.start < end && start < x.end)) found.push({ start, end, address: plainly(m[0]) });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

export const addressesIn = (text: string): string[] => addressesAt(text).map((x) => x.address);

/** What stands for an address in a command gw prints: nothing with it left in is saved. */
const BLANK = "<the same address>";
const LEFT_BLANK = /<\s*the same address\s*>/i;

/** The plan as the gate shows it, and what the client's settings hold: an address in one of these is on record already. */
const PLAN = ["spec.md", "contract.json", "plan.md", "workflow.mmd", "prereqs.json", "golive.md", "requirements.json"];
const SETTINGS = ["client.yaml", "CLAUDE.md", "fields.yaml", "functions.json", "standards.json", "decisions.jsonl"];

export interface AddressRule {
  /** The question about the client's reps while it is open: its number at the gate and the owners it asks about. */
  asked: { name: string; owners: string[] } | null;
  /** The addresses in a line that need a person's word before they are kept. */
  needs: (line: string) => string[];
}

/** What holds for this play now, or null when it hands nothing to a rep. `reopens`: the words send it back to Gate A, where the question is asked again. */
export function addressRule(f: Factory, play: PlayState, reopens = false): AddressRule | null {
  const dir = playDir(f, play);
  if (play.deliverable !== "workflow" || !routesToReps(dir)) return null;
  let asked: AddressRule["asked"];
  try {
    asked = askedAbout(dir);
    // A plan nobody can read asks what nobody can tell.
    if (!asked && existsSync(join(dir, "prereqs.json"))) JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8"));
  } catch {
    asked = { name: "", owners: [] };
  }
  const list = listedReps(f, play.client);
  const owners = new Set([...(asked?.owners ?? []), ...list.owners].map(ownerKey));
  const emails = new Set(list.emails.map(plainly));
  if (!reopens && STAGES.indexOf(play.stage) > STAGES.indexOf("gate_a")) asked = null;
  let known: Set<string> | null = null;
  const onRecord = (address: string): boolean => (known ??= new Set([...PLAN.map((x) => join(dir, x)), ...SETTINGS.map((x) => join(clientDir(f, play.client), x))].flatMap((path) => (existsSync(path) ? addressesIn(readFileSync(path, "utf8")) : [])))).has(address);
  return {
    asked,
    needs: (line) => {
      const all = addressesIn(line);
      if (!all.length) return [];
      const beside = asked !== null || (line.normalize("NFKC").match(/[A-Za-z0-9_-]+/g) ?? []).some((x) => owners.has(ownerKey(x)));
      return all.filter((x) => (beside || emails.has(x)) && !onRecord(x));
    },
  };
}

/** Refused because it holds an address gw doesn't save on its own judgment. The yes is a person's: at a terminal, in the popup or on the board, or `--as-is`. */
export class AddressError extends FactoryError {
  constructor(
    /** The lines as typed, for the person's screen alone. */
    readonly lines: string[],
    readonly why: string,
    /** Where a rep's details go instead. */
    readonly onList: string,
    again: string,
  ) {
    super(`${why} ${onList} If the address belongs in what you wrote, say so: ${again}`);
  }
}

/** What a person is asked, once, wherever they can answer. */
export const KEEP_ADDRESS = "Does the address belong there, and in git with the play? [y/N] › ";

/** The texts without a line that has an address nobody has said belongs there. `nothing`: "Nothing was rejected". `again`: the same command, with blanks for the words. */
export function refuseAddresses(f: Factory, play: PlayState, rule: AddressRule | null, texts: readonly (string | null | undefined)[], o: { nothing: string; again: string; vouched?: Vouched }): void {
  if (texts.some((x) => x && LEFT_BLANK.test(x))) throw new WordsError(`${o.nothing}: ${BLANK} is a blank to fill in. Type the address there, or leave it out.`);
  const yes = o.vouched?.address;
  if (!rule || yes === true) return;
  const said = new Set((yes ?? []).flatMap(addressesIn));
  const lines = texts.flatMap((x) => (x ? linesOf(x) : [])).filter((line) => rule.needs(line).some((x) => !said.has(x)));
  if (!lines.length) return;
  const { asked } = rule;
  const owners = asked?.owners.length ? asked.owners : ["<owner ID>"];
  const command = `gw client reps ${play.client}${owners.slice(0, 5).map((x) => ` --rep ${quoteArg(`${x} = <name>, <work email>, active`)}`).join("")}`;
  const one = lines.length === 1;
  throw new AddressError(
    lines,
    `${o.nothing}, and nothing was saved: ${lines.map((x) => `"${x}"`).join(", ")} ${one ? "has" : "have"} an email address, ${asked ? `and the question about who ${play.client}'s reps are${asked.name ? ` (${asked.name})` : ""} is open` : `and ${one ? "it names" : "they name"} one of ${play.client}'s deal owners`}. A rep's details belong on the client's own rep list, not in the play's history, which goes to git.`,
    `If it says who a rep is, put that on the list by itself${owners.length > 5 ? `, one --rep for each owner (${owners.join(", ")})` : ""}: ${command}. Then send the rest again without it.`,
    o.again,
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
      if (rule) typed = new Set(texts.flatMap((x) => (x ? linesOf(x) : [])).flatMap(rule.needs));
    } catch {
      typed = new Set(texts.flatMap((x) => (x ? addressesIn(x) : []))); // a play that can't be read says nothing of its own
    }
  }
  if (!typed?.size) return fn((x) => x);
  const hidden = typed;
  const inCommand = (command: string) => addressesAt(command).reverse().reduce((s, x) => (hidden.has(x.address) ? `${s.slice(0, x.start)}${BLANK}${s.slice(x.end)}` : s), command);
  const hide = <X>(x: X): X => {
    if (typeof x === "string") return x.replace(COMMAND, inCommand) as X;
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

/** The same `gw` command again with the person's yes, its words left to them. */
export const againAsIs = (command: string, ref: PlayRef, flags: string, words = ' --comment "<the same words>"'): string => `gw ${command} ${refString(ref)}${flags}${words} --as-is`;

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
