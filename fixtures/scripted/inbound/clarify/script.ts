import { writeFileSync } from "node:fs";
import { sampleText } from "../sample.ts";

// Asked again: the sample's file already holds the defaults that were taken.
const file = JSON.parse(sampleText("questions.json")) as { questions: Record<string, unknown>[] };
writeFileSync("questions.json", JSON.stringify({ ...file, questions: file.questions.map((q) => {
  if (q.source !== "human") return q;
  const { answer: _, answeredBy: __, ...asked } = q;
  return { ...asked, status: "open" };
}) }, null, 2));
