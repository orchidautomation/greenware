import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-438 / GitHub #201: an assertion that needs a capability its node type cannot provide, and a
// cross-node output path no test would have exercised, fail at Spec/Plan instead of after spend.

let t: TempFactory;
afterEach(() => t?.cleanup());

const clientDir = (dir: string) => join(dir, ".greenware", "context", "client");
const lookalikePlan = () => readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8");
const lookalikeContract = () => JSON.parse(readFileSync(join(SCRIPTED_DIR, "lookalikes", "spec", "contract.json"), "utf8")) as {
  assertions: Array<Record<string, string>>;
};
const CATALOG = { functions: [{ id: "t_suppress", name: "suppression_check", kind: "table_function", inputs: ["domain"], outputs: ["suppressed"] }] };

/** A play folder at Plan: the lookalikes plan and prereqs, with the given plan text, contract and catalog. */
function planPlay(opts: { plan?: string; contract?: unknown; catalog?: unknown } = {}) {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  mkdirSync(clientDir(dir), { recursive: true });
  writeFileSync(join(dir, "plan.md"), opts.plan ?? lookalikePlan());
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "prereqs.json"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "prereqs.json")));
  writeFileSync(join(dir, "contract.json"), JSON.stringify(opts.contract ?? lookalikeContract()));
  if (opts.catalog) writeFileSync(join(clientDir(dir), "functions.json"), JSON.stringify(opts.catalog));
  return { dir, errors: () => validateStage("plan", dir, t.f.config) };
}

/** The fixture contract with one assertion replaced. */
function contractWith(id: string, patch: Record<string, string>) {
  const contract = lookalikeContract();
  const assertion = contract.assertions.find((a) => a.id === id);
  if (!assertion) throw new Error(`no ${id}`);
  Object.assign(assertion, patch);
  return contract;
}

test("a contract assertion needing the Clay run id fails at Plan when its pathNode is a code node", () => {
  const plan = lookalikePlan().replace("9. Code: review card.", "9. Code: ledger receipt.");
  const { errors } = planPlay({
    plan,
    contract: contractWith("A4", { pathNode: "ledger receipt", statement: "cap:run_id: the ledger receipt records the Clay run id" }),
  });
  const message = errors().join("\n");
  expect(message).toContain("contract.json: A4 needs capability run_id at node 9");
  expect(message).toContain('("Code: ledger receipt.", code)');
  expect(message).toContain("the code node cannot provide it");
  expect(message).toContain("no workflow node receives the Clay run id");
  expect(message).toContain("A code node exposes only get_input and transition_to");
  expect(message).toContain("read the run id from the CLI receipt");
});

test("the same capability is allowed at a node type that provides it, and a code node cannot reach the network", () => {
  const buyers = "Find buyers by persona (max 3)"; // the name the plan's Graph table gives the node
  const tool = planPlay({
    plan: lookalikePlan().replace("find contacts by persona, max 3.", `${buyers}.`),
    contract: contractWith("A4", { pathNode: buyers, statement: "cap:network: the contact lookup reaches the provider over the network" }),
  });
  expect(tool.errors()).toEqual([]);

  t?.cleanup();
  const plan = lookalikePlan().replace("9. Code: review card.", "9. Code: fetch provider page.");
  const code = planPlay({
    plan,
    contract: contractWith("A4", { pathNode: "fetch provider page", statement: "cap:network: the code node fetches the provider page" }),
  });
  const message = code.errors().join("\n");
  expect(message).toContain("contract.json: A4 needs capability network at node 9");
  expect(message).toContain("the code node cannot provide it");
  expect(message).toContain("only a tool, agent or workflow-function-call node can make a network request");
  expect(message).toContain("Point pathNode at a tool, agent or workflow-function-call node");
});

test("the capability explanation names the actual node kind, so a conditional is not told about code", () => {
  const conditional = planPlay({
    contract: contractWith("A4", { pathNode: "hard ICP filters", statement: "cap:network: the conditional fetches the provider" }),
  });
  const message = conditional.errors().join("\n");
  expect(message).toContain('("Conditional (rules): hard ICP filters. Default route');
  expect(message).toContain(", conditional)");
  expect(message).toContain("the conditional node cannot provide it");
  expect(message).toContain("only a tool, agent or workflow-function-call node can make a network request");
  expect(message).not.toContain("code node");

  t?.cleanup();
  const tool = planPlay({
    contract: contractWith("A4", { pathNode: "find contacts", statement: "cap:run_id: the tool node records the run id" }),
  });
  const toolMessage = tool.errors().join("\n");
  expect(toolMessage).toContain('("Tool (clay_action): find contacts');
  expect(toolMessage).toContain(", tool)");
  expect(toolMessage).toContain("the tool node cannot provide it");
  expect(toolMessage).toContain("no workflow node receives the Clay run id");
  expect(toolMessage).not.toContain("code node");
});

test("an unknown capability tag is a Spec error that lists the known ids", () => {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "spec.md"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "spec", "spec.md")));
  writeFileSync(join(dir, "contract.json"), JSON.stringify(contractWith("A4", { statement: "cap:telepathy: the node reads the operator's mind" })));
  const message = validateStage("spec", dir, t.f.config).join("\n");
  expect(message).toContain("contract.json: A4 starts with cap:telepathy, which isn't a capability Greenware can check");
  expect(message).toContain("known: run_id, network, filesystem, table_write");
});

test("a function call that declares its published output under the wrong path fails, naming the node", () => {
  const plan = lookalikePlan().replace("4. Tool (clay_function): suppression_check. [verified]", "4. Tool (clay_function): suppression_check; outputs: `$.suppressed`. [verified]");
  const { errors } = planPlay({ plan, catalog: CATALOG });
  const message = errors().join("\n");
  expect(message).toContain("plan.md: node 4 calls t_suppress, whose published outputs are $.result.suppressed");
  expect(message).toContain("it declares $.suppressed");
  expect(message).toContain("publishes its outputs under $.result");
});

test("a downstream node that reads a function's output as $.<name> fails, naming the reader and the producer", () => {
  const plan = lookalikePlan().replace("5. Conditional (rules): hard ICP filters.", "5. Conditional (rules): drop when `$.suppressed` is true.");
  const { errors } = planPlay({ plan, catalog: CATALOG });
  const message = errors().join("\n");
  expect(message).toContain("plan.md: node 5 reads $.suppressed");
  expect(message).toContain("node 4 calls t_suppress, which publishes $.result.suppressed; use $.result.suppressed");
});

test("the correct $.result path passes, and a plain trigger field is not mistaken for a node output", () => {
  const plan = lookalikePlan()
    .replace("4. Tool (clay_function): suppression_check. [verified]", "4. Tool (clay_function): suppression_check; inputs: `$.domain`. [verified]")
    .replace("5. Conditional (rules): hard ICP filters.", "5. Conditional (rules): drop when `$.result.suppressed` is true.");
  const { errors } = planPlay({ plan, catalog: CATALOG });
  expect(errors()).toEqual([]);
});

test("an output produced only by a later node fails: the producer must come before the reader", () => {
  const plan = lookalikePlan()
    .replace("4. Tool (clay_function): suppression_check. [verified]", "4. Conditional (rules): drop when inputs: `$.result.suppressed` is true.")
    .replace("5. Conditional (rules): hard ICP filters.", "5. Code: placeholder.")
    .replace("6. Code: fit score (formula over firmographics).", "6. Tool (clay_function): suppression_check. [verified]");
  const { errors } = planPlay({ plan, catalog: CATALOG });
  const message = errors().join("\n");
  expect(message).toContain("plan.md: node 4 reads $.result.suppressed");
  expect(message).toContain("the only node that produces it is node 6");
  expect(message).toContain("a producer must come before the node that reads it");
});

test("a $.result path no earlier node produces fails and says where to declare it", () => {
  const plan = lookalikePlan().replace("5. Conditional (rules): hard ICP filters.", "5. Conditional (rules): drop when `$.result.missing` is true.");
  const { errors } = planPlay({ plan });
  const message = errors().join("\n");
  expect(message).toContain("plan.md: node 5 reads $.result.missing, but no earlier node produces it");
  expect(message).toContain("`outputs: $.result.missing`");
});

test("a plan and contract with no capability tags and no paths are unchanged", () => {
  const { errors } = planPlay({ catalog: CATALOG });
  expect(errors()).toEqual([]);
});

// ORCHID-563: a client function named like its own output ("Work Email" → `Work Email`). Only the node that
// calls the function is held to its published outputs; nodes that read `$.result.Work Email` are readers.
const WORK_EMAIL = { functions: [{ id: "t_0tp89cr4oaNAmmWZmb8", name: "Work Email", kind: "workflow", inputs: ["domain"], outputs: ["Work Email"] }] };

function workEmailPlan(caller: string, ...readers: Array<[string, string]>) {
  let plan = lookalikePlan().replace("4. Tool (clay_function): suppression_check. [verified]", caller);
  for (const [from, to] of readers) plan = plan.replace(from, to);
  return plan;
}

test("a Code node reading $.result.<Function Name> after the call is a reader, not a call", () => {
  const plan = workEmailPlan(
    "4. Tool (clay_function): Work Email `t_0tp89cr4oaNAmmWZmb8`; inputs: `$.domain`; outputs: `$.result.Work Email`. [verified]",
    ["6. Code: fit score (formula over firmographics).", "6. Code: QA gate on the Work Email; inputs: `$.result.Work Email`; outputs: `$.qa_status`."],
    ["8. Tool (clay_action): find contacts by persona, max 3. [to verify]", "8. Tool (clay_action): push the Work Email to the CRM; inputs: `$.result.Work Email`, `$.qa_status`; outputs: `$.crm_id`."],
  );
  const { errors } = planPlay({ plan, catalog: WORK_EMAIL });
  expect(errors().filter((e) => e.includes(" calls "))).toEqual([]);
});

test("with no id cited, a name match inside a backticked $.result path is still only a read", () => {
  const plan = workEmailPlan(
    "4. Tool (clay_function): Work Email. [verified]",
    ["8. Tool (clay_action): find contacts by persona, max 3. [to verify]", "8. Tool (clay_action): find contacts; inputs: `$.result.Work Email`; outputs: `$.contacts`."],
  );
  const { errors } = planPlay({ plan, catalog: WORK_EMAIL });
  expect(errors().filter((e) => e.includes(" calls "))).toEqual([]);
});

test("the node that really calls a function named like its output is still held to $.result", () => {
  const plan = workEmailPlan("4. Tool (clay_function): Work Email `t_0tp89cr4oaNAmmWZmb8`; outputs: `$.qa_status`. [verified]");
  const { errors } = planPlay({ plan, catalog: WORK_EMAIL });
  expect(errors().join("\n")).toContain(
    "plan.md: node 4 calls t_0tp89cr4oaNAmmWZmb8, whose published outputs are $.result.Work Email; it declares $.qa_status",
  );
});

test("a step that cites its function's id is not read as calling another function whose name is one of its inputs (GitHub #459)", () => {
  const catalog = {
    functions: [
      { id: "wf_abc123def456", name: "Company Status", kind: "workflow", inputs: ["Company Domain"], outputs: ["Company Status"] },
      { id: "t_company_domain", name: "Company Domain", kind: "table_function", inputs: ["domain"], outputs: ["Domain"] },
    ],
  };
  const caller = "4. Workflow function (subworkflow_call): Company, `wf_abc123def456`; `Salesforce Account ID` and `Company Domain`; inputs: `$.id`; outputs: `$.result.Company Status`. [verified]";
  const { errors } = planPlay({ plan: workEmailPlan(caller), catalog });
  expect(errors().filter((e) => e.includes(" calls "))).toEqual([]);
  // A Tool step that cites an id reads the same way.
  const tool = planPlay({
    plan: workEmailPlan("4. Tool (clay_function): Company Status `wf_abc123def456`; inputs: `$.id`, `Company Domain`; outputs: `$.result.Company Status`. [verified]"),
    catalog,
  });
  expect(tool.errors().filter((e) => e.includes(" calls "))).toEqual([]);
});

test("Plan refuses an opt-out list step that reads a field no earlier node gives, and names the ones they do (ORCHID-762)", () => {
  const plan = readFileSync(join(SCRIPTED_DIR, "no-audiences", "plan", "plan.md"), "utf8");
  const step = "verbatim; inputs: `$.domain`;";
  const errors = (text: string) => {
    t?.cleanup();
    return planPlay({ plan: text }).errors().filter((e) => e.includes("opt-out list step"));
  };
  expect(plan).toContain(step);
  expect(errors(plan)).toEqual([]);
  expect(errors(plan.replace(step, "verbatim; inputs: `$.work_email`;"))).toEqual([
    "plan.md: node 4, an opt-out list step, reads $.work_email, and no earlier node gives that, so it would clear nobody. The earlier nodes give $.domain, $.owner, $.result.companies. Point it at one of them, or add $.work_email under the `outputs:` of the node that gives it. If no row of this play has one, take the step and its rule out and write under \"## Graph\": Nothing to look up for the opt-out list customers: <why no row has one>",
  ]);
  // A later node that gives it is too late.
  expect(errors(plan.replace(step, "verbatim; inputs: `$.work_email`;").replace("6. Code: fit score (formula over firmographics).", "6. Code: fit score; outputs: `$.work_email`."))).toHaveLength(1);
});
