import { writeFileSync } from "node:fs";
import { fromSample, sampleText } from "../sample.ts";

fromSample("breakdown.json");
const b = JSON.parse(sampleText("breakdown.json")) as { job: string; trigger: string; destinations: string[]; unknowns: string[] };
const list = (all: string[]) => all.map((x) => `- ${x}`).join("\n");
writeFileSync("breakdown.md", `# Breakdown

## Job
${b.job}

## Trigger
${b.trigger}

## Inputs
Email, first name, last name and company name from the form, and the company's record in Clay Audiences.

## Decisions
- Is the company a customer, a partner or a competitor? (rule)
- Who owns it? (rule: open opportunity, then account owner, then a fallback owner)

## Outputs
One Salesforce Task per request, with the reason it went to that person.

## Destinations
${list(b.destinations)}

## Unknowns
${list(b.unknowns.map((x, i) => `U${i + 1}: ${x}`))}

## Blueprint match
\`inbound-routing\` (high).
`);
