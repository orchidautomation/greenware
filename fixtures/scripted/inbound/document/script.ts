import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseRef } from "../../../../src/core/play.ts";

const { client } = parseRef(process.env.GW_PLAY ?? "");
const { workflowId: wf } = JSON.parse(readFileSync("published.json", "utf8")) as { workflowId: string };
mkdirSync("deliverables/briefs", { recursive: true });
writeFileSync("deliverables/README.md", `# Inbound demo requests

## What it does
Every demo request becomes one Salesforce Task for the person who should call, with the reason it went to them.

## How it works
Form webhook → normalize → company lookup → customer check → suppression → owner → Task. A request nobody can place goes to the fallback owner. See \`workflow.mmd\`.

## Cost
Enrichment runs at most once per request, and only when the company's record lacks the fit data.

## Runbook
Watch runs with \`gw clay --client ${client} workflows runs list ${wf}\`. If Tasks stop, check the Salesforce connection first. To pause, unpublish the workflow in Clay.<still-live>

Columns of \`deliverables/results.csv\`: \`case_id\`, \`email\`, \`domain\`, \`route\`, \`reason\`, \`owner_id\`, \`fit_note\`, \`task_status\`, \`task_id\`.

## How to change it
A new play never replaces this workflow: it builds a second one and cannot edit this one, and Greenware has no unpublish command. Until a person unpublishes this workflow in Clay, both run on the same trigger. Steps: (1) start the change with \`gw idea ${client} "change ${wf} to …"\`; (2) at the new play's Gate B, unpublish this workflow in Clay, then approve (or approve with \`--ack-live ${wf}\` to keep both live on purpose); (3) check \`gw clay --client ${client} workflows get ${wf}\` shows \`publishedSnapshotId\` null.
`);
if (existsSync("workflow.mmd")) writeFileSync("deliverables/workflow.mmd", readFileSync("workflow.mmd", "utf8"));

const DRAWING = "```text\n Demo form ──▶ Who owns this company? ──▶ One Salesforce Task\n                      │\n                      ▼\n        Nobody known ──▶ fallback owner\n```";
const brief = (name: string, title: string, sections: Record<string, string>) =>
  writeFileSync(`deliverables/briefs/${name}.md`, `# Inbound demo requests: ${title}\n\n${DRAWING}\n\n${Object.entries(sections).map(([h, body]) => `## ${h}\n${body}\n`).join("\n")}`);
brief("decision-maker", "for the decision maker", {
  "The outcome": "Every demo request reaches the right person within minutes, with the reason it went to them.",
  "Who benefits": "Sales answers new requests sooner, and customers go to their CSM instead of a sales rep.",
  Cost: "What a request costs was measured in the tests: the figures are in the operations notes. Looking up a company we know little about costs the most.",
  "Risks and safeguards": "- A request nobody can place goes to a named fallback owner, never to nobody.\n- Partners and competitors get no Task.",
  "What changes for the team": "Requests arrive as Salesforce Tasks instead of in a shared inbox.",
  "How we'll measure success": "At least 95% of past requests with a known owner get that owner, within 5 minutes.",
});
brief("reps", "for reps", {
  "What lands in your queue": "One Salesforce Task per demo request at a company you own, with the person's details and why it came to you.",
  "What you do with it": "Call or write to the person, then close the Task.",
  Example: "\"Demo request: Example Co\", from Dana Reyes, account owner, fit: unknown.",
  "Never do": "- Hand a request on without changing the Task's owner.",
  "Who to ask": "Your RevOps lead, who runs Greenware for the team.",
});
brief("crm-admin", "for the CRM admin", {
  "Objects and fields": "| Field | Type | Why |\n|---|---|---|\n| `OwnerId` | lookup | The person the request goes to |\n| `WhatId` | lookup | The company's Account, or Unmatched inbound |\n| `Subject` | text | The company that asked |\n| `Description` | text | The person's details and the reason |",
  "Created vs updated": "Creates one Task per request. It updates nothing.",
  "Sync direction and frequency": "One way, from Clay to Salesforce, each time the form is sent.",
  "Permissions needed": "The Salesforce connection in Clay must be allowed to create Tasks.",
  "Pause or roll back": `Unpublish workflow \`${wf}\` in Clay. Earlier versions: \`gw clay --client ${client} workflows snapshots list ${wf}\`.`,
  "Data retention": "Tasks stay in Salesforce until someone deletes them. Run history stays in Clay.",
});
