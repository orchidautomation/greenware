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
  let spec = readFileSync("spec.md", "utf8");
  for (const x of humanAnswers()) {
    if (new RegExp(`\\b${x.id}\\b`).test(spec.split(/^## Assumptions\s*$/m)[1] ?? "")) continue;
    spec = `${spec.trimEnd()}\n- ${x.id}, the person's answer: ${x.answer}\n`;
  }
  writeFileSync("spec.md", spec);
}
