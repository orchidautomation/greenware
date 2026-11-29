// Clarify round 2: follow up on the person's ICP answer (Q1) when they wrote one; otherwise ask nothing new.
import { readFileSync, writeFileSync } from "node:fs";

const q = JSON.parse(readFileSync("questions.json", "utf8"));
q.round = 2;
const icp = q.questions.find((x: { id: string }) => x.id === "Q1");
if (icp?.answeredBy === "human") {
  q.questions.push({
    id: "Q11",
    question: `You set the ICP filters to "${icp.answer}". Do the seed accounts have to pass them too?`,
    why: "Filtering the seeds changes the source query.",
    default: "No, filter only the lookalikes",
    source: "human",
    priority: "P0",
    status: "open",
  });
}
writeFileSync("questions.json", JSON.stringify(q, null, 2));
