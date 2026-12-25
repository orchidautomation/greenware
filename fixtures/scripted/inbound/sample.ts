// The inbound-routing sample (fixtures/plays/inbound-routing) is a play real models wrote. Each stage of this scenario
// hands in the sample's own file and changes only what today's plan rules ask for, so the sample is run and not copied.
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SAMPLE = join(import.meta.dir, "..", "..", "plays", "inbound-routing");
export const fromSample = (...files: string[]) => files.forEach((x) => copyFileSync(join(SAMPLE, x), x));
export const sampleText = (file: string) => readFileSync(join(SAMPLE, file), "utf8");

/** Replace one passage, and fail when the sample no longer has it. */
export function change(text: string, from: string, to: string): string {
  if (text.split(from).length !== 2) throw new Error(`the sample has ${text.split(from).length - 1} of: ${from.slice(0, 80)}`);
  return text.replace(from, () => to);
}
