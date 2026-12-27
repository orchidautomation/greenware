#!/usr/bin/env bun
// A stand-in for the live Clay CLI, for scripts/release-checks.ts. It keeps one small workspace in $CLAY_CONFIG_HOME/fake.json
// and answers in the shapes Clay CLI 1.39's help gives. `is` in that file says how this Clay behaves:
//   hold: every run, publish, resume and delete is held for approval     nullSource: a held step test shows sourceRunId: null
//   lateGoesLive: approving a publish publishes the draft as it is then   dropMs: a saved date loses its milliseconds
//   blanksEmpty: NOT IN over blank IDs answers nothing                    acceptsBroken: a draft nothing starts can be published
//   notAdmin: nobody may delete a workflow
//   others: how many workflows of somebody else are there                  priceless: an estimate can't be given
//   codeCost: what each code step is priced at and charges                 chargesMore: what a run charges on top of its price
//   codeAt: where a snapshot keeps a step's code ("nowhere": it doesn't)   hidesTests: step tests aren't on the run list
//   repeatGives: "empty" hands a failed item on as null, "failed" fails the whole Repeat; without it the item is left out
//   blanks: whether != on a text field counts a record whose field is blank, where that isn't what simulated Clay does: { "!=" }
//   yesNo: how many more or fewer a filter on a yes/no field counts than it does in live Clay: { "= false": -2 }
//   flags: the yes/no fields of companies and how many are no, or not filled in ({ audf_vip1: 7 })          refuses: parts of queries it doesn't take, with | between     moving: a record is added at each count
//   select: a select field, with up to three at one value and the rest at another: { blank, refuses: operators it doesn't take, noValues, skips: NotEqual leaves blanks out, odd: NotEmpty counts all, noCount: an operator answered without one,
//     values: how many it has (2), notNull and isNull: what NotEqual null and Equal null do, "refused", "everyone" or "nobody", pair: "refused" or "odd" when two conditions come at once }
//     first: its first value, noRecord: no record is found by it,
//     deaf: so many of its first values that Equal counts nobody by, keepsAll: NotEqual with a value leaves nobody out. Without it there is one with 6 blanks; null for none
//   tier: how many companies have no tier                                  listFails: list-values fails with this exit
//   change: { at, add, toNo, toOther, times }: just before a read with that word (the first ones, or so many), so many records are added, or go from yes to no, or to another select value
//   blanksLeftOut: `not_in` doesn't count a record whose field is blank
//   ownerOn: "companies" when the owner's ID is a field of companies and not of deals, "nowhere" when it is on neither
//   agents: the Claygents, and which of them have a tool: [false, true], "strange" with a tool gw doesn't know, or "gone" or "busy" for one Clay lists but doesn't find, or gives no answer about     dates: how many companies hold each date field: { audf_old: 0 }
//   users: whom Clay links each of its users to: [[], [{ source, externalId }]], or "gone" for one it lists but doesn't find
//   functions: the list of functions, where it isn't one of a workflow and one of a table
//   whoami: { exit, times, after }: whoami fails so often with this exit, once there were so many calls
//   noSalesforce: none is connected
//   countCost: what one count by a query takes off the balance               balanceIs: the balance it answers with, whatever was spent
//   drift: { data, action, after }: what each reading of the balance finds gone, whoever spent it, once a command with that word came
//   topUp: credits that come in with the first query                         killed: the command with this word kills the script that sent it
//   moveAfter: after this many calls the login opens another workspace     queryCost: what one Salesforce query takes off the balance, and says it cost
//   silentCost: a query's answer doesn't say what it cost
// What goes wrong:
//   create: how the first create goes wrong though it worked: "exit 1", "exit 5", "cut" (Ctrl-C). It didn't work: "held", "lost"
//   elsewhere: the action somebody approves in Clay itself, the moment it is held
//   listedMs: that workflow is on the list only after this long           role: the login's role
//   loginEnds: after this many calls, or a command with this word, the login is over                     budgetsFail: the code the budget list fails with
//   lateCost: { ms, credits }: what a run costs shows this long after it, or with { after } once a command with that word came
//   neverEnds: runs stay running
//   publishAnswer: { status, code } of an approved publish                 callsValid: Clay calls every draft valid
//   request: how a held test's request shows less or more: "no rows", "no input", "strange key", "other step", "odd action"
//   http: { draft, paused, live }: the webhook's own answers, which then start nothing
//   runLateMs: { <row>: ms }: that post's run is listed late               resumeRuns: resuming runs what was posted while paused
//   noSteps: the posts whose run shows no steps                             blankMs: { <row>: ms }: that post's run shows blank steps at first
//   lostRun: the test run of a row starts nothing, and its answer is lost  approveFails: approving a publish does nothing, with exit 1
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv[2] === "--version" && process.env.FAKE_CLAY_SLOW) Bun.sleepSync(Number(process.env.FAKE_CLAY_SLOW));
if (process.argv[2] === "--version") (console.log("1.39.0"), process.exit(0));
const path = join(process.env.CLAY_CONFIG_HOME!, "fake.json");
// gw asks several things at once: one call at a time reads the state, changes it and writes it back, and whoever only
// looks at the file never sees half of it.
const lock = `${path}.lock`;
for (const until = Date.now() + 30_000; ; Bun.sleepSync(5)) {
  try {
    closeSync(openSync(lock, "wx"));
    break;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() > until) throw e;
  }
}
let held = true;
const release = () => {
  if (held) rmSync(lock, { force: true });
  held = false;
};
process.on("exit", release);
const s = JSON.parse(readFileSync(path, "utf8"));
const args = process.argv.slice(2);
s.calls.push(args);
// What a gw command of B9 asks for itself: the script starts gw with GW_HOME set, and Clay without.
if (process.env.GW_HOME) (s.byGw ??= []).push(JSON.stringify(args));
const save = () => {
  writeFileSync(`${path}.${process.pid}`, JSON.stringify(s));
  renameSync(`${path}.${process.pid}`, path);
  release();
};
const ok = (v: unknown): never => (save(), process.stdout.write(`${JSON.stringify(v)}\n`), process.exit(0));
const fail = (exit: number, code: string, message: string, details?: unknown): never => (save(), process.stderr.write(`${JSON.stringify({ error: { code, message, details } })}\n`), process.exit(exit));
const flag = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1]! : undefined);
const id = (p: string) => `${p}_live${++s.seq}x9`;
const input = () => JSON.parse(flag("--input") ?? "{}");
const copy = <T>(v: T): T => structuredClone(v);

const wf = (x: string) => s.workflows.find((w: any) => w.id === x) ?? fail(6, "not_found", `No workflow ${x}`);
const trigger = (x: string) => s.workflows.flatMap((w: any) => w.triggers).find((t: any) => t.id === x) ?? fail(6, "not_found", `No trigger ${x}`);
const hold = (action: string, workflowId: string, inner: object, then: string[], draft?: unknown): never => {
  const step = action === "workflows.nodes.test";
  const shows: any = { "no rows": step ? inner : { triggerId: "trg_1a2b3" }, "no input": {}, "strange key": { ...inner, fromHere: true }, "other step": step ? { ...inner, nodeId: "wfn_other1" } : inner }[s.is.request as string] ?? inner;
  const r = { id: id("aar"), action: s.is.request === "odd action" && step ? "constructor" : action, input: { workflowId, input: shows }, display: null, offeredRule: { scopeType: "cli_user" }, decision: s.is.elsewhere === action ? "approved" : null, result: null, then, draft };
  s.requests.push(r);
  return fail(1, "approval_required", "Approval required for this action.", { mode: "auto", actionApprovalRequestId: r.id });
};
const priceOf = (nodes: any[]) => (s.is.codeCost ?? 0) * nodes.length;
/** Runs the few code steps the release checks write, by name: `job` is one step with its inputs, or a row for the whole draft. */
const startRun = (w: any, job: { node?: string; inputs: any }) => {
  const steps: any[] = [];
  const step = (n: any, inputs: any, out: any, error?: string) => steps.push({ stepId: id("wfrs"), nodeId: n.id, nodeName: n.name, stepType: "base", status: error ? "failed" : "completed", stepInputs: inputs, stepOutputs: error ? null : out, ...(error ? { errors: [error] } : {}) });
  const nodes = job.node ? w.nodes.filter((n: any) => n.id === job.node) : w.nodes;
  let list: any;
  for (const n of nodes) {
    if (steps.some((x) => x.status === "failed")) break;
    if (n.listMode) {
      const bad = 'ValueError: made to fail';
      list = { results: job.inputs.items.flatMap((i: string) => (i === "bad" ? (s.is.repeatGives === "empty" ? [null] : []) : [{ got: i }])) };
      step(n, { entries: job.inputs.items }, list, s.is.repeatGives === "failed" ? bad : undefined);
    } else if (list) step(n, { all: list }, { seen: JSON.stringify(list) });
    else step(n, job.inputs, { answer: "one" }, job.inputs.check === "fail" ? "ValueError: made to fail" : undefined);
  }
  w.snapshots[id("snap")] = copy(w.nodes);
  const run = { runId: id("wfr"), status: s.is.neverEnds ? "running" : steps.some((x) => x.status === "failed") ? "failed" : "completed", createdAt: new Date().toISOString(), steps, hidden: !!job.node && !!s.is.hidesTests, actionCreditsUsed: priceOf(nodes) + (s.is.chargesMore ?? 0) };
  w.runs.unshift(run);
  return { id: run.runId };
};
const publish = (w: any, nodes: any[]) => {
  if (!w.triggers.length && !s.is.acceptsBroken) return { error: { code: "validation_error", message: `Workflow "${w.name}" has no trigger; ask owner@client.example` } };
  w.publishedSnapshotId = id("snap");
  w.snapshots[w.publishedSnapshotId] = copy(nodes);
  for (const t of w.triggers) if (t.status === "draft") t.status = "live";
  return { workflow: { id: w.id, publishedSnapshotId: w.publishedSnapshotId } };
};
const setStatus = (t: any, status: string) => {
  t.status = status;
  const w = s.workflows.find((x: any) => x.triggers.includes(t));
  if (status === "live") w.runs.unshift(...(w.queued ?? []).splice(0));
};
const remove = (w: any) => (s.workflows = s.workflows.filter((x: any) => x !== w), { ok: true });

if (s.is.select === undefined) s.is.select = { blank: 6 };
const two = args.slice(0, 2).join(" ");
const three = args.slice(0, 3).join(" ");
if (args[0] === "whoami" && s.is.whoami && s.calls.length > s.is.whoami.after && (s.whoFails = (s.whoFails ?? 0) + 1) <= s.is.whoami.times) fail(s.is.whoami.exit, "unavailable", "try later", s.is.whoami.exit === 4 ? { retryAfter: 1 } : undefined);
if (args[0] === "whoami" && s.is.loginEnds && (typeof s.is.loginEnds === "number" ? s.calls.length > s.is.loginEnds : s.calls.some((c: string[]) => c.join(" ").includes(s.is.loginEnds)))) fail(3, "auth_invalid", "This login is over");
if (args[0] === "whoami") ok({ user: { id: "7", name: "Robin Quill", email: "robin@client.example", role: s.is.role ?? "workspace-admin" }, workspace: { id: s.is.moveAfter && s.calls.length > s.is.moveAfter ? "ws_other1" : s.workspace, name: "Kestrel Freight" } });
if (s.is.killed && args.join(" ").includes(s.is.killed)) process.kill(process.ppid, "SIGKILL");
if (two === "credits balance") {
  const { data = 0, action = 0, after = "" } = s.is.drift ?? {};
  if (s.calls.some((c: string[]) => c.join(" ").includes(after))) (s.balance -= data), (s.action = (s.action ?? 900) - action);
}
if (two === "credits balance") ok({ balance: s.is.balanceIs ?? s.balance, actionExecutionBalance: s.action ?? 900, user: { id: "7", name: "Robin Quill", email: "robin@client.example" } });
if (two === "budgets list" && s.is.budgetsFail) fail(1, s.is.budgetsFail, "The plan of Ptarmigan Ltd has no budgets");
if (two === "budgets list") ok({ data: [{ id: "budget_1a2b3", name: "Kestrel tests" }] });

if (two === "workflows list") ok({ data: s.workflows.filter((w: any) => !(w.listedAt > Date.now())).map(({ id, name }: any) => ({ id, name })) });
if (two === "workflows create") {
  const wrong = s.lost ? undefined : s.is.create;
  s.lost = true;
  if (wrong === "lost") fail(5, "network_error", "socket hang up");
  if (wrong === "held") {
    if (s.is.elsewhere === "workflows.create") s.workflows.push({ id: id("wf"), name: flag("--name"), publishedSnapshotId: null, triggers: [], nodes: [], rows: [], runs: [], snapshots: {} });
    hold("workflows.create", "", {}, ["nothing"]);
  }
  const w = { id: id("wf"), name: flag("--name"), publishedSnapshotId: null, triggers: [], nodes: [], rows: [], runs: [], snapshots: {} };
  s.workflows.push(w);
  if (wrong && s.is.listedMs) (w as any).listedAt = Date.now() + s.is.listedMs;
  if (wrong === "exit 1") fail(1, "server_error", "Ptarmigan Ltd's workspace is busy");
  if (wrong === "exit 5") fail(5, "network_error", "socket hang up");
  if (wrong === "cut") {
    save();
    process.kill(process.pid, "SIGINT");
    await Bun.sleep(5_000);
  }
  ok({ id: w.id, name: w.name });
}
if (two === "workflows get") { const w = wf(args[2]!); ok({ id: w.id, name: w.name, publishedSnapshotId: w.publishedSnapshotId }); }
if (two === "workflows delete") {
  const w = wf(args[2]!);
  if (s.is.notAdmin) fail(3, "auth_forbidden", "You are not a workspace admin");
  if (s.is.hold) hold("workflows.delete", w.id, {}, ["delete", w.id]);
  ok(remove(w));
}
if (two === "workflows estimate-credits") ok({ estimatedCredits: s.is.priceless ? null : { data: 0, action: priceOf(flag("--node") ? [1] : wf(args[2]!).nodes), hasFanOut: !!s.is.codeCost && wf(args[2]!).nodes.some((n: any) => n.listMode) } });
if (two === "workflows publish") {
  const w = wf(args[2]!);
  if (s.is.hold) hold("workflows.publish", w.id, { launchSequences: false }, ["publish", w.id], copy(w.nodes));
  const r: any = publish(w, w.nodes);
  if (r.error) fail(2, r.error.code, r.error.message);
  ok(r);
}
if (three === "workflows graph validate") ok({ valid: !!s.is.callsValid || wf(args[3]!).triggers.length > 0, errors: [] });
if (three === "workflows graph get") ok({ mode: "full", nodes: wf(args[3]!).nodes });
if (three === "workflows snapshots list") ok({ data: Object.keys(wf(args[3]!).snapshots).reverse().map((x) => ({ id: x })) });
if (three === "workflows snapshots get") {
  const nodes = wf(args[3]!).snapshots[args[4]!] ?? fail(6, "not_found", "No snapshot");
  const at = s.is.codeAt;
  ok({ id: args[4], nodes: at ? nodes.map(({ code, ...n }: any) => ({ ...n, ...(at === "nowhere" ? {} : { [at]: { id: "sv_1a2b", code } }) })) : nodes });
}
if (three === "workflows nodes create") { const w = wf(args[3]!); const n = { ...input(), id: id("wfn") }; w.nodes.push(n); ok({ nodeId: n.id, operation: "created" }); }
if (three === "workflows nodes update") { const n = wf(args[3]!).nodes.find((x: any) => x.id === args[4]); Object.assign(n, input()); ok({ nodeId: n.id, operation: "updated" }); }
if (three === "workflows nodes test") {
  const w = wf(args[3]!);
  if (s.is.hold) hold("workflows.nodes.test", w.id, { nodeId: args[4], inputs: JSON.parse(flag("--inputs")!), ...(s.is.nullSource ? { sourceRunId: null } : {}) }, ["run", w.id, { node: args[4], inputs: JSON.parse(flag("--inputs")!) }]);
  ok({ runId: startRun(w, { node: args[4], inputs: JSON.parse(flag("--inputs")!) }).id });
}
if (three === "workflows triggers create") {
  const w = wf(args[3]!);
  const t = { ...input(), id: id("trg"), workflowNodeId: id("wfn"), status: "draft", ...(input().triggerType === "webhook" ? { webhookUrl: `${s.server}/hook/${w.id}` } : {}) };
  w.triggers.push(t);
  ok({ resourceId: t.id, workflowNodeId: t.workflowNodeId });
}
if (three === "workflows triggers get") ok(trigger(args[3]!));
if (three === "workflows triggers list") ok({ data: wf(flag("--workflow-id")!).triggers });
if (three === "workflows triggers update") {
  const t = trigger(args[3]!);
  if (s.is.hold && input().status === "live") hold("workflows.triggers.update", s.workflows.find((w: any) => w.triggers.includes(t)).id, input(), ["live", t.id]);
  setStatus(t, input().status);
  ok({ resourceId: t.id, operation: "updated" });
}
if (three === "workflows test-data add") { const w = wf(args[3]!); w.rows.push({ id: id("wfts"), ...JSON.parse(flag("--rows")!)[0] }); ok({ data: w.rows }); }
if (three === "workflows test-data list") ok({ data: wf(args[3]!).rows });
if (three === "workflows test-data run") {
  if (s.is.lostRun) fail(5, "network_error", "socket hang up");
  const w = wf(args[3]!);
  const job = { inputs: w.rows.find((r: any) => r.id === flag("--rows")).inputs };
  if (s.is.hold) hold("workflows.test-data.run", w.id, { triggerId: flag("--trigger"), rowIds: flag("--rows")!.split(",") }, ["run", w.id, job]);
  ok({ data: [{ row: { id: flag("--rows") }, run: startRun(w, job) }] });
}
if (three === "workflows runs list") ok({ data: wf(args[3]!).runs.filter((r: any) => !r.hidden && !(r.listedAt > Date.now())).map(({ steps: _, hidden: _h, ...r }: any) => r) });
const run = (x: string) => s.workflows.flatMap((w: any) => w.runs).find((r: any) => r.runId === x) ?? fail(6, "not_found", `No run ${x}`);
if (three === "workflows runs steps") { const r = run(args[4]!); ok({ data: r.blankUntil > Date.now() ? r.steps.map((x: any) => ({ ...x, status: "pending", stepInputs: null, stepOutputs: null })) : r.steps }); }
if (three === "workflows runs get") {
  const r = run(args[3]!);
  ok({ runId: r.runId, status: r.status ?? "completed", dataCreditsUsed: 0, actionCreditsUsed: (r.actionCreditsUsed ?? 0) + (s.is.lateCost && (s.is.lateCost.after ? s.calls.some((c: string[]) => c.join(" ").includes(s.is.lateCost.after)) : Date.now() - Date.parse(r.createdAt) >= s.is.lateCost.ms) ? s.is.lateCost.credits : 0), nodes: (r.steps ?? []).map(({ stepInputs: _i, stepOutputs: _o, ...x }: any) => x) });
}

if (args[0] === "approvals") {
  const r = s.requests.find((x: any) => x.id === args[2]) ?? fail(6, "not_found", "No request");
  const { then, draft, ...shown } = r;
  if (args[1] === "get") ok(shown);
  if (args[1] === "approve" && s.is.approveFails && r.action === "workflows.publish") fail(1, "server_error", "Ptarmigan Ltd is busy");
  if (r.decision) fail(1, "conflict", "This approval request already has a decision.");
  if (args[1] === "deny") { r.decision = "denied"; ok({ ...shown, decision: "denied" }); }
  r.decision = "approved";
  const w = s.workflows.find((x: any) => x.id === r.input.workflowId);
  const body: any = then[0] === "run" ? { data: [{ run: startRun(w, then[2]) }] } : then[0] === "publish" && s.is.publishAnswer && w.triggers.length ? { error: { code: s.is.publishAnswer.code, message: "The draft of Ptarmigan Ltd" } } : then[0] === "publish" ? publish(w, s.is.lateGoesLive ? w.nodes : draft) : then[0] === "live" ? (setStatus(trigger(then[1]), "live"), { operation: "updated" }) : remove(w);
  r.result = { status: body.error ? (then[0] === "publish" && w.triggers.length && s.is.publishAnswer?.status) || 400 : 200, body };
  ok({ ...shown, decision: "approved", result: r.result });
}

if (two === "audiences create") {
  const filter = JSON.parse(flag("--filter")!);
  if (s.is.dropMs) filter.items[0].value = filter.items[0].value.replace(/\.\d+Z/, "Z");
  s.audiences.push({ id: id("audseg"), name: flag("--name"), entityType: "companies", filter });
  ok(s.audiences.at(-1));
}
if (two === "audiences get") ok(s.audiences.find((a: any) => a.id === args[2]) ?? fail(6, "not_found", "No audience"));
if (two === "audiences archive") { s.audiences = s.audiences.filter((a: any) => a.id !== args[2]); ok({ ok: true }); }
if (two === "audiences list") ok({ data: s.audiences });
if (three === "audiences fields list") ok({ data: flag("--entity-type") === "people" ? [{ id: "first_name", name: "First name", dataType: "text", isSystemField: true }] : flag("--entity-type") === "deals" ? (s.is.ownerOn ? [{ id: "deal_name", name: "Name", dataType: "text" }] : [{ id: "sfdc_owner_id", name: "Owner ID", dataType: "text" }]) : [{ id: "org_name", name: "Name", dataType: "text", isSystemField: true }, { id: "kestrel_tier", name: "Kestrel tier", dataType: "text" }, ...Object.keys(s.is.flags ?? { audf_vip1: 7 }).map((f) => ({ id: f, name: "VIP Kestrel", dataType: "boolean" })), ...(s.is.select ? [{ id: "kestrel_stage", name: "Kestrel stage", dataType: "select" }] : []), { id: "audf_staff1", name: "Staff", dataType: "number" }, ...Object.keys(s.is.dates ?? { audf_since1: 9 }).map((f) => ({ id: f, name: "Customer since", dataType: "date" })), ...(s.is.ownerOn === "companies" ? [{ id: "sfdc_owner_id", name: "Account Owner ID", dataType: "text" }] : [])] });
if (two === "audiences records" || three === "audiences fields list-values") {
  const { at, times = 1, ...by } = s.is.change ?? {};
  if (at && (s.changes ?? 0) < times && args.some((a) => a.includes(at))) {
    s.changes = (s.changes ?? 0) + 1;
    for (const [k, to] of [["add", "added"], ["toNo", "toNo"], ["toOther", "toOther"]]) s[to!] = (s[to!] ?? 0) + (by[k!] ?? 0);
  }
}
const selectValue = (i: number) => (i ? `Ptarmigan stage ${i}` : (s.is.select.first ?? "Ptarmigan deal"));
if (three === "audiences fields list-values") {
  if (s.is.listFails) fail(s.is.listFails, "unavailable", "try later");
  if (s.is.select.noValues) fail(2, "validation_error", "unsupported field");
  const filled = Math.max(0, 10 - s.is.select.blank);
  const values = filled ? Array.from({ length: s.is.select.values ?? 2 }, (_, i) => ({ value: selectValue(i), count: i ? 1 : 3 })) : [];
  ok({ data: [{ value: null, count: s.is.select.blank }, ...values].slice(0, Number(flag("--limit"))), truncated: values.length + 1 > Number(flag("--limit")) });
}
if (three === "audiences records search-count" && flag("--query")) {
  // Ten companies; five have no tier.
  const tier = s.is.tier ?? 5;
  const q = flag("--query")!;
  s.balance -= s.is.countCost ?? 0;
  if (s.is.refuses?.split("|").some((r: string) => q.includes(r))) fail(2, "validation_error", "unsupported operator");
  const [, entity, field, test = ""] = /^count from (\w+)(?: where (\w+) (.*))?$/.exec(q) ?? [];
  const flags: Record<string, number> = s.is.flags ?? { audf_vip1: 7 };
  const counts = (f: string, usually: boolean) => (s.is.blanks?.[f] ?? usually);
  if (s.is.moving) s.added = (s.added ?? 0) + 1;
  // As live Clay answers, a stored no and a blank are one: whoever isn't a yes.
  if (field && field in flags) {
    const all = 10 + (s.added ?? 0);
    const yes = 10 - flags[field]! - (s.toNo ?? 0);
    const filter = test.replaceAll(`${field} `, "");
    const n = ({ "= true": yes, is_not_null: yes, "= false": all - yes, "!= true": all - yes, is_null: all - yes, "= false and is_not_null": 0 } as Record<string, number>)[filter] ?? fail(2, "validation_error", "unknown filter");
    ok({ count: n + (s.is.yesNo?.[filter] ?? 0) });
  }
  if (/ not in \(/.test(q)) fail(2, "validation_error", "Search DSL parse error: Expected comparison operator but got NOT (at line 1, col 37)");
  if (test === "is_not_null" && s.is.dates && field! in s.is.dates) ok({ count: s.is.dates[field!] });
  if (field === "kestrel_stage") ok({ count: s.is.select.blank });
  if (entity === "people") ok({ count: 4 + (s.added ?? 0) });
  if (field === "kestrel_tier" && test.startsWith("!=")) ok({ count: (counts("!=", true) ? 10 : 10 - tier) + (s.added ?? 0) });
  if (!q.startsWith("count from companies")) fail(2, "validation_error", "unknown query");
  ok({ count: q.includes("kestrel_tier is_null") ? tier : q.includes("is_null") ? 0 : q.includes("not_in") && s.is.blanksLeftOut ? 10 - tier : 10 + (s.added ?? 0) });
}
if (three === "audiences records search-count") {
  const op = flag("--filter") ? JSON.parse(flag("--filter")!).items[0].operator : "all";
  if (flag("--filter")?.includes("kestrel_stage")) {
    const { blank, refuses = [], skips, odd, noCount, notNull, isNull } = s.is.select;
    const items = JSON.parse(flag("--filter")!).items as { operator: string; value?: string | null }[];
    if (items.some((x) => x.value === null && { NotEqual: notNull, Equal: isNull }[x.operator] === "refused") || (items.length > 1 && s.is.select.pair === "refused")) fail(2, "validation_error", `Use ${selectValue(0)} or another value`);
    if (noCount === op) ok({ count: null });
    if (items.length > 1 && s.is.select.pair === "odd") ok({ count: 9 });
    if (refuses.includes(op)) fail(2, "validation_error", "Ptarmigan can't use that operator");
    const all = 10 + (s.added ?? 0);
    const holds = (held: string | null, x: (typeof items)[number]): boolean => {
      const how = x.value === null ? { NotEqual: notNull, Equal: isNull }[x.operator] : undefined;
      if (how) return how === "everyone";
      if (x.operator === "Equal") return held === x.value && !Array.from({ length: s.is.select.deaf ?? 0 }, (_, i) => selectValue(i)).includes(held!);
      if (x.operator === "NotEqual" && x.value !== null && s.is.select.keepsAll) return true;
      if (x.operator === "NotEqual") return held !== x.value && !(skips && held === null);
      return x.operator === "Empty" ? held === null : odd || held !== null;
    };
    const first = Math.min(3, all - blank) - (s.toOther ?? 0);
    const held = Array.from({ length: all }, (_, i) => (i < blank ? null : selectValue(i - blank < first ? 0 : 1 + ((i - blank - first) % ((s.is.select.values ?? 2) - 1 || 1)))));
    ok({ count: held.filter((h) => items.every((x) => holds(h, x))).length });
  }
  if (s.is.dates && Object.keys(s.is.dates).some((f) => !s.is.dates[f] && flag("--filter")?.includes(`"${f}"`))) ok({ count: op === "Empty" ? 10 : 0 });
  ok({ count: ({ all: 10, True: 3, False: 7, GreaterThanOrEqual: 4, LessThan: 5, Empty: 1, After: 2, Before: 7 } as Record<string, number>)[op] });
}
if (three === "audiences records search-ids" && flag("--query")!.includes("kestrel_stage")) ok({ data: s.is.select.noRecord ? [] : [8803, 8804] });
if (three === "audiences records search-ids") ok({ data: [8801, 8802] });
if (three === "audiences records get" && flag("--entity-type") === "companies") ok({ data: [0, 1].map((i) => ({ recordId: 8803 + i, fields: { kestrel_stage: s.is.select ? selectValue(i) : null, org_name: "Ptarmigan Ltd", ...(s.is.ownerOn === "companies" ? { sfdc_owner_id: `005SIM00000000${i + 1}AAA` } : {}) } })) });
if (three === "audiences records get") ok({ data: [{ recordId: 8801, fields: { sfdc_owner_id: "005SIM000000001AAA", deal_name: "Ptarmigan renewal" } }, { recordId: 8802, fields: { sfdc_owner_id: "005SIM000000002AAA" } }] });

// Whom Clay links each user to: a list, or "gone" for one it lists but doesn't find.
const users: unknown[] = s.is.users ?? [[{ source: "salesforce", externalId: "005SIM000000001AAA" }]];
if (two === "users list") ok({ data: users.map((_, i) => ({ id: String(7 + i), name: "Robin Quill", email: "robin@client.example", role: "workspace-admin", status: "active" })) });
if (two === "users external-ids") {
  const identities = users[Number(args[2]) - 7];
  if (identities === "gone") fail(6, "not_found", "No such user in this workspace");
  ok({ identities });
}
if (two === "app-accounts list" && s.is.noSalesforce) ok({ data: [] });
if (two === "app-accounts list") ok({ data: [{ id: "aa_9z8y7", name: "Kestrel CRM", type: "salesforce", isClayManaged: false }] });
const agents: (boolean | string)[] = s.is.agents ?? [true];
const agent = two === "claygents get" ? agents[Number(args[2]!.slice("c_1a2b".length)) - 3] : undefined;
if (agent === "gone") fail(6, "not_found", "No such Claygent");
if (agent === "busy") fail(5, "server_error", "try later");
if (two === "claygents list") ok({ data: agents.map((_, i) => ({ id: `c_1a2b${3 + i}`, name: "Ptarmigan researcher" })) });
if (two === "claygents get") ok({ id: args[2], name: "Ptarmigan researcher", prompt: "Find Ptarmigan Ltd's buyer", tools: !agent ? [] : [{ type: "integration", key: agent === "strange" ? "ptarmigan-made-this-up" : "salesforce-lookup-via-soql", appAccount: { id: "aa_9z8y7" }, config: { status: "Ptarmigan", ptarmigan_region: "x" } }, { type: "mcp", key: "ptarmigan-crm" }] });
if (two === "functions list") ok({ data: s.is.functions ?? [{ id: "wf_theirs1", kind: "workflow_function", name: "Ptarmigan check", description: null, source: "custom" }, { id: "t_theirs1", kind: "table_function", name: "Ptarmigan table", description: null, source: "custom" }] });
if (three === "workflows actions list") ok({ data: [{ packageId: "d0c0a70d-7c1e-40de-b214-9d8d82672770", actionKey: "salesforce-lookup-via-soql", creditCost: s.is.queryCost ?? 0 }] });
if (three === "workflows actions test") {
  const q = JSON.parse(flag("--inputs")!).soql_query as string;
  s.balance -= (s.is.queryCost ?? 0) - (s.is.topUp ?? 0);
  delete s.is.topUp;
  const records = q.includes("RecordType") ? [{ DeveloperName: "Freight_New", Name: "Freight new" }]
    : q.includes("FROM User") ? [{ Id: "005SIM000000001AAA", Name: "Robin Quill", Email: "robin@client.example", IsActive: true }]
    : q.includes("NOT IN (SELECT AccountId FROM Opportunity)") && s.is.blanksEmpty ? []
    : q.includes("IsWon = true") ? [{ Id: "006SIM000000001AAA", Name: "Ptarmigan renewal", IsWon: true, CloseDate: new Date().toISOString().slice(0, 10), Account: { Name: "Ptarmigan Ltd", Website: "ptarmigan.example" }, Owner: { Id: "005SIM000000001AAA", Name: "Robin Quill", Email: "robin@client.example", IsActive: true } }]
    : [{ Id: "001SIM000000001AAA" }];
  ok({ result: records.length ? { success: true, records } : null, ...(s.is.silentCost ? {} : { metadata: { isRefunded: false, upfrontCreditUsage: { totalCost: s.is.queryCost ?? 0 } } }) });
}
fail(2, "validation_error", `unknown command ${args.join(" ")}`);
