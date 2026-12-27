// The saved opt-out lists the scripted plan and build apply besides customers: the lists of companies. The rows here are
// companies, so a list of people's emails has nothing to look up: the plan says so, and the person decides at Gate A.
import { existsSync, readdirSync, readFileSync } from "node:fs";

const DIR = ".greenware/context/client/suppression";

const saved = (of: "domain" | "email"): string[] => {
  if (!existsSync(DIR)) return [];
  const left = (JSON.parse(readFileSync("state.json", "utf8")) as { withoutLists?: Record<string, unknown> }).withoutLists ?? {};
  return readdirSync(DIR)
    .filter((x) => x.endsWith(".csv") && x !== "customers.csv" && readFileSync(`${DIR}/${x}`, "utf8").startsWith(of))
    .map((x) => x.slice(0, -4))
    .filter((x) => !left[x])
    .sort();
};

export const otherLists = () => saved("domain");
export const emailLists = () => saved("email");
