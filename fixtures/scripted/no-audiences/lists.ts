// The saved opt-out lists the scripted plan and build apply besides customers: the lists of companies. The rows here are
// companies, so a list of people's emails has nothing to look up, and Plan is refused with one saved.
import { existsSync, readdirSync, readFileSync } from "node:fs";

const DIR = ".greenware/context/client/suppression";

export function otherLists(): string[] {
  if (!existsSync(DIR)) return [];
  const left = (JSON.parse(readFileSync("state.json", "utf8")) as { withoutLists?: Record<string, unknown> }).withoutLists ?? {};
  return readdirSync(DIR)
    .filter((x) => x.endsWith(".csv") && x !== "customers.csv" && readFileSync(`${DIR}/${x}`, "utf8").startsWith("domain"))
    .map((x) => x.slice(0, -4))
    .filter((x) => !left[x])
    .sort();
}
