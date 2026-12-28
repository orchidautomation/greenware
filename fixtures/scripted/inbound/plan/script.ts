// The sample's plan, with what a person still owes as today's rules ask: due before go-live, the two ids as settings, and nothing to give back for the rest.
import { writeFileSync } from "node:fs";
import { citeAnswersInPlan } from "../../cite-answers.ts";
import { change, fromSample, sampleText } from "../sample.ts";

fromSample("golive.md", "workflow.mmd");
/** As an older Greenware planned it: the release value comes from the payload step, which does much more. */
const older = process.env.GW_INBOUND_PLAN === "older";

let plan = sampleText("plan.md");
plan = change(plan,
  "4. Code: Routing settings; no inputs; outputs: `$.fallback_owner_id`, `$.unmatched_account_id`, `$.task_release` (always `live`). It only returns these three fixed values, and they are kept nowhere else.",
  `4. Code: [GREENWARE] settings; no inputs; outputs: \`$.fallback_owner_id\`, \`$.unmatched_account_id\`, and the reason each is empty.${older ? "" : "\n24. Code: Routing settings; no inputs; outputs: `$.task_release` (always `live`). It only returns this fixed value."}
25. Conditional (rules): Ids supplied?; inputs: \`$.fallback_owner_id_missing\`, \`$.unmatched_account_id_missing\`. Both empty → ${older ? "Work email?" : "Routing settings"}; default → Hold for ids.
26. Code: Hold for ids; inputs: the two reasons; outputs: \`$.route\` (\`held\`), \`$.reason\`.`);
plan = change(plan, "| Routing settings | code | Work email? |", [
  "| [GREENWARE] settings | code | Ids supplied? |",
  `| Ids supplied? | conditional | ${older ? "Work email?" : "Routing settings"}, Hold for ids |`,
  ...(older ? [] : ["| Routing settings | code | Work email? |"]),
  "| Hold for ids | code | [GREENWARE] result |",
].join("\n"));
plan = change(plan, "| Normalize submission | code | Routing settings |", "| Normalize submission | code | [GREENWARE] settings |");
// The action the sample names is gone from Clay's catalog: a Task is one kind of object now.
plan = change(plan, "Create Salesforce Task, `pkg_salesforce/create-task`", "Create Salesforce Task, `create-object` with object type `Task`");
if (older) {
  plan = change(plan, "`$.reason`, `$.fit_note`. Errors if", "`$.reason`, `$.fit_note`, `$.task_release` (always `live`). Errors if");
  plan = change(plan, "`$.task_release` from Routing settings", "`$.task_release` from Build Task payload");
}
// The sample is from before a plan said who gets what: only the Task leaves Clay.
plan = change(plan, "| Node | Type | Goes to |\n|---|---|---|", "| Node | Type | Goes to | Who gets it |\n|---|---|---|---|");
plan = plan.replace(/^(\| (.+) \| (trigger|code|conditional|tool) \| .+ \|)$/gm, (_, row: string, name: string, type: string) => `${row} ${type !== "tool" ? "—" : name === "Create Salesforce Task" ? "a system: Salesforce" : "nobody"} |`);
writeFileSync("plan.md", plan);
citeAnswersInPlan();

const setting = (name: string, where: string) => ({ setting: { name, where, kind: "id" } });
const settings: Record<string, object> = {
  "routing.fallback_owner": setting("fallback_owner_id", "Salesforce > Setup > Users > the person's page, the 18 characters in its URL"),
  "salesforce.unmatched_account": setting("unmatched_account_id", "Salesforce > Accounts > Unmatched inbound, the 18 characters in its URL"),
};
const prereqs = JSON.parse(sampleText("prereqs.json")) as { external: { key: string; neededBy: string }[] };
const person = { first_name: "Dana", last_name: "Reyes", company_name: "Example Co" };
const row = (id: string, asserts: string[], email: string, expect: string, holds?: string) => ({ id, asserts, trigger: "past-submissions", inputs: { case_id: id, email, ...person }, expect, ...(holds ? { holds } : {}) });
writeFileSync("prereqs.json", JSON.stringify({
  ...prereqs,
  // Test rows are Greenware's to write.
  external: prereqs.external.filter((x) => x.key !== "test.submissions").map((x) => ({ ...x, ...(x.neededBy === "build" ? { neededBy: "launch" } : {}), ...(settings[x.key] ?? { brings: "nothing" }) })),
  testCases: [
    row("no-email", ["A3"], "", "goes to the fallback owner"),
    row("unknown-domain", ["A2", "A3", "A6"], "dana@unknown.example", "goes to the fallback owner"),
    row("no-owner-id", ["A3"], "dana@unknown.example", "is held until the fallback owner is known", "fallback_owner_id"),
    row("no-account-id", ["A3"], "dana@unknown.example", "is held until the account is known", "unmatched_account_id"),
  ],
}, null, 2));
