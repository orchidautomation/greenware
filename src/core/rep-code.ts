import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir, type Factory } from "./factory.ts";
import { marker } from "./private-data.ts";

/**
 * Two code steps of a workflow hold the client's whole rep list: names, work addresses and CRM owner IDs (ORCHID-772).
 * What gw writes about a draft leaves their code out. Nothing is lost: Greenware writes that code from the list, which
 * stays on this computer, and Build copies it into the steps again.
 *
 * In Clay anyone can rename such a step, copy it or edit its code, so its name is one sign of several: the code's first
 * line, its `REPS`, and anyone who is on the client's list. Where it isn't clear whether code holds people, it is left out.
 *
 * The names are the ones core/reps.ts exports as WHO_NODE and FIND_NODE. test/rep-code.test.ts compares them.
 */
export const REP_STEPS = ["[GREENWARE] who gets this", "[GREENWARE] who to look up"] as const;

/** Stands where the code was. It is a marker, so gw refuses to write it into Clay. */
export const REP_CODE_LEFT_OUT = marker("code left out, because it may name people");

/** Says whether a text names someone on the client's rep list. */
export type NamesRep = (text: string) => boolean;
/** With a list nobody can read, any code may name someone on it. */
export const ANYONE: NamesRep = () => true;
export const NOBODY: NamesRep = () => false;

const escaped = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const plain = (x: string) => x.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const word = (x: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escaped(x)}(?![\\p{L}\\p{N}])`, "u");

/**
 * The names, addresses and owner IDs of `clients/<id>/reps/reps.json`, whatever its shape. It is only looked at, so an
 * unsigned one counts too. One that can't be read could name anyone: then every text may.
 */
export function repsOf(f: Factory, clientId: string): NamesRep {
  let text: string;
  try {
    text = readFileSync(join(clientDir(f, clientId), "reps", "reps.json"), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? NOBODY : ANYONE;
  }
  const tests: ((text: string) => boolean)[] = [];
  const add = (key: string, value: string) => {
    const v = plain(value);
    if (/^(?:ownerId|to|replacedBy)$/.test(key) && v) {
      // Salesforce writes one ID with 15 or 18 characters.
      const id = /^005[a-z0-9]{15}$/.test(v) ? v.slice(0, 15) : v;
      const at = /^005[a-z0-9]{12}$/.test(id) ? new RegExp(`(?<![\\p{L}\\p{N}])${id}(?:[a-z0-9]{3})?(?![\\p{L}\\p{N}])`, "u") : word(id);
      tests.push((x) => at.test(x));
    } else if (/^(?:name|email)$/.test(key) && v) {
      // A name counts in any order and with anything between its words: "Novak, Riley", first="Riley" last="Novak".
      const words = (key === "email" ? [v] : v.split(/[ ,]+/).filter((x) => x.length > 1)).map(word);
      if (words.length) tests.push((x) => words.every((w) => w.test(x)));
    }
  };
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) typeof v === "string" ? add(k, v) : visit(v);
  };
  try {
    visit(JSON.parse(text));
  } catch {
    return ANYONE;
  }
  return (x) => {
    const said = plain(x.replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))));
    return tests.some((test) => test(said));
  };
}

const isRepName = (name: unknown) => typeof name === "string" && REP_STEPS.some((x) => plain(name).includes(x.toLowerCase()));
/** The code Greenware makes of the list, also with its first line gone. */
const GENERATED = new RegExp(`^\\s*#\\s*${escaped(REP_STEPS[0])}|\\bREPS\\s*(?::[^=\\n]+)?=(?!=)`, "im");
/** The code step of a suppression list: built-graph.ts hides its entries and keeps the rest. */
const SUPPRESSED = /SUPPRESSED = frozenset\(\[[^\]]*\]\)/g;
/** An address, or the ID of a Salesforce user as a value: code that has one may hold people, on a list that isn't on this computer. */
const PERSON = /[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+\.[\p{L}\p{N}.-]+|(["'`])005[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?\\?\1/u;

const isCodeKey = (key: string | undefined) => key !== undefined && /code$/i.test(key);
const holdsReps = (code: string, reps: NamesRep) => GENERATED.test(code) || PERSON.test(code.replace(SUPPRESSED, "")) || reps(code);

/** Whether a node is a step that holds the rep list, or may be. */
function isRepStep(node: Record<string, unknown>, reps: NamesRep): boolean {
  const inside = (value: unknown, key?: string): boolean => {
    if (typeof value === "string") return isCodeKey(key) ? holdsReps(value, reps) : GENERATED.test(value);
    if (Array.isArray(value)) return value.some((v) => inside(v, key));
    return Boolean(value) && typeof value === "object" && Object.entries(value!).some(([k, v]) => inside(v, k));
  };
  return isRepName(node.name) || inside(node);
}

/**
 * Versions of one node as Clay has it, without the code of a step that holds the rep list. When one of them is such a
 * step, all are: renamed or edited, the other still has the same people. The same objects when none is. A list nobody can
 * read is a reason to leave out code, never the other texts of a step.
 */
export function withoutRepCode<T extends readonly Record<string, unknown>[]>(versions: T, reps: NamesRep): T {
  if (!versions.some((x) => isRepStep(x, reps))) return versions;
  // Only code, when nothing but that says so.
  const known = reps === ANYONE ? NOBODY : reps;
  const texts = versions.some((x) => isRepStep(x, known));
  const clean = (value: unknown, key?: string): unknown => {
    if ((isCodeKey(key) && value !== null) || (texts && typeof value === "string" && key !== "name" && key !== "description" && holdsReps(value, known))) return REP_CODE_LEFT_OUT;
    if (Array.isArray(value)) return value.map((v) => clean(v, key));
    return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, k)])) : value;
  };
  return versions.map((x) => clean(x)) as unknown as T;
}
