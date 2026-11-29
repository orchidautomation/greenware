import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FactoryError } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { Contract } from "./schemas.ts";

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
  return edited.join("");
}

export function expectedReplan(dir: string, gateArtifacts: readonly string[], ruling: string): Fingerprints {
  const directives = ruling.split(/\r?\n/).map((line) => line.trim()).filter((line) => /^Plan limit:/i.test(line));
  if (directives.length > 1) throw new FactoryError("Only one Plan limit directive can be approved at a time.");
  const expected: Fingerprints = {};
  for (const entry of new Set([...gateArtifacts, "requirements.json?"])) {
    const optional = entry.endsWith("?");
    const file = optional ? entry.slice(0, -1) : entry;
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(dir, file));
    } catch (e) {
      if (optional && (e as NodeJS.ErrnoException).code === "ENOENT") {
        expected[file] = null;
        continue;
      }
      throw new FactoryError(`Cannot check replan scope: ${file} is missing or unreadable.`);
    }
    const content = file === "contract.json" ? contractScope(bytes) : file === "plan.md" && directives[0] ? ruledPlan(bytes, directives[0]) : bytes;
    expected[file] = createHash("sha256").update(content).digest("hex");
  }
  return expected;
}

export function replanScopeIssue(dir: string, gateArtifacts: readonly string[], expected: Fingerprints | undefined): string | null {
  if (!expected) return "No artifact scope was recorded with the ruling.";
  let current: Fingerprints;
  try {
    current = expectedReplan(dir, gateArtifacts, "");
  } catch (e) {
    if (e instanceof FactoryError) return e.message;
    throw e;
  }
  const files = Object.keys(current);
  if (files.length !== Object.keys(expected).length || files.some((file) => !Object.hasOwn(expected, file))) {
    return "The set of artifacts covered by the ruling has changed.";
  }
  const changed = files.filter((file) => current[file] !== expected[file]);
  return changed.length ? `Outside the ruling's scope: ${changed.join(", ")}.` : null;
}
