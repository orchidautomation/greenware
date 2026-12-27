import { citeAnswersInSpec } from "../../cite-answers.ts";
import { fromSample } from "../sample.ts";

fromSample("spec.md", "contract.json");
citeAnswersInSpec();
