import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FactoryError } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { Contract } from "./schemas.ts";
import { readPlan } from "./plan-people.ts";

type Fingerprints = Record<string, string | null>;

function contractScope(bytes: Buffer): string {
  try {
    const raw: Contract = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    Contract.parse(raw);
    return canonical({
      ...raw,
      assertions: raw.assertions.map(({ status, verdictEvidence, ...definition }) => definition),
    });
  } catch {
    throw new FactoryError("Cannot check replan scope: contract.json is not a valid contract.");
  }
}

/**
 * prereqs.json without `decisions`: the person's ruling answers those questions, so a replan that drops them is what the
 * ruling asked for. One that raises a question gets a needs-ruling.md, which stops a standing approval on its own.
 */
function prereqsScope(bytes: Buffer): string | Buffer {
  try {
    const { decisions, ...rest } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return canonical(rest);
  } catch {
    return bytes;
  }
}

const PLAN_LIMIT = /^Plan limit:/i;

function planLimitLines(ruling: string): string[] {
  return ruling.split(/\r?\n/).map((line) => line.trim()).filter((line) => PLAN_LIMIT.test(line));
}

/** True when the ruling carries a `Plan limit:` line, the only kind of ruling an approval on the person's behalf can cover. */
export function hasPlanLimit(ruling: string): boolean {
  return planLimitLines(ruling).length > 0;
}

/** Masks the cost line a changed limit makes stale (the first line of `## Cost estimate`): a Plan limit covers it, so the planner may re-price. */
function withoutEstimate(plan: string): string {
  let cost = false;
  let seen = false;
  return plan
    .split(/(?<=\n)/)
    .map((line) => {
      if (/^ {0,3}#{1,6}(?:\s|$)/.test(line)) {
        cost = /^## Cost estimate\s*$/.test(line);
        seen = false;
        return line;
      }
      if (!cost || seen || !line.trim()) return line;
      seen = true;
      return /^Estimate:/.test(line) ? "Estimate: (covered by the Plan limit)" + (/\r?\n$/.exec(line)?.[0] ?? "") : line;
    })
    .join("");
}

function ruledPlan(plan: Buffer, directive: string): string {
  const limit = /^Plan limit: (cap|max|batch size) ([1-9]\d*) -> ([1-9]\d*)$/i.exec(directive);
  if (!limit || limit[2] === limit[3] || !Number.isSafeInteger(Number(limit[2])) || !Number.isSafeInteger(Number(limit[3]))) {
    throw new FactoryError("Plan limit must specify a change between two positive integers, e.g. Plan limit: cap 25 -> 10 (cap, max, or batch size).");
  }
  const quantity = new RegExp(`\\b(${limit[1]} )${limit[2]}(?=$|\\s|[.,;:)](?=\\s|$))`, "gi");
  let matches = 0;
  let primitives = false;
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plan);
  const edited = text.split(/(?<=\n)/).map((line) => {
    if (/^ {0,3}#{1,6}(?:\s|$)/.test(line)) primitives = line.trimEnd() === "## Primitives";
    if (!primitives || !/^\d+\.\s+\S/.test(line)) return line;
    return line.replace(quantity, (_value, prefix: string) => {
      matches++;
      return prefix + limit[3];
    });
  });
  if (matches !== 1) throw new FactoryError(`Plan limit needs exactly one "${limit[1]} ${limit[2]}" on a numbered line under ## Primitives in plan.md (found ${matches}).`);
  return withoutEstimate(edited.join(""));
}

export function expectedReplan(dir: string, gateArtifacts: readonly string[], ruling: string, coversEstimate = false, read: (path: string) => Buffer = (path) => readFileSync(path)): Fingerprints {
  const directives = planLimitLines(ruling);
  if (directives.length > 1) throw new FactoryError("Only one Plan limit directive can be approved at a time.");
  const expected: Fingerprints = {};
  for (const entry of new Set([...gateArtifacts, "requirements.json?"])) {
    const optional = entry.endsWith("?");
    const file = optional ? entry.slice(0, -1) : entry;
    let bytes: Buffer;
    try {
      bytes = read(join(dir, file));
    } catch (e) {
      if (optional && (e as NodeJS.ErrnoException).code === "ENOENT") {
        expected[file] = null;
        continue;
      }
      throw new FactoryError(`Cannot check replan scope: ${file} is missing or unreadable.`);
    }
    const content =
      file === "contract.json" ? contractScope(bytes)
      : file === "prereqs.json" ? prereqsScope(bytes)
      : file === "plan.md" && directives[0] ? ruledPlan(bytes, directives[0])
      : file === "plan.md" && coversEstimate ? withoutEstimate(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes))
      : bytes;
    expected[file] = createHash("sha256").update(content).digest("hex");
  }
  return expected;
}

/** `limited`: the ruling carries a Plan limit, which also covers the plan's `Estimate:` line. */
export function replanScopeIssue(dir: string, gateArtifacts: readonly string[], expected: Fingerprints | undefined, limited = false): string | null {
  if (!expected) return "No artifact scope was recorded with the ruling.";
  let current: Fingerprints;
  try {
    current = expectedReplan(dir, gateArtifacts, "", limited);
  } catch (e) {
    if (e instanceof FactoryError) return e.message;
    throw e;
  }
  const files = Object.keys(current);
  if (files.length !== Object.keys(expected).length || files.some((file) => !Object.hasOwn(expected, file))) {
    return "The set of artifacts covered by the ruling has changed.";
  }
  let changed = files.filter((file) => current[file] !== expected[file]);
  // A ruling an older gw recorded covers the plan as it was written, people included.
  if (changed.some((file) => file === "plan.md" || file === "prereqs.json")) {
    const whole = expectedReplan(dir, gateArtifacts, "", limited, (path) => (/(?:plan\.md|prereqs\.json)$/.test(path) ? Buffer.from(readPlan(path)) : readFileSync(path)));
    changed = changed.filter((file) => whole[file] !== expected[file]);
  }
  return changed.length ? `Outside the ruling's scope: ${changed.join(", ")}.` : null;
}

/**
 * Why a replan can't be approved on the person's behalf, or null when it can. Only a Plan limit line authorizes a
 * change. A prose ruling asked for one too, so a replan that left every reviewed artifact as it was ignored it.
 */
export function replanIssue(dir: string, gateArtifacts: readonly string[], expected: Fingerprints | undefined, ruling: string): string | null {
  const limited = hasPlanLimit(ruling);
  const scope = replanScopeIssue(dir, gateArtifacts, expected, limited);
  if (scope || limited) return scope;
  return "your ruling asked for a change, but the replan left every reviewed artifact unchanged, so it did not apply it";
}
