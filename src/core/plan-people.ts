/**
 * People's email addresses and phone numbers in plan.md and prereqs.json (ORCHID-765). Both files are committed and
 * covered by Gate A, so they keep how many people a list names and a keyed hash of them; the text itself stays in the
 * play's `.greenware/people.json`, which git ignores. A company's name stays: the person approves the plan with it.
 *
 * gw reads the plan through `readPlan`, which puts each text back where its mark stands. The hash in the mark is under
 * Gate A's approval, and a text that doesn't match it is not put back, so what gets created is what was approved. On a
 * machine without the text the mark stays, and Gate A refuses instead of creating an audience from it.
 */
import { readFileSync, renameSync, statSync, utimesSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { FactoryError, writeAtomic } from "./fsutil.ts";
import { keyedHash, MISSING_SECRET_HINT } from "./integrity.ts";
import { holdsMarker, marker, markPeople } from "./private-data.ts";

const PLAN_FILES = ["plan.md", "prereqs.json"] as const;
/** Anything else under the name is for the checks on the plan to refuse. */
const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const storeOf = (dir: string) => join(dir, ".greenware", "people.json");
const rootOf = (dir: string) => dirname(dirname(dirname(resolve(dir))));
const hashOf = (root: string, text: string) => keyedHash(root, `people:${text}`)?.slice(0, 16) ?? null;

/** Names nobody can have (RFC 2606) and numbers kept for fiction. */
const MADE_UP = /@(?:[\w-]+\.)*(?:example\.(?:com|net|org)|[\w-]+\.(?:example|test|invalid))$|555[ .-]?01\d\d$/i;
/** `phone` and its like, as a filter or a query names the field. */
const PHONE_FIELD = /(?:^|[^a-z])(?:phone|telephone|tel|mobile|cell|whatsapp|fax)(?:$|[^a-z])/i;
const NUMBER = /^\d{7,15}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The made-up people of the plan's own test cases: Verify writes its rows from them, on any machine. */
function testPeople(prereqs: unknown): Set<string> {
  const said = new Set<string>();
  if (isRecord(prereqs) && prereqs.testCases !== undefined) markPeople(JSON.stringify(prereqs.testCases), (_, text) => (MADE_UP.test(text) && said.add(text), text));
  return said;
}

/** Phone numbers written as digits alone, which only the field a condition is on says they are. */
function bareNumbers(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === "string") {
    for (const m of value.matchAll(/([\w.]{1,80})\s{1,8}(?:not\s{1,8})?in\s{0,8}\(([^()]{1,200000})\)/gi)) if (PHONE_FIELD.test(m[1]!)) for (const n of m[2]!.matchAll(/["'](\d{7,15})["']/g)) found.add(n[1]!);
  } else if (Array.isArray(value)) for (const v of value) bareNumbers(v, found);
  else if (isRecord(value)) {
    const field = [value.key, value.field, value.dataPath].flat().filter((x) => typeof x === "string").join(" ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
    if (PHONE_FIELD.test(field)) for (const v of [value.value, value.values].flat()) if (typeof v === "string" && NUMBER.test(v)) found.add(v);
    for (const v of Object.values(value)) bareNumbers(v, found);
  }
  return found;
}

// Noncharacters, which no text file holds.
const OPEN = "\uFDD0";
const CLOSE = "\uFDD1";
/** What joins one list: `"a", "b"`, `a, b and c`, a JSON array over several lines, bullets. */
const LIST = new RegExp(`${OPEN}\\d+${CLOSE}(?:[\\\\"'\`]{0,4}\\s{0,40}(?:,|;|and\\b|or\\b)?\\s{0,80}(?:[-*]\\s{1,4})?[\\\\"'\`]{0,4}${OPEN}\\d+${CLOSE})*`, "g");
const AS_NUMBER = "a phone number as digits";

interface Hidden {
  text: string;
  /** Each hidden text by the hash its mark holds. */
  texts: Record<string, string>;
}

/** A plan file's text with each list of people as one mark: `[hidden-by-greenware: 2 email addresses, 0123456789abcdef]`. */
function hidePlanPeople(text: string, root: string, o: { json: boolean; keep: Set<string>; numbers: Set<string> }): Hidden {
  const texts: Record<string, string> = {};
  const mark = (kind: string, said: string) => {
    const hash = hashOf(root, said);
    if (!hash) throw new FactoryError(`can't leave people out of the plan: ${MISSING_SECRET_HINT}`);
    texts[hash] = said;
    return marker(kind, hash);
  };
  const people: Array<{ kind: string; said: string }> = [];
  const put = (kind: string, said: string) => `${OPEN}${people.push({ kind, said }) - 1}${CLOSE}`;
  let out = markPeople(o.json ? text.replace(/\\u0040/gi, "@") : text, (kind, said, word) => {
    if (o.keep.has(said)) return said;
    // `"phone": 4155550132`: a mark is text, so it needs quotes of its own there.
    return /["']\s*:\s*$/.test(word) ? `"${mark(AS_NUMBER, said)}"` : put(kind, said);
  });
  if (o.numbers.size) out = out.replace(/(?<=["'])\d{7,15}(?=\\{0,8}["'])/g, (n) => (o.numbers.has(n) && !o.keep.has(n) ? put("phone number", n) : n));
  const read = (s: string) => s.replace(new RegExp(`${OPEN}(\\d+)${CLOSE}`, "g"), (_, i: string) => people[Number(i)]!.said);
  const say = (run: string) => {
    const kinds = [...run.matchAll(new RegExp(`${OPEN}(\\d+)${CLOSE}`, "g"))].map((m) => people[Number(m[1])]!.kind);
    const one = kinds.every((k) => k === "email") ? "email address" : kinds.every((k) => k === "phone number") ? "phone number" : "contact";
    return mark(`${kinds.length} ${one}${kinds.length === 1 ? "" : one === "email address" ? "es" : "s"}`, read(run));
  };
  const listed = out.replace(LIST, say);
  if (!o.json || parsed(text) === undefined || parsed(listed) !== undefined) return { text: listed, texts };
  // Two values that only stand beside each other, not one list.
  return { text: out.replace(new RegExp(`${OPEN}\\d+${CLOSE}`, "g"), say), texts };
}

/** The kinds only this module writes. */
const PEOPLE_KIND = /^(?:\d+ (?:email address(?:es)?|phone numbers?|contacts?)|a phone number as digits)$/;
const MARK = /("?)\[hidden-by-greenware: ([^\],\n]{1,60}), ([0-9a-f]{16})\]("?)/g;

/** A plan file's text with its people where the marks stand. A mark whose text isn't here, or was changed, stays. */
export function withPeople(dir: string, text: string): string {
  if (!holdsMarker(text)) return text;
  let kept: unknown;
  try {
    kept = JSON.parse(readFileSync(storeOf(dir), "utf8"));
  } catch {
    return text;
  }
  if (!isRecord(kept)) return text;
  const root = rootOf(dir);
  return text.replace(MARK, (all, open: string, kind: string, hash: string, close: string) => {
    const said = Object.hasOwn(kept, hash) ? kept[hash] : undefined;
    if (typeof said !== "string" || hashOf(root, said) !== hash) return all;
    return kind === AS_NUMBER && open && close ? said : `${open}${said}${close}`;
  });
}

/** plan.md or prereqs.json as the planner wrote it: how gw reads either one. Throws as readFileSync does. */
export const readPlan = (path: string): string => withPeople(dirname(path), readFileSync(path, "utf8"));

/** Replaced whole, with the date it had: when a stage wrote it is read from that. */
function rewrite(path: string, text: string): void {
  const { atime, mtime } = statSync(path);
  const next = `${path}.people.tmp`;
  writeAtomic(next, text);
  utimesSync(next, atime, mtime);
  renameSync(next, path);
}

/** Once Plan's agent has written its files, whatever else is wrong with them. The texts are kept before a file loses them. */
export function hidePeopleInPlan(dir: string): void {
  const root = rootOf(dir);
  const files = PLAN_FILES.filter((name) => isFile(join(dir, name))).map((name) => ({ name, was: readFileSync(join(dir, name), "utf8") }));
  const prereqs = parsed(files.find((x) => x.name === "prereqs.json")?.was ?? "");
  const keep = testPeople(prereqs);
  const numbers = bareNumbers(prereqs);
  const hidden = files.map((x) => ({ ...x, ...hidePlanPeople(x.was, root, { json: x.name === "prereqs.json", keep, numbers }) })).filter((x) => x.text !== x.was);
  if (!hidden.length) return;
  let kept: unknown;
  try {
    kept = JSON.parse(readFileSync(storeOf(dir), "utf8"));
  } catch {
    // The first plan of this play that names anyone.
  }
  writeAtomic(storeOf(dir), `${JSON.stringify(Object.assign({}, isRecord(kept) ? kept : {}, ...hidden.map((x) => x.texts)))}\n`, 0o600);
  for (const x of hidden) rewrite(join(dir, x.name), x.text);
}

/** Before Plan's agent runs again: its own words back in its files. */
export function showPeopleInPlan(dir: string): void {
  for (const name of PLAN_FILES) {
    const path = join(dir, name);
    if (!isFile(path)) continue;
    const was = readFileSync(path, "utf8");
    const text = withPeople(dir, was);
    if (text !== was) rewrite(path, text);
  }
}

/** The plan files that hold a mark and can be read whole here, for a stage that builds from them. */
export function wholePlan(dir: string): Array<{ name: string; text: string }> {
  return PLAN_FILES.flatMap((name) => {
    if (!isFile(join(dir, name))) return [];
    const was = readFileSync(join(dir, name), "utf8");
    const text = withPeople(dir, was);
    return text === was ? [] : [{ name, text }];
  });
}

/** Whom the plan files count, for the person who approves them. `said` is absent when this machine doesn't have it. */
export function hiddenPeople(dir: string): Array<{ file: string; what: string; said?: string }> {
  return PLAN_FILES.flatMap((file) => {
    if (!isFile(join(dir, file))) return [];
    const marks = new Map([...readFileSync(join(dir, file), "utf8").matchAll(MARK)].filter((m) => PEOPLE_KIND.test(m[2]!)).map((m) => [`${m[2]}, ${m[3]}`, m[2]!]));
    return [...marks].map(([key, kind]) => {
      const mark = `[hidden-by-greenware: ${key}]`;
      const text = withPeople(dir, mark);
      return { file, what: kind, ...(text === mark ? {} : { said: text.replace(/[\\\s"'`*]+/g, " ").replace(/ ,/g, ",").trim() }) };
    });
  });
}

/** Why Gate A can't create what prereqs.json lists: what it leaves out isn't on this machine. */
export function missingPeople(dir: string): string | null {
  const path = join(dir, "prereqs.json");
  if (!isFile(path) || !holdsMarker(readPlan(path))) return null;
  return `prereqs.json leaves people's addresses or numbers out ("[hidden-by-greenware: …]"), and this machine doesn't have them. Copy .greenware/people.json of this play and the factory's .greenware/secret from the machine that ran Plan, or reject Gate A so Plan writes them again`;
}

/** A plan written on another machine shows its planner only the marks, and a new plan must not be made of them. */
export function copiedMarkErrors(dir: string): string[] {
  // Prose may quote what Clay's answers show in a key's place. What gw creates from may not.
  const copied = (name: string, text: string) => (name === "prereqs.json" ? holdsMarker(text) : [...text.matchAll(MARK)].some((m) => PEOPLE_KIND.test(m[2]!)));
  return PLAN_FILES.flatMap((name) => (isFile(join(dir, name)) && copied(name, readPlan(join(dir, name))) ? [`${name} holds "[hidden-by-greenware: …]", which Greenware puts where it leaves a value out of a committed file. Write the value itself, from the person's own words or the client's files; Greenware leaves it out again when it saves the file`] : []));
}

/** What a stage after Plan is told when the plan it builds from leaves people out. */
export function wholePlanPrompt(dir: string, stage: string): string {
  if (stage === "plan" || !wholePlan(dir).length) return "";
  return "\n\n## The plan's people\n\n`plan.md` and `prereqs.json` are committed, so they say `[hidden-by-greenware: …]` where the plan names people's email addresses or phone numbers. The same files with them are in `.greenware/context/plan/`. Read those when a step needs an address, use it in Clay only, and never write it, or the placeholder, into a file.\n";
}
