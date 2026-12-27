import { citeAnswersInRequirements } from "../../cite-answers.ts";
import { fromSample } from "../sample.ts";

fromSample("research.md", "requirements.json");
citeAnswersInRequirements();
