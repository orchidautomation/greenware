// What a stage agent does with the person's answers, for the scripted fixtures: every question the person answered is
// carried by a requirement (research) and cited in the spec's Assumptions (spec). Run from the play folder.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

type Question = { id: string; question: string; answer?: string; answeredBy?: string; status: string };

function humanAnswers(): Question[] {
  if (!existsSync("questions.json")) return [];
  return (JSON.parse(readFileSync("questions.json", "utf8")).questions as Question[]).filter((x) => x.status === "answered" && x.answeredBy === "human");
}

export function citeAnswersInRequirements(): void {
  const file = JSON.parse(readFileSync("requirements.json", "utf8"));
  for (const x of humanAnswers()) {
    if (file.requirements.some((r: { questions?: string[] }) => r.questions?.includes(x.id))) continue;
    file.requirements.push({ key: `answers.${x.id.toLowerCase()}`, decisions: ["D1"], need: x.question, status: "inferred", answer: x.answer, source: "client", evidence: `questions.json ${x.id}`, questions: [x.id] });
  }
  writeFileSync("requirements.json", JSON.stringify(file, null, 2) + "\n");
}

export function citeAnswersInSpec(): void {
  const lines = readFileSync("spec.md", "utf8").split("\n");
  const at = lines.findIndex((l) => l.trim() === "## Assumptions");
  if (at < 0) return;
  const next = lines.findIndex((l, i) => i > at && /^## /.test(l));
  const end = next < 0 ? lines.length : next;
  const added = humanAnswers()
    .filter((x) => !new RegExp(`\\b${x.id}\\b`).test(lines.slice(at, end).join("\n")))
    .map((x) => `- ${x.id}, the person's answer: ${x.answer}`);
  lines.splice(end, 0, ...added, ...(next < 0 || !added.length ? [] : [""]));
  writeFileSync("spec.md", lines.join("\n"));
  citeAnswersInContract();
}

/**
 * Every answer the person gave is tested by a contract assertion (ORCHID-241). The recorded contracts predate the
 * answers, so each unbound one is bound to the first assertion whose statement names it, else the first assertion.
 */
export function citeAnswersInContract(): void {
  if (!existsSync("contract.json")) return;
  const contract = JSON.parse(readFileSync("contract.json", "utf8")) as { assertions: { id: string; statement: string; answers?: string[] }[] };
  for (const x of humanAnswers()) {
    if (contract.assertions.some((a) => a.answers?.includes(x.id))) continue;
    const a = contract.assertions.find((y) => x.answer && y.statement.includes(x.answer)) ?? contract.assertions[0]!;
    a.answers = [...(a.answers ?? []), x.id];
  }
  writeFileSync("contract.json", JSON.stringify(contract, null, 2) + "\n");
}

/** Plan cites each answer the person gave where it applies it (ORCHID-297); the recorded plans predate the answers. */
export function citeAnswersInPlan(): void {
  const plan = readFileSync("plan.md", "utf8");
  const added = humanAnswers()
    .filter((x) => !new RegExp(`\\b${x.id}\\b`).test(plan))
    .map((x) => `- ${x.id}, the person's answer, applied as given: ${x.answer}`);
  if (added.length) writeFileSync("plan.md", `${plan.trimEnd()}\n\n## Your answers\n${added.join("\n")}\n`);
}
