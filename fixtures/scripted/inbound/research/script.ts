import { writeFileSync } from "node:fs";
import { citeAnswersInRequirements } from "../../cite-answers.ts";
import { fromSample } from "../sample.ts";

fromSample("research.md", "requirements.json");
// For a client whose saved audiences are on file, Research also says which one each role runs on. A form needs none.
writeFileSync("audiences.json", JSON.stringify({ roles: [{ role: "source", entityType: "companies", notApplicable: "The play starts from a form webhook, one submission per run, not from a saved audience." }] }, null, 2));
citeAnswersInRequirements();
