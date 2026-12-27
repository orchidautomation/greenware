// The lookalikes questions. Once the reading is corrected, Q1 and Q2 ask about the emails and the old Q1 is Q3.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const file = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "lookalikes", "clarify", "questions.json"), "utf8"));
if (existsSync("feedback") && readdirSync("feedback").length) {
  const [filters, , ...rest] = file.questions;
  const ask = (id: string, question: string, why: string, fallback: string) => ({ id, question, why, default: fallback, source: "human", priority: "P0", status: "open", unknowns: ["U3"] });
  file.questions = [
    ask("Q1", "Which contacts must never be emailed?", "An email can't be taken back.", "Current customers and open opportunities"),
    ask("Q2", "May the play email people without an AE's approval?", "Decides whether a person sees each email first.", "No, an AE approves each one"),
    { ...filters, id: "Q3" },
    ...rest.map((q: { id: string }, i: number) => ({ ...q, id: `Q${i + 4}` })),
  ];
}
writeFileSync("questions.json", `${JSON.stringify(file, null, 2)}\n`);
