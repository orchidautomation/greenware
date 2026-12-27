/**
 * Part C: live Clay, on three throwaway workflows and one throwaway audience in a test workspace. Every change goes to
 * something this script made, by its exact id (clay.ts refuses anything else), and is written down before it is sent.
 */
import { randomBytes } from "node:crypto";
import { TEST_RUN_ACTIONS } from "../../src/clay/clayx.ts";
import { type Answer, type Clay, data, heldId, list, type MadeThing, need, type Obj, obj, said, within } from "./clay.ts";
import { leaf } from "./part-b.ts";
import { type Check, NotRun, type Outcome, type Ran, type Recorder, StopPart, yes } from "./record.ts";

/** The most Part C may cost, whatever Clay's prices turn out to be: a run that could take it past this isn't started. */
export const MOST_CREDITS = 6;
/** Runs Part C may start: a row test, a step test, four posts to the webhook, and one row through a Repeat. */
export const MOST_RUNS = 7;
/** What one run of the main workflow may cost by Clay's own estimate. Its steps are code, which should cost nothing. */
export const MOST_PER_RUN = 1;

export const CHECKS_C = {
  held: {
    id: "C1", title: "What Clay shows of a held test", settles: "#340: a held test names its workflow and its rows, and who asked; #347: approving it answers with the run's id",
    otherwise: "If the action or workflow isn't shown, gw refuses its own tests: fix resolveApproval in src/clay/clayx.ts first. If the run id is missing, gw must look the run up.",
  },
  source: {
    id: "C2", title: "Whether sourceRunId is ever null", settles: "#368 and #369 compare the source run Clay shows with none, so a null there refuses gw's own test; #340 and #343 already treat null as none",
    otherwise: "Write `held?.sourceRunId ?? undefined` in every branch's resolveApproval, as #340 has it, before merging #368 or #369.",
  },
  refused: {
    id: "C3", title: "A publish Clay refuses", settles: "#354: a refused draft is exit 2 and validation_error, or a refused request that says why, so the play goes back to Build by itself",
    otherwise: "Fix draftRefusal or refusedOnApproval (#354) with the answer below: until then such a play stops at Publish and waits for a person.",
  },
  unpublished: {
    id: "C4", title: "Whether an unpublished workflow can still run", settles: "#361: a workflow that was never published runs nothing when its webhook is posted to",
    otherwise: "gw check and gw pause (#361) may not call an unpublished workflow off: say so there and in docs/guides/live-plays.mdx.",
  },
  late: {
    id: "C5", title: "An edit made after the approval was asked for", settles: "#354 and #343: what goes live is the draft the request was made for, not a later edit",
    otherwise: "Gate B's approval can put an unseen draft live: read the published snapshot back and compare it before calling a publish done.",
  },
  pause: {
    id: "C6", title: "Pausing and resuming", settles: "#361: a paused webhook starts nothing, resuming starts new runs only, and both read back",
    otherwise: "gw pause (#361) may not say a play is stopped: hold it until it reads runs back too.",
  },
  schedule: {
    id: "C7", title: "A schedule reads back as it was written", settles: "#361: gw check compares the two, and a difference in form alone would be a false drift",
    otherwise: "Compare schedules by meaning, not by form, in gw check (#361).",
  },
  milliseconds: {
    id: "C8", title: "An audience's date keeps its milliseconds", settles: "#350: a list saved with 23:59:59.999Z reads back the same, so a later update doesn't fail its own check",
    otherwise: "Hold #350, or have it compare dates to the second: a later approval would see a changed filter.",
  },
  snapshot: {
    id: "C10", title: "Whether a snapshot shows a code step's code", settles: "#392 and #361: gw resume and gw action can read which opt-out list a live function holds, when it was built before its lists were recorded",
    otherwise: "gw resume and gw action refuse such a function. If the code is there under another name, read it from there in src/core/held-lists.ts (#392). If it isn't there at all, tell people to build those functions again.",
  },
  failing: {
    id: "C11", title: "What Clay returns for a step test that fails", settles: "#387: a failed step test has a run of its own, is failed in it, and is the newest run on the list, so gw can tell that the latest test failed",
    otherwise: "Keep the rule that a failed latest test is no proof on simulated Clay only (unprovenNodeTest in src/core/verify-evidence.ts, #387), and find such a test the way this result says.",
  },
  repeat: {
    id: "C12", title: "A Repeat that ignores errors, with one failing item", settles: "#387: the item is left out of what the next step gets, as simulated Clay does it",
    otherwise: "Make simulated Clay hand the item on the same way (repeated in src/clay/twin-runs.ts), and have plans filter failed items out in the step after the Repeat.",
  },
  cleanup: {
    id: "C9", title: "Everything this script made is gone", settles: "Nothing of Part C is left in the workspace",
    otherwise: "Run Part C again and say yes to the clean-up, or delete by hand what it names.",
  },
} satisfies Record<string, Check>;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (v: unknown): string => (typeof v === "string" ? v : "");

export interface Waits {
  /** How long a run may take to show up, how long to watch that none does, and how often to look. */
  appear: number;
  absent: number;
  every: number;
}

/** Sends a made-up row to a webhook of the throwaway workflow. The address is a secret: it is never shown or kept. */
async function post(url: string, row: string): Promise<number> {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.hostname !== "127.0.0.1") throw new Error("Clay gave a webhook address that isn't https; nothing was sent");
  const r = await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ check: row }), redirect: "manual", signal: AbortSignal.timeout(20_000) });
  await r.body?.cancel();
  return r.status;
}

/** What a held request shows. `row` and `workflow` are the ids the call was made with. */
export function readRequest(request: Obj, workflow: string, row?: string): { action: string; ours: boolean; rows: boolean; caller: string[]; source: "null" | "an id" | "not there" } {
  const input = obj(request.input);
  const inner = obj(input.input);
  const all = JSON.stringify(request);
  const caller = new Set<string>();
  for (const o of within(request)) for (const [k, v] of Object.entries(o)) if (/user|actor|caller|requested_?by|created_?by|scopeType/i.test(k) && v !== null) caller.add(k);
  const source = "sourceRunId" in inner ? inner.sourceRunId : "sourceRunId" in input ? input.sourceRunId : undefined;
  return { action: text(request.action), ours: input.workflowId === workflow, rows: row !== undefined && all.includes(row), caller: [...caller], source: source === null ? "null" : source === undefined ? "not there" : "an id" };
}

/** The reason in an approval that Clay took and then refused to carry out (#354 reads the same place). */
export function refusedAfterApproval(request: Obj): string | null {
  const result = obj(request.result);
  if (typeof result.status !== "number" || result.status < 400) return null;
  const error = obj(obj(result.body).error);
  return `status ${result.status}, ${text(error.code) || "no code"}, ${text(error.message) ? "with a message" : "without a message"}`;
}

const runId = (v: unknown): string | undefined => {
  for (const o of within(v)) {
    if (typeof o.runId === "string") return o.runId;
    if (typeof obj(o.run).id === "string") return obj(o.run).id as string;
  }
  return undefined;
};

/** The items the throwaway Repeat gets. Its code fails on the second. */
const ITEMS = ["one", "bad", "three"];
/**
 * What became of the failing item in what a Repeat handed on: the list may sit anywhere in it, under any name. Null when
 * no list with both good items is there.
 */
export function handedOn(v: unknown): "left out" | "empty" | "as it came in" | "with something in its place" | null {
  const lists: unknown[][] = [];
  const look = (x: unknown): void => {
    if (Array.isArray(x)) lists.push(x);
    else if (x && typeof x === "object" && Object.keys(x).length && Object.keys(x).every((k) => /^\d+$/.test(k))) lists.push(Object.values(x));
    if (x && typeof x === "object") Object.values(x).forEach(look);
  };
  look(v);
  const has = (x: unknown, item: string) => (JSON.stringify(x) ?? "").includes(`"${item}"`);
  const blank = (x: unknown): boolean => x === null || x === undefined || x === "" || (typeof x === "object" && Object.values(x).every(blank));
  for (const l of lists) {
    const [one, three] = [ITEMS[0]!, ITEMS[2]!].map((item) => l.findIndex((x) => has(x, item)));
    if (one! < 0 || three! < 0 || one === three) continue;
    const rest = l.filter((_, i) => i !== one && i !== three);
    return !rest.length ? "left out" : rest.every(blank) ? "empty" : rest.some((x) => has(x, ITEMS[1]!)) ? "as it came in" : "with something in its place";
  }
  return null;
}

/** Where, inside a step, a text holding `mark` sits: "code", "currentScriptVersion.code". Null when it is nowhere. */
export function whereIs(step: unknown, mark: string, at = ""): string | null {
  if (typeof step === "string") return step.includes(mark) ? at : null;
  if (!step || typeof step !== "object") return null;
  for (const [k, v] of Object.entries(step)) {
    const found = whereIs(v, mark, at ? `${at}.${k}` : k);
    if (found !== null) return found;
  }
  return null;
}

/** The main workflow's one step. It fails only when it is asked to, so one run can show a failure and the others work. */
const MARK = "made to fail by the release checks";
const STEP_CODE = `def handler(context):\n    if context.get_input("check") == "fail":\n        raise ValueError("${MARK}")\n    return {"answer": "one"}\n`;
const ENDED = new Set(["completed", "failed", "cancelled", "paused"]);

export class PartC {
  private readonly token = randomBytes(3).toString("hex");
  private started = 0;
  /** What the runs started so far may have cost, at the price each was expected to have. */
  private reserved = 0;
  /** What one run of a throwaway workflow may cost, by Clay's own estimate, once it is known to be small enough. */
  private readonly price = new Map<string, number>();
  /** Runs this part started and knows by id: one Clay lists late is never taken for a run something else started. */
  private readonly known = new Set<string>();
  /** The step test that is made to fail: its run, or the request Clay holds it for. */
  private failing?: { run?: string; held?: string };
  private main?: { wf: string; trigger: string; step: string; url: string };
  private other?: string;
  private budget: string[] = [];

  constructor(private readonly rec: Recorder, private readonly clay: Clay, private readonly wait: Waits) {}

  private name(what: string): string {
    return `[GREENWARE CHECK] ${what} ${this.token} (safe to delete)`;
  }

  /** Makes one thing: its name is written down first, so a lost answer can still be cleaned up by finding that name. */
  private make(ran: Ran[], kind: MadeThing["kind"], name: string, args: string[], idOf: (j: Obj) => unknown): string {
    const thing = this.clay.made.add({ kind, id: null, name, workspace: this.clay.workspace });
    const a = this.clay.run(ran, args);
    const id = text(idOf(obj(a.json)));
    if (a.exitCode === 0 && id) {
      thing.id = id;
      this.clay.made.save();
      return id;
    }
    // Clay said no: there is nothing to look for. Without an answer (timeout, network) there may be.
    if (![0, 5, 81].includes(a.exitCode)) thing.gone = true;
    this.clay.made.save();
    throw new NotRun(`The throwaway ${kind} couldn't be made (${said(a)}).`);
  }

  /** Counts a run before it can start, at its estimate or at what Clay charged for one before, whichever is more. */
  private spend(wf: string): void {
    const estimate = this.price.get(wf);
    if (estimate === undefined) throw new NotRun("Not run: Clay didn't confirm that one run of this throwaway workflow costs next to nothing.");
    if (this.started >= MOST_RUNS) throw new NotRun(`Not run: ${MOST_RUNS} runs were started already.`);
    const charged = this.spent();
    if (charged === null) throw new NotRun("Not run: Clay didn't say what the runs so far cost.");
    const each = Math.max(estimate, charged.most);
    if (Math.max(this.reserved, charged.sum) + each > MOST_CREDITS) throw new NotRun(`Not run: by Clay's prices it could take Part C past ${MOST_CREDITS} credits.`);
    this.reserved += each;
    this.started++;
  }

  private request(a: Answer, name: string): string | undefined {
    const id = heldId(a);
    if (id) this.clay.made.add({ kind: "request", id, name, workspace: this.clay.workspace });
    return id;
  }
  private decided(id: string): void {
    const t = this.clay.made.things.find((x) => x.kind === "request" && x.id === id);
    if (t) t.gone = true;
    this.clay.made.save();
  }

  /** Sends a change that Clay may hold. A held one is shown and approved only with a yes of its own. */
  private async change(ran: Ran[], args: string[], what: string): Promise<{ first: Answer; held?: string; request?: Obj; done: boolean }> {
    const first = this.clay.run(ran, args);
    const held = this.request(first, what);
    if (!held) return { first, done: first.exitCode === 0 };
    const request = await this.approve(ran, held, `Clay holds this and asks you to approve ${what}:`);
    return { first, held, request, done: request.decision === "approved" && !refusedAfterApproval(request) };
  }
  private async approve(ran: Ran[], id: string, note: string): Promise<Obj> {
    await this.clay.agree([["approvals", "approve", id], ["approvals", "get", id]], note);
    const a = this.clay.run(ran, ["approvals", "approve", id]);
    const read = obj(this.clay.run(ran, ["approvals", "get", id]).json);
    if (a.exitCode === 0 || read.decision) this.decided(id);
    // The approval's own answer can hold more than the request does afterwards.
    return { ...read, ...(a.exitCode === 0 ? obj(a.json) : {}), ...(read.result ? { result: read.result } : {}) };
  }

  private runs(wf = this.main!.wf): Obj[] {
    return data(need(this.clay.run([], ["workflows", "runs", "list", wf, "--limit", "50"], { quiet: true }), "list the runs"));
  }
  /** A run once it has ended, with its steps. Null when it is still going after the time a run may take. */
  private async ended(ran: Ran[], run: string): Promise<Obj | null> {
    const args = ["workflows", "runs", "get", run, "--nodes"];
    for (const began = Date.now(); ; await pause(this.wait.every)) {
      const a = this.clay.run([], args, { quiet: true });
      if (a.exitCode === 0 && ENDED.has(text(obj(a.json).status))) return obj(this.clay.run(ran, args).json);
      if (Date.now() - began >= this.wait.appear) return null;
    }
  }
  /** Waits for a run that wasn't there before; its seconds, or null when none came. */
  private async newRun(before: ReadonlySet<string>, limit: number): Promise<number | null> {
    const began = Date.now();
    for (;;) {
      if (this.runs().some((r) => !before.has(text(r.runId)))) return (Date.now() - began) / 1000;
      if (Date.now() - began >= limit) return null;
      await pause(this.wait.every);
    }
  }
  private have(): Set<string> {
    return new Set([...this.known, ...this.runs().map((r) => text(r.runId))]);
  }
  private status(): string {
    const all = data(need(this.clay.run([], ["workflows", "triggers", "list", "--workflow-id", this.main!.wf], { quiet: true }), "list the triggers"));
    return text(all.find((t) => t.id === this.main!.trigger)?.status);
  }

  /** Makes both workflows. Nothing runs, nothing is published and nothing costs anything yet. */
  private async setUp(ran: Ran[]): Promise<void> {
    const budgets = this.clay.run(ran, ["budgets", "list"], { rows: true });
    const all = budgets.exitCode === 0 ? data(budgets) : [];
    if (all.length === 1) this.budget = ["--budget-id", text(all[0]!.id)];
    else if (all.length > 1) {
      all.forEach((b, i) => this.clay.io.say(`  ${i + 1}. ${text(b.name)}`));
      const n = Number(await this.clay.io.ask("  Which budget may this spend from? Type its number: "));
      if (!all[n - 1]) throw new NotRun("Not run: no budget was chosen.");
      this.budget = ["--budget-id", text(all[n - 1]!.id)];
    }
    const workflow = (what: string) => this.make(ran, "workflow", this.name(what), ["workflows", "create", "--name", this.name(what), ...this.budget], (j) => j.id);
    this.other = workflow("refused");
    need(this.clay.run(ran, ["workflows", "nodes", "create", this.other, "--input", JSON.stringify({ nodeType: "code", name: "Nothing starts this", outputSchema: { answer: "string" }, code: 'def handler(context):\n    return {"answer": "none"}\n' })]), "add a step");

    const wf = workflow("main");
    const { trigger, node: triggerNode, url } = this.webhook(ran, wf, { check: { type: "string" } });
    const step = text(obj(need(this.clay.run(ran, ["workflows", "nodes", "create", wf, "--input", JSON.stringify({
      nodeType: "code", name: "Answer", inputSchema: { type: "object", properties: { check: { type: "string", sourceNodeId: triggerNode, sourcePath: "$.check" } } },
      outputSchema: { answer: "string" }, code: STEP_CODE, incomingEdges: [{ sourceNode: triggerNode }],
    })]), "add a step").json).nodeId);
    this.main = { wf, trigger, step, url };

    const cost = this.estimate(ran, wf);
    if (cost !== null && cost <= MOST_PER_RUN) this.price.set(wf, cost);
    this.clay.io.say(this.price.has(wf) ? `  Clay's estimate for one run: ${cost} credits. At most ${MOST_RUNS} runs follow, and none that could take this past ${MOST_CREDITS} credits.` : "  Clay didn't price a run at 1 credit or less, so this workflow won't be run.");
  }

  /** A webhook trigger on a throwaway workflow: its id, its step on the canvas, and its address. */
  private webhook(ran: Ran[], wf: string, properties: Obj): { trigger: string; node: string; url: string } {
    const input = { triggerType: "webhook", inputSchema: { type: "object", properties } };
    const t = obj(need(this.clay.run(ran, ["workflows", "triggers", "create", wf, "--input", JSON.stringify(input)]), "add a webhook").json);
    const trigger = text(t.resourceId);
    this.clay.made.add({ kind: "trigger", id: trigger, name: "webhook", workspace: this.clay.workspace });
    const read = obj(need(this.clay.run(ran, ["workflows", "triggers", "get", trigger]), "show the webhook").json);
    return { trigger, node: text(t.workflowNodeId) || text(read.workflowNodeId), url: text(read.webhookUrl) };
  }

  /** Data and action credits of one run, or of one step of it. Null when Clay can't price it. */
  private estimate(ran: Ran[], wf: string, step?: string): number | null {
    const e = obj(obj(this.clay.run(ran, ["workflows", "estimate-credits", wf, ...(step ? ["--node", step] : [])]).json).estimatedCredits);
    return typeof e.data === "number" ? e.data + (typeof e.action === "number" ? e.action : 0) : null;
  }

  /** Adds one made-up row to a webhook's test data; its id. */
  private async addRow(ran: Ran[], wf: string, trigger: string, rows: string): Promise<string> {
    const add = await this.change(ran, ["workflows", "test-data", "add", wf, "--trigger", trigger, "--rows", rows], "adding the row");
    if (!add.done) throw new NotRun(`The row couldn't be added (${said(add.first)}).`);
    const row = text(data(need(this.clay.run(ran, ["workflows", "test-data", "list", wf, "--trigger", trigger]), "list the rows"))[0]?.id);
    if (!row) throw new NotRun("Clay took the row, but doesn't list it.");
    return row;
  }

  private ready(): NonNullable<PartC["main"]> {
    if (!this.main) throw new NotRun("Not run: the throwaway workflow wasn't made.");
    return this.main;
  }

  async all(): Promise<void> {
    const setup: Ran[] = [];
    const began = Date.now();
    try {
      await this.clay.agree([
        `clay workflows create --name '${this.name("refused")}'`, `clay workflows create --name '${this.name("main")}'`,
        "clay workflows triggers create, nodes create and estimate-credits on those two",
      ], "First, two throwaway workflows. Making them costs nothing, and nothing runs yet.");
      await this.setUp(setup);
    } catch (e) {
      if (!(e instanceof NotRun)) {
        await this.cleanUp();
        throw e;
      }
      this.clay.io.say(`  ${e.message}`);
      for (const c of [CHECKS_C.held, CHECKS_C.source, CHECKS_C.failing, CHECKS_C.refused, CHECKS_C.unpublished, CHECKS_C.late, CHECKS_C.pause, CHECKS_C.snapshot, CHECKS_C.schedule, CHECKS_C.milliseconds, CHECKS_C.repeat]) {
        this.rec.keep(c, { verdict: "couldn't tell", why: `The throwaway workflows weren't made. ${e.message}`, ran: setup, seconds: Math.round((Date.now() - began) / 1000) });
      }
      await this.cleanUp();
      return;
    }
    try {
      const C = CHECKS_C;
      await this.rec.run(C.held, (ran) => this.held(ran));
      await this.rec.run(C.source, (ran) => this.source(ran));
      await this.rec.run(C.failing, (ran) => this.failed(ran));
      await this.rec.run(C.refused, (ran) => this.refused(ran));
      await this.rec.run(C.unpublished, (ran) => this.unpublished(ran));
      await this.rec.run(C.late, (ran) => this.late(ran));
      await this.rec.run(C.pause, (ran) => this.pausing(ran));
      await this.rec.run(C.snapshot, (ran) => this.snapshot(ran));
      await this.rec.run(C.schedule, (ran) => this.schedule(ran));
      await this.rec.run(C.milliseconds, (ran) => this.milliseconds(ran));
      // Last, because it is the one whose price depends most on how Clay counts steps.
      await this.rec.run(C.repeat, (ran) => this.repeated(ran));
    } finally {
      await this.cleanUp();
    }
  }

  private async held(ran: Ran[]): Promise<Outcome> {
    const m = this.ready();
    await this.clay.agree([
      ["workflows", "test-data", "add", m.wf, "--trigger", m.trigger, "--rows", '[{"inputs":{"check":"row one"},"label":"check"}]'],
      `clay workflows test-data run ${m.wf} --trigger ${m.trigger} --rows <the row just added>`,
    ], "One made-up row, and one test run of it. Clay should hold the run and ask.");
    const row = await this.addRow(ran, m.wf, m.trigger, '[{"inputs":{"check":"row one"},"label":"check"}]');
    this.spend(m.wf);
    const run = this.clay.run(ran, ["workflows", "test-data", "run", m.wf, "--trigger", m.trigger, "--rows", row]);
    const id = this.request(run, "the test run");
    const at = runId(run.json);
    if (at) this.known.add(at);
    if (!id) return { verdict: "couldn't tell", why: run.exitCode === 0 ? "Clay ran the test without asking, so there was no request to read. Your approval tier allows it; tier_2 asks." : `Clay didn't take the test (${said(run)}).` };
    const seen = readRequest(obj(need(this.clay.run(ran, ["approvals", "get", id]), "show the request").json), m.wf, row);
    const shows = `The request is ${seen.action || "without an action"}; it shows ${seen.ours ? "the workflow" : "NOT the workflow"}, ${seen.rows ? "its rows" : "NOT its rows"}, ${seen.caller.length ? `the caller (${seen.caller.join(", ")})` : "no caller"}, and sourceRunId is ${seen.source}`;
    const approved = await this.approve(ran, id, "Approving starts this one run:");
    const back = runId(approved.result);
    if (back) this.known.add(back);
    const good = TEST_RUN_ACTIONS.has(seen.action) && seen.ours && !!back;
    return { verdict: good ? "pass" : "fail", why: `${shows}. Approving it ${back ? "answered with the run's id" : "did NOT answer with a run's id"}.` };
  }

  private async source(ran: Ran[]): Promise<Outcome> {
    const m = this.ready();
    const args = ["workflows", "nodes", "test", m.wf, m.step, "--inputs", '{"check":"fail"}'];
    await this.clay.agree([args], "A test of one step, with an input its code fails on. When Clay holds it, only the request is read here; C11 asks before it runs.");
    this.spend(m.wf);
    const a = this.clay.run(ran, args);
    const id = this.request(a, "the step test");
    this.failing = { run: runId(a.json), held: id };
    if (!id) return { verdict: "couldn't tell", why: `Clay didn't hold the step test (${said(a)}), so there was no request to read.` };
    const request = obj(need(this.clay.run(ran, ["approvals", "get", id]), "show the request").json);
    const seen = readRequest(request, m.wf);
    const keys = Object.keys(obj(obj(request.input).input));
    const known = new Set(["nodeId", "inputs", "sourceRunId", "startingNodeId", "preserveSuppliedInputs", "seedSourceContext"]);
    const strange = keys.filter((k) => !known.has(k));
    if (seen.source === "null") return { verdict: "fail", why: "sourceRunId is there and null when a test has no source run." };
    if (strange.length || !seen.ours) return { verdict: "fail", why: `The request ${strange.length ? `holds keys gw doesn't know (${strange.join(", ")}), so gw refuses it` : "doesn't name its workflow"}.` };
    return { verdict: "pass", why: `sourceRunId is ${seen.source} for a test without a source run, and gw knows every key of the request.` };
  }

  private async failed(ran: Ran[]): Promise<Outcome> {
    const m = this.ready();
    if (!this.failing) throw new NotRun("Not run: the step test of C2 wasn't started.");
    let run = this.failing.run;
    if (this.failing.held) {
      const approved = await this.approve(ran, this.failing.held, "Approving runs that one step, which then fails:");
      run = runId(approved.result);
      if (!run) return { verdict: approved.decision === "approved" ? "fail" : "couldn't tell", why: `The approved step test answered without a run id${refusedAfterApproval(approved) ? ` (${refusedAfterApproval(approved)})` : ""}.` };
    }
    if (!run) return { verdict: "couldn't tell", why: "Clay didn't start the step test, so there is no run to look at." };
    this.known.add(run);
    const done = await this.ended(ran, run);
    if (!done) return { verdict: "couldn't tell", why: `The run of the step test hadn't ended after ${this.wait.appear / 1000} seconds.` };
    // Clay can list a run a few seconds late.
    let at = -1;
    for (const began = Date.now(); ; await pause(this.wait.every)) {
      at = this.runs().findIndex((r) => r.runId === run);
      if (at >= 0 || Date.now() - began >= this.wait.absent) break;
    }
    this.clay.run(ran, ["workflows", "runs", "list", m.wf, "--limit", "50"]);
    const step = list(done.nodes).find((n) => n.nodeId === m.step);
    const facts = `The run is ${text(done.status)}, its step is ${step ? text(step.status) || "without a status" : "not in it"}${step ? `, ${Array.isArray(step.errors) && step.errors.length ? "with" : "without"} its error` : ""}, and it is ${at < 0 ? "NOT in the run list" : at === 0 ? "the newest in the run list" : `number ${at + 1} in the run list, not the newest`}.`;
    return { verdict: done.status === "failed" && step?.status === "failed" && at === 0 ? "pass" : "fail", why: facts };
  }

  private async refused(ran: Ran[]): Promise<Outcome> {
    this.ready();
    const args = ["workflows", "publish", this.other!, "--no-launch-sequences"];
    await this.clay.agree([["workflows", "graph", "validate", this.other!], args], "A draft that nothing starts, so Clay should refuse to publish it. If Clay publishes it, nothing can run either.");
    const valid = obj(this.clay.run(ran, ["workflows", "graph", "validate", this.other!]).json).valid;
    const agrees = valid === false ? "Clay's own validation fails too" : `though Clay's own validation says valid: ${String(valid)}`;
    const p = await this.change(ran, args, "publishing the broken draft");
    if (p.held) {
      const why = refusedAfterApproval(p.request!);
      const again = this.request(this.clay.run(ran, args), "the second publish of the broken draft");
      const second = again === undefined ? "a second publish wasn't held" : again === p.held ? "a second publish got the SAME request" : "a second publish got a new request";
      if (again && again !== p.held && this.clay.run(ran, ["approvals", "deny", again]).exitCode === 0) this.decided(again);
      if (why) return { verdict: /with a message/.test(why) && /validation_error|status 4(00|22)/.test(why) ? "pass" : "fail", why: `Clay held it, and refused it once approved: ${why}. ${agrees}; ${second}.` };
      return { verdict: p.done ? "fail" : "couldn't tell", why: `${p.done ? "Clay published a draft that nothing starts" : "The approval gave no clear answer"}; ${agrees}; ${second}.` };
    }
    if (p.done) return { verdict: "fail", why: `Clay published a draft that nothing starts; ${agrees}.` };
    const good = p.first.exitCode === 2 && p.first.error?.code === "validation_error";
    return { verdict: good ? "pass" : "fail", why: `Clay refused it with ${said(p.first)}; ${agrees}.` };
  }

  private async unpublished(ran: Ran[]): Promise<Outcome> {
    const m = this.ready();
    if (!m.url) throw new NotRun("Clay gave the draft's webhook no address yet, so nothing can be posted to it.");
    await this.clay.agree([`curl -X POST <the throwaway webhook> -d '{"check":"unpublished"}'`, ["workflows", "runs", "list", m.wf]], `One post to a webhook that was never published, then ${this.wait.absent / 1000} seconds of watching for a run.`);
    const before = this.have();
    this.spend(m.wf);
    const status = await post(m.url, "unpublished");
    ran.push({ command: "POST to the unpublished webhook", exitCode: 0, answer: `HTTP ${status}` });
    const came = await this.newRun(before, this.wait.absent);
    return came === null ? { verdict: "pass", why: `The post got HTTP ${status}, and no run started in ${this.wait.absent / 1000} seconds. C6 shows how fast a real one starts.` } : { verdict: "fail", why: `The post got HTTP ${status} and started a run after ${came.toFixed(0)} seconds.` };
  }

  private async late(ran: Ran[]): Promise<Outcome> {
    const m = this.ready();
    const publish = ["workflows", "publish", m.wf, "--no-launch-sequences"];
    const edit = ["workflows", "nodes", "update", m.wf, m.step, "--input", '{"name":"Answer, edited late"}'];
    await this.clay.agree([publish, edit], "Publishing the working draft. If Clay holds it, the draft is edited before you approve.");
    const first = this.clay.run(ran, publish);
    const id = this.request(first, "publishing the working draft");
    if (!id) return { verdict: "couldn't tell", why: first.exitCode === 0 ? "Clay published without asking, so there was no moment between the request and the approval." : `Clay didn't publish it (${said(first)}).` };
    need(this.clay.run(ran, edit), "edit the draft");
    const request = await this.approve(ran, id, "The draft was edited after this request was made. Approving it now shows which one goes live:");
    const why = refusedAfterApproval(request);
    if (why) return { verdict: "pass", why: `Clay refused the approval because the draft had changed (${why}).` };
    const live = obj(need(this.clay.run(ran, ["workflows", "get", m.wf]), "show the workflow").json).publishedSnapshotId;
    if (typeof live !== "string") return { verdict: "couldn't tell", why: "Clay shows no published version after the approval." };
    const steps = list(obj(need(this.clay.run(ran, ["workflows", "snapshots", "get", m.wf, live]), "show what is live").json).nodes).map((n) => text(n.name));
    if (steps.includes("Answer, edited late")) return { verdict: "fail", why: "The later edit went live, though the approval was asked for before it." };
    return steps.includes("Answer") ? { verdict: "pass", why: "The draft as it was when the request was made went live; the later edit didn't." } : { verdict: "couldn't tell", why: "The live version shows neither step name." };
  }

  /** The working workflow, published and live. Clay may hold the publish. */
  private async live(ran: Ran[]): Promise<void> {
    const m = this.ready();
    if (this.status() === "live") return;
    const args = ["workflows", "publish", m.wf, "--no-launch-sequences"];
    await this.clay.agree([args], "The workflow isn't live yet:");
    const p = await this.change(ran, args, "publishing the working draft");
    if (!p.done || this.status() !== "live") throw new NotRun(`The throwaway workflow couldn't be made live (${said(p.first)}).`);
  }

  private async pausing(ran: Ran[]): Promise<Outcome> {
    const m = this.ready();
    if (!m.url) throw new NotRun("Clay gave the webhook no address, so nothing can be posted to it.");
    await this.live(ran);
    const set = (status: string) => ["workflows", "triggers", "update", m.trigger, "--input", JSON.stringify({ status })];
    await this.clay.agree([`curl -X POST <the throwaway webhook> -d '{"check":"live"}'`, set("paused"), `curl -X POST <the same> -d '{"check":"paused"}'`, set("live"), `curl -X POST <the same> -d '{"check":"resumed"}'`], "Three posts: while live, while paused, and after resuming. At most three runs.");
    const send = async (row: string, limit: number) => {
      const before = this.have();
      this.spend(m.wf);
      const http = await post(m.url, row);
      const came = await this.newRun(before, limit);
      ran.push({ command: `POST to the webhook (${row})`, exitCode: 0, answer: `HTTP ${http}, ${came === null ? "no run" : `a run after ${came.toFixed(1)} s`}` });
      return { http, came };
    };
    const live = await send("live", this.wait.appear);
    if (live.came === null) return { verdict: "couldn't tell", why: `Even while live, the post (HTTP ${live.http}) started no run in ${this.wait.appear / 1000} seconds.` };
    const paused = await this.change(ran, set("paused"), "pausing the webhook");
    if (!paused.done) return { verdict: "fail", why: `Clay didn't pause the webhook (${said(paused.first)}).` };
    const reads = this.status();
    const during = await send("paused", Math.max(this.wait.absent, live.came * 3_000));
    const before = this.have();
    const resumed = await this.change(ran, set("live"), "resuming the webhook");
    if (!resumed.done) return { verdict: "fail", why: `Paused (reads back as ${reads}), but Clay didn't resume it (${said(resumed.first)}).` };
    const back = this.status();
    const after = await send("resumed", this.wait.appear);
    const extra = this.runs().filter((r) => !before.has(text(r.runId))).length;
    const problems = [
      reads !== "paused" && `after the pause it reads back as ${reads || "nothing"}`,
      during.came !== null && `a post while paused (HTTP ${during.http}) started a run`,
      back !== "live" && `after resuming it reads back as ${back || "nothing"}`,
      after.came === null && "a post after resuming started no run",
      during.came === null && extra > 1 && "resuming also ran what was posted while paused",
    ].filter(Boolean);
    return problems.length ? { verdict: "fail", why: `${problems.join("; ")}.` } : { verdict: "pass", why: `Live, a post starts a run in ${live.came.toFixed(0)} s. Paused, it got HTTP ${during.http} and started none. Resumed, it runs again, and nothing posted meanwhile was run.${resumed.held ? " Clay asked before resuming." : ""}` };
  }

  private async snapshot(ran: Ran[]): Promise<Outcome> {
    const m = this.ready();
    await this.clay.agree([["workflows", "get", m.wf], ["workflows", "snapshots", "list", m.wf], `clay workflows snapshots get ${m.wf} <the published one, else the newest>`], "Three reads of the throwaway workflow. They cost nothing.");
    const published = obj(need(this.clay.run(ran, ["workflows", "get", m.wf]), "show the workflow").json).publishedSnapshotId;
    const newest = data(need(this.clay.run(ran, ["workflows", "snapshots", "list", m.wf]), "list the snapshots"))[0]?.id;
    const id = text(published) || text(newest);
    if (!id) return { verdict: "couldn't tell", why: "Clay lists no snapshot of the workflow." };
    const step = list(obj(need(this.clay.run(ran, ["workflows", "snapshots", "get", m.wf, id]), "show the snapshot").json).nodes).find((n) => n.id === m.step || text(n.name).startsWith("Answer"));
    if (!step) return { verdict: "couldn't tell", why: "The snapshot doesn't hold the code step." };
    if (text(step.code).trim() === STEP_CODE.trim()) return { verdict: "pass", why: "The snapshot shows the code step's code, whole, at code, where gw reads it." };
    const at = whereIs(step, MARK);
    return { verdict: "fail", why: at === null ? "The snapshot shows the code step, but not its code anywhere." : at === "code" ? "The snapshot shows the code at code, but not as it was written." : `The code is in the snapshot at ${at}, not at code, where gw reads it.` };
  }

  /** One row of three items through a Repeat that ignores errors, on a workflow of its own that is never published. */
  private async repeated(ran: Ran[]): Promise<Outcome> {
    const name = this.name("repeat");
    const rows = JSON.stringify([{ inputs: { items: ITEMS }, label: "check" }]);
    const each = (trigger: string) => ({
      nodeType: "code", name: "Each item", listMode: true, listEntriesRef: { sourceNodeId: trigger, path: "$.items" }, listFailureMode: "ignore_errors",
      outputSchema: { got: "string" }, code: `def handler(context):\n    if context.item == "bad":\n        raise ValueError("${MARK}")\n    return {"got": context.item}\n`, incomingEdges: [{ sourceNode: trigger }],
    });
    const after = (repeat: string) => ({
      nodeType: "code", name: "What comes after", inputSchema: { type: "object", properties: { all: { type: "object", sourceNodeId: repeat, sourcePath: "$" } } },
      outputSchema: { seen: "string" }, code: 'import json\n\ndef handler(context):\n    return {"seen": json.dumps(context.get_input("all"))}\n', incomingEdges: [{ sourceNode: repeat }],
    });
    await this.clay.agree([
      ["workflows", "create", "--name", name, ...this.budget], "clay workflows triggers create, estimate-credits and test-data add on it: a webhook, its price, and one made-up row",
      `clay workflows nodes create <it> --input '${JSON.stringify(each("<the webhook>"))}'`, `clay workflows nodes create <it> --input '${JSON.stringify(after("<Each item>"))}'`,
      "clay workflows test-data run <it> --trigger <the webhook> --rows <the row>",
    ], "A third throwaway workflow: one row of three items, the second of which fails. It is never published.");
    const wf = this.make(ran, "workflow", name, ["workflows", "create", "--name", name, ...this.budget], (j) => j.id);
    const { trigger, node } = this.webhook(ran, wf, { items: { type: "array", items: { type: "string" } } });
    const step = (input: Obj, what: string) => text(obj(need(this.clay.run(ran, ["workflows", "nodes", "create", wf, "--input", JSON.stringify(input)]), what).json).nodeId);
    const repeat = step(each(node), "add a Repeat");
    const next = step(after(repeat), "add the step after it");
    // Clay prices a Repeat for one item, so the other two are added here.
    const [whole, one] = [this.estimate(ran, wf), this.estimate(ran, wf, repeat)];
    if (whole !== null && one !== null) this.price.set(wf, whole + (ITEMS.length - 1) * one);
    const row = await this.addRow(ran, wf, trigger, rows);
    this.spend(wf);
    const run = await this.change(ran, ["workflows", "test-data", "run", wf, "--trigger", trigger, "--rows", row], "the test run");
    const id = runId(run.request?.result ?? run.first.json);
    if (!id) throw new NotRun(`Clay didn't start the test run, or gave no id for it (${said(run.first)}).`);
    const done = await this.ended(ran, id);
    if (!done) return { verdict: "couldn't tell", why: `The run hadn't ended after ${this.wait.appear / 1000} seconds.` };
    const steps = data(need(this.clay.run(ran, ["workflows", "runs", "steps", wf, id]), "show the run's steps"));
    const parent = steps.find((s) => s.nodeId === repeat && s.stepType !== "entry");
    if (parent?.status === "failed") return { verdict: "fail", why: "One failing item failed the whole Repeat, though it is set to ignore errors." };
    const seen = [...within(steps.find((s) => s.nodeId === next)?.stepOutputs)].map((o) => o.seen).find((x) => typeof x === "string") as string | undefined;
    let got: unknown = parent?.stepOutputs;
    if (seen) {
      try {
        got = JSON.parse(seen);
      } catch {
        /* cut or in another form: the Repeat's own output is read instead */
      }
    }
    const became = handedOn(got);
    const by = seen ? "what the next step got" : "the Repeat's own output (the next step got nothing readable)";
    if (became === null) return { verdict: "couldn't tell", why: `The run is ${text(done.status)}, but the list of results isn't readable in ${by}.` };
    if (became === "as it came in") return { verdict: "couldn't tell", why: "The failing item came out as it went in, so it may not have failed." };
    return { verdict: became === "left out" ? "pass" : "fail", why: `In ${by}, the failing item is ${became === "left out" ? "left out: two results for three items" : became === "empty" ? "handed on empty: three results for three items" : "handed on with something in its place"}. The run is ${text(done.status)}.` };
  }

  private async schedule(ran: Ran[]): Promise<Outcome> {
    this.ready();
    const start = new Date(Date.UTC(new Date().getUTCFullYear() + 2, 0, 4, 9)).toISOString();
    const scheduleConfig = { recurrenceType: "custom", value: { customPeriodType: "weeks", customPeriodInterval: 1, timesOfDay: ["09:00"], startDate: start, timezone: "America/New_York", daysOfWeek: [1, 3] } };
    const args = ["workflows", "triggers", "create", this.other!, "--input", JSON.stringify({ triggerType: "scheduled", scheduleConfig })];
    await this.clay.agree([args, "clay workflows triggers get <that trigger>"], "A weekly schedule that starts in two years, on the draft that is never published.");
    const made = obj(need(this.clay.run(ran, args), "add a schedule").json);
    const back = obj(need(this.clay.run(ran, ["workflows", "triggers", "get", text(made.resourceId)]), "show the schedule").json).scheduleConfig;
    const value = { ...obj(obj(back).value) };
    if (Bun.deepEquals(back, scheduleConfig)) return { verdict: "pass", why: "The schedule reads back exactly as it was written." };
    const changed = Object.entries(scheduleConfig.value).filter(([k, v]) => !Bun.deepEquals(value[k], v)).map(([k]) => k);
    const added = Object.keys(value).filter((k) => !(k in scheduleConfig.value));
    return { verdict: "fail", why: `The schedule reads back in another form: ${changed.length ? `changed ${changed.join(", ")}` : "nothing changed"}${added.length ? `; added ${added.join(", ")}` : ""}.` };
  }

  private async milliseconds(ran: Ran[]): Promise<Outcome> {
    const value = "2020-01-31T23:59:59.999Z";
    const filter = { type: "GroupOp", combinationMode: "And", items: [leaf("created_at", "Before", value)] };
    const args = ["audiences", "create", "--entity-type", "companies", "--name", this.name("dates"), "--filter", JSON.stringify(filter)];
    await this.clay.agree([args, "clay audiences get <that audience>"], "One throwaway audience. It is a saved filter: it changes no record and costs nothing.");
    const id = this.make(ran, "audience", this.name("dates"), args, (j) => j.id);
    const back = need(this.clay.run(ran, ["audiences", "get", id]), "show the audience");
    const read = [...within(obj(back.json).filter)].find((x) => x.operator === "Before")?.value;
    if (read === value) return { verdict: "pass", why: "The date reads back with its milliseconds." };
    const same = typeof read === "string" && Math.floor(Date.parse(read) / 1000) === Math.floor(Date.parse(value) / 1000);
    return { verdict: "fail", why: same ? "The date reads back without its milliseconds, or in another form." : "The date reads back as another moment, or not at all." };
  }

  /** What the runs of the throwaway workflows cost, from Clay: all of them, and the dearest. Null when Clay wouldn't say for one. */
  private spent(): { sum: number; most: number } | null {
    let [sum, most] = [0, 0];
    try {
      for (const wf of [this.main?.wf, ...this.price.keys()].filter((w, i, all): w is string => !!w && all.indexOf(w) === i)) {
        for (const r of this.runs(wf)) {
          const a = obj(this.clay.run([], ["workflows", "runs", "get", text(r.runId)], { quiet: true }).json);
          if (typeof a.dataCreditsUsed !== "number") return null;
          const cost = a.dataCreditsUsed + (typeof a.actionCreditsUsed === "number" ? a.actionCreditsUsed : 0);
          sum += cost;
          most = Math.max(most, cost);
        }
      }
    } catch (e) {
      if (e instanceof NotRun) return null;
      throw e;
    }
    return { sum, most };
  }

  private async cleanUp(): Promise<void> {
    const cost = this.spent()?.sum ?? null;
    this.rec.credits(cost, MOST_CREDITS);
    this.clay.io.say(`\nPart C used ${cost === null ? "an unknown number of" : cost} credits (at most ${MOST_CREDITS}).`);
    await this.rec.run(CHECKS_C.cleanup, (ran) => removeMade(this.clay, ran));
  }
}

/** Finds what a lost answer hid, by the exact name written down before the call. Null: Clay doesn't have it, or not just one. */
function findByName(clay: Clay, t: MadeThing): { id: string | null; sure: boolean } {
  const ids: string[] = [];
  let cursor = "";
  for (let page = 0; page < 50; page++) {
    const a = clay.run([], [...(t.kind === "audience" ? ["audiences", "list", "--entity-type", "companies"] : ["workflows", "list", "--limit", "200"]), ...(cursor ? ["--cursor", cursor] : [])], { quiet: true });
    if (a.exitCode !== 0) return { id: null, sure: false };
    ids.push(...data(a).filter((x) => x.name === t.name).map((x) => text(x.id)));
    const next = text(obj(a.json).cursor);
    if (!next || next === cursor) return { id: ids.length === 1 ? ids[0]! : null, sure: ids.length < 2 };
    cursor = next;
  }
  return { id: null, sure: false };
}

/** Removes what this script made in this workspace, each by its id and only while it still has the name it was given. */
export async function removeMade(clay: Clay, ran: Ran[]): Promise<Outcome> {
  const mine = () => clay.made.left(clay.workspace);
  // In another workspace nothing of this would be found, and it would all look gone.
  if (mine().length && clay.whoami().id !== clay.workspace) {
    for (const t of mine()) if (t.kind !== "trigger") clay.io.say(`  MAY STILL BE THERE: ${t.kind} ${t.id ?? "(id unknown)"} "${t.name}"`);
    return { verdict: "fail", why: "This login now opens another workspace, so nothing was removed. Open the first one again (gw client login) and run Part C: it removes what is left before anything else." };
  }
  for (const t of mine().filter((x) => !x.id)) {
    const found = findByName(clay, t);
    if (found.id) t.id = found.id;
    else if (found.sure) t.gone = true;
  }
  clay.made.save();
  const todo = mine().filter((t) => t.id && t.kind !== "trigger");
  const how = (t: MadeThing) => (t.kind === "workflow" ? ["workflows", "delete", t.id!] : t.kind === "audience" ? ["audiences", "archive", t.id!] : ["approvals", "deny", t.id!]);
  let agreed = true;
  if (todo.length) {
    await clay.agree(todo.map(how), "Removing what this script made, by exact id:").catch((e: unknown) => {
      if (!(e instanceof NotRun)) throw e;
      agreed = false;
    });
    for (const t of agreed ? todo : []) {
      if (t.kind !== "request") {
        if (clay.gone(t.kind as "workflow" | "audience", t.id!)) {
          t.gone = true;
          continue;
        }
        const now = clay.run([], [t.kind === "workflow" ? "workflows" : "audiences", "get", t.id!], { quiet: true });
        if (now.exitCode !== 0 || obj(now.json).name !== t.name) {
          clay.io.say(`  Left alone: ${t.id} couldn't be read, or no longer has the name this script gave it.`);
          continue;
        }
      }
      const a = clay.run(ran, how(t));
      const held = heldId(a);
      if (held) {
        const request = clay.made.add({ kind: "request", id: held, name: `removing ${t.name}`, workspace: clay.workspace });
        const go = await clay.agree([["approvals", "approve", held]], "Clay asks you to approve this removal:").then(() => true, (e: unknown) => {
          if (e instanceof NotRun) return false;
          throw e;
        });
        if (clay.run(ran, ["approvals", go ? "approve" : "deny", held]).exitCode === 0) request.gone = true;
      }
      // A request that was decided meanwhile is as gone as one denied now.
      const decided = t.kind === "request" && (a.exitCode === 0 || a.error?.code === "conflict" || a.exitCode === 6);
      const read = t.kind === "request" ? decided : clay.gone(t.kind as "workflow" | "audience", t.id!) || (t.kind === "audience" && a.exitCode === 0);
      if (read) t.gone = true;
      clay.made.save();
    }
  }
  // A trigger goes with its workflow.
  if (!mine().some((t) => t.kind === "workflow")) for (const t of mine()) if (t.kind === "trigger") t.gone = true;
  clay.made.save();
  const left = mine().filter((t) => t.kind !== "trigger");
  for (const t of left) clay.io.say(`  STILL THERE: ${t.kind} ${t.id ?? "(id unknown)"} "${t.name}"`);
  return left.length ? { verdict: "fail", why: `${left.length} of the things this script made are still there: ${left.map((t) => t.kind).join(", ")}.${agreed ? "" : " You didn't agree to remove them."} Their names are on screen and in made.json. Deleting a workflow needs a workspace admin.` } : { verdict: "pass", why: "Every workflow, audience and request this script made is gone." };
}

/** Before anything is written: what an earlier run left, and whether this workspace is anybody's real one. */
export async function readyToWrite(clay: Clay, rec: Recorder): Promise<void> {
  const left = clay.made.left(clay.workspace);
  if (left.length) {
    clay.io.say(`\nAn earlier run left ${left.length} things here. They go first.`);
    await rec.run(CHECKS_C.cleanup, (ran) => removeMade(clay, ran));
  }
  const elsewhere = new Set(clay.made.things.filter((t) => !t.gone && t.workspace !== clay.workspace).map((t) => t.workspace));
  if (elsewhere.size) clay.io.say(`An earlier run also left things in another workspace (${[...elsewhere].join(", ")}). Run Part C with that client to remove them.`);
  let others = 0;
  let cursor = "";
  do {
    const args = ["workflows", "list", "--limit", "200", ...(cursor ? ["--cursor", cursor] : [])];
    const a = clay.run([], args, { quiet: true });
    if (a.exitCode !== 0) throw new StopPart(`Clay didn't list this workspace's workflows (${said(a)}), so whether it is a test workspace is unknown. Nothing was written.`);
    others += data(a).filter((w) => !clay.made.owns("workflow", text(w.id), clay.workspace)).length;
    const next = text(obj(a.json).cursor);
    cursor = next === cursor ? "" : next;
  } while (cursor);
  if (!others) return;
  clay.io.say(`\nThis workspace holds ${others} workflow${others === 1 ? "" : "s"} this script didn't make. Part C is meant for a test workspace.`);
  if (!(await yes(clay.io, "Write to it anyway, next to those?"))) throw new StopPart("Stopped: this workspace holds other workflows, and you didn't agree to write next to them. Nothing was written.");
}
