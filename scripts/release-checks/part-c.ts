/**
 * Part C: live Clay, on three throwaway workflows and one throwaway audience in a test workspace. Every change goes to
 * something this script made, by its exact id (clay.ts refuses anything else), and is written down before it is sent.
 */
import { randomBytes } from "node:crypto";
import { definitelyNotAccepted, SINGLE_NODE_TESTS, TEST_RUN_ACTIONS } from "../../src/clay/clayx.ts";
import { type Answer, type Clay, data, gave, heldId, list, type MadeThing, need, next, type Obj, obj, said, shown, within } from "./clay.ts";
import type { Credits, Run } from "./credits.ts";
import { leaf } from "./part-b.ts";
import { type Check, NotRun, type Outcome, type Ran, type Recorder, Skipped, StopPart, yes } from "./record.ts";

/** No run is started that could take Part C past this by Clay's own prices. What Clay charges beyond its price shows only afterwards. */
export const MOST_CREDITS = 6;
/** Runs Part C may start: a row test, a step test, four posts to the webhook, and one row through a Repeat. */
export const MOST_RUNS = 7;
/** What one run of the main workflow may cost by Clay's own estimate, and what any run counts at until its charge is final. */
export const MOST_PER_RUN = 1;

export const CHECKS_C = {
  held: {
    id: "C1", title: "What Clay shows of a held test", settles: "#340: a held test names its workflow and its rows; #347: approving it answers with the run's id",
    otherwise: "If the action, workflow or rows aren't shown, gw refuses its own tests or can't count what they start: fix resolveApproval in src/clay/clayx.ts first. If the run id is missing, gw must look the run up.",
  },
  source: {
    id: "C2", title: "Whether sourceRunId is ever null", settles: "#340, #343, #368 and #369: gw knows every key of a held step test, and takes a null source run for none",
    otherwise: "gw refuses its own step tests: teach resolveApproval in src/clay/clayx.ts the key this names.",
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
    id: "C9", title: "Everything this script made is gone", settles: "No workflow of Part C is left in the workspace, its audience is archived, and nobody can approve a request this script knows of any more",
    otherwise: "Run Part C again and say yes to the clean-up, or delete by hand what it names.",
    now: true,
  },
} satisfies Record<string, Check>;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (v: unknown): string => (typeof v === "string" ? v : "");

export interface Waits {
  /** How long a run may take to show up, how long to watch that none does, and how often to look. */
  appear: number;
  absent: number;
  every: number;
  /** How long after a run's end Clay may still change what it charged. */
  settle: number;
}

/** Sends a made-up row to a webhook of the throwaway workflow; the HTTP status, or 0 without an answer. The address is a secret: it is never shown or kept. */
async function post(url: string, row: string): Promise<number> {
  try {
    // A connection of its own: one kept from the post before, minutes ago, may be closed, and that would look like no answer.
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ check: row }), redirect: "manual", keepalive: false, signal: AbortSignal.timeout(20_000) });
    await r.body?.cancel();
    return r.status;
  } catch {
    return 0;
  }
}
const http = (status: number): string => (status ? `HTTP ${status}` : "no answer");
const took = (status: number): boolean => status >= 200 && status < 300;
/** Clay's own no to a post. A limit, a login wall, a redirect, an outage or silence may never have reached the webhook. */
const turnedAway = (status: number): boolean => [400, 404, 409, 410, 422, 423].includes(status);
const LOST_POST = "so it may never have reached the webhook. Run this part again.";

/** What a held request shows of the call it holds. */
export function readRequest(request: Obj, workflow: string, row?: string): { action: string; ours: boolean; rows: boolean; input: Obj; source: "null" | "an id" | "not there" } {
  const input = obj(obj(request.input).input);
  const rows = [input.rowIds, input.rows, input.recordIds].flatMap((v) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(",").map((x) => x.trim()) : []));
  const source = input.sourceRunId;
  return { action: text(request.action), ours: obj(request.input).workflowId === workflow, rows: row !== undefined && rows.length === 1 && rows[0] === row, input, source: source === null ? "null" : source === undefined ? "not there" : "an id" };
}

/** What Clay answered to an approval it took and then didn't carry out (#354 reads the same place). */
export function refusedAfterApproval(request: Obj): { status: number; code: string; message: boolean; said: string } | null {
  const result = obj(request.result);
  if (typeof result.status !== "number" || result.status < 400) return null;
  const error = obj(obj(result.body).error);
  const code = /^[\w.-]{1,60}$/.test(text(error.code)) ? text(error.code) : "no code";
  return { status: result.status, code, message: !!text(error.message), said: `status ${result.status}, ${code}` };
}
/** Clay's codes for a request whose draft is no longer the one it was made for. */
const DRAFT_CHANGED = new Set(["approval_request_changed", "conflict"]);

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
const ENDED = new Set(["completed", "failed", "cancelled"]);

/** What every name begins with that this script gives. */
const NAMED = "[GREENWARE CHECK]";

export class PartC {
  private readonly token = randomBytes(3).toString("hex");
  private started = 0;
  /** What one run of a throwaway workflow may cost, by Clay's own estimate, once it is known to be small enough. */
  private readonly price = new Map<string, number>();
  /** The step test that is made to fail: its run, once Clay has started it, and the request Clay holds it for. */
  private failing?: { run: Run; held?: string };
  /** The post to the webhook that isn't published yet. C6 has to measure a real run before it says anything. */
  private draftPost?: { run: Run; status: number };
  /** Seconds a live post took to show its run. */
  private shows?: number;
  private main?: { wf: string; trigger: string; step: string; url: string };
  private other?: string;
  private budget: string[] = [];
  /** Said where the limit is set, and again before the first run. */
  private noBudget = "";
  /** Workflows with the name this script gives, which no record of it knows. */
  private strays = 0;
  /** Runs Clay no longer shows, as after their workflow is gone: waiting for their charge is no use. */
  private readonly hidden = new Set<string>();
  /** What is left was already said. */
  private told = false;

  constructor(private readonly rec: Recorder, private readonly clay: Clay, private readonly credits: Credits, private readonly wait: Waits) {}

  private name(what: string): string {
    return `${NAMED} ${what} ${this.token} (safe to delete)`;
  }

  /**
   * Makes one thing. Its name is written down first, and it leaves the list only when Clay certainly didn't make it: an
   * error, a lost answer or a cut-off call can all hide one that is there.
   */
  private async make(ran: Ran[], kind: "workflow" | "audience", name: string, args: string[]): Promise<string> {
    const thing = this.clay.made.add({ kind, id: null, name, workspace: this.clay.workspace });
    const a = this.clay.run(ran, args);
    const id = text(obj(a.json).id);
    if (a.exitCode === 0 && id) {
      thing.id = id;
      this.clay.made.save();
      return id;
    }
    thing.held = this.request(a, `making ${name}`);
    this.clay.made.save();
    // A held one is made as soon as somebody approves it, so the request is denied at once.
    if (thing.held ? deny(this.clay, ran, thing.held) : definitelyNotAccepted({ exitCode: a.exitCode })) {
      thing.gone = true;
      this.clay.made.save();
      throw new NotRun(`The throwaway ${kind} couldn't be made: ${gave(a)}`);
    }
    this.clay.io.say(`  Clay's answer doesn't say whether the ${kind} was made. Looking for its name …`);
    const there = await findByName(this.clay, thing, this.wait);
    throw new NotRun(`Clay's answer to making the throwaway ${kind} was lost (${said(a)}). ${there === "there" ? "It was made, and the clean-up removes it." : "It isn't listed yet, so it stays on the list and the clean-up looks again."} Then run Part C again.`);
  }

  /**
   * Makes room for one run, and writes it down before it can start: at Clay's price for it, at the most one run was
   * charged before, or at 1, whichever is most. The first run is waited for until its charge is final.
   */
  private async spend(wf: string, what: string, value: string): Promise<Run> {
    const estimate = this.price.get(wf);
    if (estimate === undefined) throw new Skipped("Not run: Clay didn't confirm that one run of this throwaway workflow costs next to nothing.");
    if (this.started >= MOST_RUNS) throw new Skipped(`Not run: ${MOST_RUNS} runs were started already.`);
    const most = () => Math.max(estimate, this.credits.dearest, MOST_PER_RUN);
    await this.room(most);
    this.started++;
    return this.credits.reserve({ what, workflow: wf, most: most(), value });
  }
  /** Whether a run Clay still shows may yet change what it costs. */
  private waiting(): boolean {
    return this.credits.open.some((r) => r.id && !this.hidden.has(r.id));
  }
  /** Waits for charges to become final, until what `more` asks fits. */
  private async room(more: () => number): Promise<void> {
    let told = false;
    for (const until = Date.now() + this.wait.settle + this.wait.appear; ; await pause(this.wait.every)) {
      this.charges();
      const going = this.waiting();
      const known = this.credits.runs.some((r) => r.id && r.settled);
      const fits = this.credits.counted + more() <= MOST_CREDITS;
      if (fits && (known || !going)) return;
      if (!going) throw new Skipped(`Not run: by Clay's prices it could take Part C past ${MOST_CREDITS} credits (${this.credits.counted} counted so far).`);
      if (Date.now() >= until) throw new Skipped("Not run: Clay hasn't said for good what the runs so far cost.");
      if (!told) this.clay.io.say(`  Waiting until Clay's charge for the last run is final (about ${Math.ceil(this.wait.settle / 1000)} seconds) …`);
      told = true;
    }
  }
  /** What Clay's answer to starting a run says about it. */
  private began(run: Run, a: Answer): string | undefined {
    run.id = runId(a.json);
    run.held = this.request(a, run.what);
    if (definitelyNotAccepted({ exitCode: a.exitCode })) this.credits.close(run);
    this.credits.save();
    return run.held;
  }

  /**
   * Finds the runs of a workflow whose id isn't known, only by the value each was started with. `strange`: runs that are
   * listed, but don't show a value yet. A run beyond what was started here is written down too: it may cost something.
   */
  private find(wf: string): { strange: number; lost?: Answer } {
    const listed = this.clay.run([], ["workflows", "runs", "list", wf, "--limit", "50"], { quiet: true });
    if (listed.exitCode !== 0) return { strange: 0, lost: listed };
    let strange = 0;
    for (const id of data(listed).map((r) => text(r.runId))) {
      const of = this.credits.runs.filter((r) => r.workflow === wf);
      if (of.some((r) => r.id === id)) continue;
      const steps = JSON.stringify(data(this.clay.run([], ["workflows", "runs", "steps", wf, id], { quiet: true })));
      const holds = (r: Run) => steps.includes(JSON.stringify(r.value));
      const mine = of.find((r) => !r.id && holds(r));
      if (mine) {
        mine.id = id;
        delete mine.settled;
        delete mine.held;
      } else if (of.some(holds) || !of.some((r) => !r.id)) this.credits.reserve({ what: "a run beyond those asked for", value: id, workflow: wf, most: Math.max(MOST_PER_RUN, this.credits.dearest), id });
      else strange++;
    }
    this.credits.save();
    return { strange };
  }
  /** Reads what every run was charged, also one whose charge counted as final: whenever Clay charges it, it has to show. */
  private charges(): void {
    for (const wf of new Set(this.credits.runs.filter((r) => !r.settled || !r.id).map((r) => r.workflow))) if (this.clay.made.owns("workflow", wf, this.clay.workspace)) this.find(wf);
    for (const r of this.credits.runs.filter((x) => x.id && !this.hidden.has(x.id))) {
      const got = this.clay.run([], ["workflows", "runs", "get", r.id!], { quiet: true });
      if (got.exitCode === 6) this.hidden.add(r.id!);
      const a = obj(got.json);
      if (typeof a.dataCreditsUsed !== "number") continue;
      r.charged = Math.max(r.charged ?? 0, a.dataCreditsUsed + (typeof a.actionCreditsUsed === "number" ? a.actionCreditsUsed : 0));
      if (r.settled || !ENDED.has(text(a.status))) continue;
      r.ended ??= new Date().toISOString();
      if (Date.now() - Date.parse(r.ended) >= this.wait.settle) r.settled = true;
    }
    this.credits.save();
  }
  /** Waits for the run of one post; its seconds, or null when none came. Unless the runs can be read, nothing was seen. */
  private async came(run: Run, limit: number): Promise<{ after: number | null; strange: number }> {
    for (const began = Date.now(); ; await pause(this.wait.every)) {
      const { strange, lost } = this.find(run.workflow);
      if (run.id) return { after: (Date.now() - began) / 1000, strange };
      if (Date.now() - began < limit) continue;
      if (lost) throw new NotRun(`Clay didn't list the runs: ${gave(lost)}`);
      return { after: null, strange };
    }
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
  private async change(ran: Ran[], args: string[], what: string): Promise<{ first: Answer; held?: string; request?: Obj; answer?: Answer; done: boolean }> {
    const first = this.clay.run(ran, args);
    const held = this.request(first, what);
    if (!held) return { first, done: first.exitCode === 0 };
    const { request, answer } = await this.approve(ran, held, `Clay holds this and asks you to approve ${what}:`);
    return { first, held, request, answer, done: request.decision === "approved" && !refusedAfterApproval(request) };
  }
  private async approve(ran: Ran[], id: string, note: string): Promise<{ request: Obj; answer: Answer }> {
    await this.clay.agree([["approvals", "approve", id], ["approvals", "get", id]], note);
    // From here on it may run, whatever Clay answers.
    for (const r of this.credits.runs) if (r.held === id) delete r.held;
    this.credits.save();
    const a = this.clay.run(ran, ["approvals", "approve", id]);
    const read = obj(this.clay.run(ran, ["approvals", "get", id]).json);
    if (a.exitCode === 0 || read.decision) this.decided(id);
    // The approval's own answer can hold more than the request does afterwards.
    return { request: { ...read, ...(a.exitCode === 0 ? obj(a.json) : {}), ...(read.result ? { result: read.result } : {}) }, answer: a };
  }

  private runs(wf = this.main!.wf): Obj[] {
    return data(need(this.clay.run([], ["workflows", "runs", "list", wf, "--limit", "50"], { quiet: true }), "list the runs"));
  }
  /** A run once it has ended, with its steps. Null when it is still going after the time a run may take. */
  private async ended(ran: Ran[], run: string): Promise<Obj | null> {
    const args = ["workflows", "runs", "get", run, "--nodes"];
    for (const began = Date.now(); ; await pause(this.wait.every)) {
      const a = this.clay.run([], args, { quiet: true });
      if (a.exitCode === 0 && [...ENDED, "paused"].includes(text(obj(a.json).status))) return obj(this.clay.run(ran, args).json);
      if (Date.now() - began >= this.wait.appear) return null;
    }
  }
  private status(): string {
    const all = data(need(this.clay.run([], ["workflows", "triggers", "list", "--workflow-id", this.main!.wf], { quiet: true }), "list the triggers"));
    return text(all.find((t) => t.id === this.main!.trigger)?.status);
  }

  /** Makes both workflows. Nothing runs, nothing is published and nothing costs anything yet. */
  private async setUp(ran: Ran[]): Promise<void> {
    const listed = this.clay.run(ran, ["budgets", "list"], { rows: true });
    const all = listed.error?.code === "plan_upgrade_required" ? [] : data(need(listed, "list the budgets, so which one would pay is unknown"));
    if (!all.length) this.clay.io.say(`  ${(this.noBudget = "This workspace has no Clay budget for you, so Clay's own spending limit isn't in place here. Only this script's count of credits holds.")}`);
    if (all.length === 1) this.budget = ["--budget-id", text(all[0]!.id)];
    else if (all.length > 1) {
      all.forEach((b, i) => this.clay.io.say(`  ${i + 1}. ${text(b.name)}`));
      const n = Number(await this.clay.io.ask("  Which budget may this spend from? Type its number: "));
      if (!all[n - 1]) throw new Skipped("Not run: no budget was chosen.");
      this.budget = ["--budget-id", text(all[n - 1]!.id)];
    }
    const workflow = (what: string) => this.make(ran, "workflow", this.name(what), ["workflows", "create", "--name", this.name(what), ...this.budget]);
    this.other = await workflow("refused");
    need(this.clay.run(ran, ["workflows", "nodes", "create", this.other, "--input", JSON.stringify({ nodeType: "code", name: "Nothing starts this", outputSchema: { answer: { type: "string", description: "answer" } }, code: 'def handler(context):\n    return {"answer": "none"}\n' })]), "add a step");

    const wf = await workflow("main");
    const { trigger, node: triggerNode, url } = this.webhook(ran, wf, { check: { type: "string" } });
    const step = text(obj(need(this.clay.run(ran, ["workflows", "nodes", "create", wf, "--input", JSON.stringify({
      nodeType: "code", name: "Answer", inputSchema: { type: "object", properties: { check: { type: "string", sourceNodeId: triggerNode, sourcePath: "$.check" } } },
      outputSchema: { answer: { type: "string", description: "answer" } }, code: STEP_CODE, incomingEdges: [{ sourceNode: triggerNode }],
    })]), "add a step").json).nodeId);
    this.main = { wf, trigger, step, url };

    const cost = this.estimate(ran, wf);
    if (cost !== null && cost <= MOST_PER_RUN) this.price.set(wf, cost);
    this.clay.io.say(this.price.has(wf) ? `  Clay's estimate for one run: ${cost} credits. At most ${MOST_RUNS} runs follow.` : "  Clay didn't price a run at 1 credit or less, so this workflow won't be run.");
  }

  /** A webhook trigger on a throwaway workflow: its id, its step on the canvas, and its address. */
  private webhook(ran: Ran[], wf: string, properties: Obj): { trigger: string; node: string; url: string } {
    const input = { triggerType: "webhook", inputSchema: { type: "object", properties } };
    const t = obj(need(this.clay.run(ran, ["workflows", "triggers", "create", wf, "--input", JSON.stringify(input)]), "add a webhook").json);
    const trigger = text(t.resourceId);
    this.clay.made.add({ kind: "trigger", id: trigger, name: "webhook", workspace: this.clay.workspace });
    const read = obj(need(this.clay.run(ran, ["workflows", "triggers", "get", trigger]), "show the webhook").json);
    const url = text(read.webhookUrl);
    return { trigger, node: text(t.workflowNodeId) || text(read.workflowNodeId), url: /^(https:\/\/|http:\/\/127\.0\.0\.1[:/])/.test(url) ? url : "" };
  }

  /** Data and action credits of one run, or of one step of it. Null when Clay can't price it. */
  private estimate(ran: Ran[], wf: string, step?: string): number | null {
    const e = obj(obj(this.clay.run(ran, ["workflows", "estimate-credits", wf, ...(step ? ["--node", step] : [])]).json).estimatedCredits);
    return typeof e.data === "number" ? e.data + (typeof e.action === "number" ? e.action : 0) : null;
  }

  /** Adds one made-up row to a webhook's test data; its id. */
  private async addRow(ran: Ran[], wf: string, trigger: string, rows: string): Promise<string> {
    const add = await this.change(ran, ["workflows", "test-data", "add", wf, "--trigger", trigger, "--rows", rows], "adding the row");
    if (!add.done) throw new NotRun(`The row couldn't be added: ${gave(add.first)}`);
    const row = text(data(need(this.clay.run(ran, ["workflows", "test-data", "list", wf, "--trigger", trigger]), "list the rows"))[0]?.id);
    if (!row) throw new NotRun("Clay took the row, but doesn't list it.");
    return row;
  }

  private ready(): NonNullable<PartC["main"]> {
    if (!this.main) throw new Skipped("Not run: the throwaway workflow wasn't made.");
    return this.main;
  }

  /**
   * Before anything is made: the role that may delete it again, what an earlier run spent and left, and whether this
   * workspace is anybody's real one.
   */
  async start(role: string): Promise<void> {
    const { clay, credits } = this;
    if (role !== "workspace-admin" && !clay.simulated) throw new StopPart(`Your role in this workspace is "${role}", and only a workspace admin can delete a workflow. Nothing was written. Use a workspace where you are an admin.`);
    if (credits.open.length) await this.closeBooks();
    const left = clay.made.left(clay.workspace);
    if (left.length) {
      clay.io.say(`\nAn earlier run left ${left.length} things here. They go first.`);
      const { verdict } = await this.rec.run(CHECKS_C.cleanup, (ran) => removeMade(clay, ran, this.wait));
      // Simulated Clay can't delete a workflow, and nothing is left behind there.
      if (verdict === "fail" && !clay.simulated) {
        this.told = true;
        throw new StopPart("The clean-up didn't finish, so nothing new was made. Do what C9 says, then run Part C again.");
      }
      this.neverRan();
    }
    const elsewhere = new Set(clay.made.things.filter((t) => !t.gone && t.workspace !== clay.workspace).map((t) => t.workspace));
    if (elsewhere.size) clay.io.say(`An earlier run also left things in another workspace (${[...elsewhere].join(", ")}). Run Part C with that client to remove them.`);
    let others = 0;
    const strays: string[] = [];
    let cursor = "";
    do {
      const args = ["workflows", "list", "--limit", "200", ...(cursor ? ["--cursor", cursor] : [])];
      const a = clay.run([], args, { quiet: true });
      if (a.exitCode !== 0) throw new StopPart(`Clay didn't list this workspace's workflows, so whether it is a test workspace is unknown: ${gave(a)} Nothing was written.`);
      const unknown = data(a).filter((w) => !clay.made.owns("workflow", text(w.id), clay.workspace));
      const named = unknown.filter((w) => text(w.name).startsWith(NAMED));
      strays.push(...named.map((w) => `workflow ${text(w.id)} "${text(w.name)}"`));
      others += unknown.length - named.length;
      const after = text(obj(a.json).cursor);
      cursor = after === cursor ? "" : after;
    } while (cursor);
    this.strays = strays.length;
    if (strays.length) {
      clay.io.say(`\nAn earlier Part C made these, but this script has no record of them, so it doesn't remove them. Delete them in Clay:\n${strays.map((s) => `  ${s}`).join("\n")}`);
      if (!credits.runs.length && !credits.finished) credits.lose();
    }
    if (others) {
      clay.io.say(`\nThis workspace holds ${others} workflow${others === 1 ? "" : "s"} this script didn't make. Part C is meant for a test workspace.`);
      if (!(await yes(clay.io, "Write to it anyway, next to those?"))) throw new StopPart("Stopped: this workspace holds other workflows, and you didn't agree to write next to them. Nothing was written.");
    }
    const used = credits.counted;
    if (credits.lost) {
      clay.io.say("\nPart C ran in this workspace before, but the record of what it used is missing. It may have used all of its credits.");
      if (!(await yes(clay.io, `Allow ${MOST_CREDITS} new credits?`))) throw new StopPart("Stopped: you didn't allow new credits. Nothing was run.");
      credits.startOver();
    } else if (used > 0) {
      clay.io.say(`\nSince ${credits.since.slice(0, 10)} Part C used or reserved ${used} credits here, so ${Math.max(0, MOST_CREDITS - used)} of ${MOST_CREDITS} are left.`);
      // A run that was cut off goes on with what is left. Only a finished one can be followed by a new one.
      if (credits.finished && (await yes(clay.io, `Allow ${MOST_CREDITS} new credits for this run?`))) credits.startOver();
    } else if (credits.finished || !credits.runs.length) credits.startOver();
    credits.finished = false;
  }

  async all(): Promise<void> {
    // A run that is killed from here on may leave things in Clay, whatever C9 said before.
    this.rec.ahead(CHECKS_C.cleanup, { verdict: "couldn't tell", why: "Part C began and never reached its clean-up, so things of it may still be in Clay. Run Part C again: it removes them first." });
    const setup: Ran[] = [];
    const began = Date.now();
    const C = CHECKS_C;
    try {
      await this.clay.agree([
        ["budgets", "list"], `clay workflows create --name '${this.name("refused")}'`, `clay workflows create --name '${this.name("main")}'`,
        "clay workflows triggers create, nodes create and estimate-credits on those two",
      ], "First, two throwaway workflows. Making them costs nothing, and nothing runs yet.");
      await this.setUp(setup);
    } catch (e) {
      if (!(e instanceof NotRun)) throw e;
      this.clay.io.say(`  ${e.message}`);
      // A no is the person's. Anything else went wrong, though every earlier result may stay.
      if (!(e instanceof Skipped)) this.rec.failed = true;
      for (const c of Object.values(C).filter((x) => x !== C.cleanup)) {
        this.rec.skip(c, { verdict: "couldn't tell", why: `The throwaway workflows weren't made. ${e.message}`, ran: setup, seconds: Math.round((Date.now() - began) / 1000) });
      }
      return this.cleanUp();
    }
    await this.rec.run(C.held, (ran) => this.held(ran));
    await this.rec.run(C.source, (ran) => this.source(ran));
    await this.rec.run(C.failing, (ran) => this.failed(ran));
    await this.rec.run(C.refused, (ran) => this.refused(ran));
    // A post to the unpublished webhook now, while it is unpublished. Whether it ran is read after C6.
    this.clay.io.say(`\n── ${C.unpublished.id}  first half: the post. Its answer comes after ${C.pause.id}`);
    const posting: Ran[] = [];
    const no = await this.postToDraft(posting).then(() => null, (e: unknown) => {
      if (e instanceof NotRun) return e;
      throw e;
    });
    if (no) this.clay.io.say(`  ${no.message}`);
    await this.rec.run(C.late, (ran) => this.late(ran));
    await this.rec.run(C.pause, (ran) => this.pausing(ran));
    await this.rec.run(C.unpublished, (ran) => {
      ran.push(...posting);
      if (no) throw no;
      return this.unpublished();
    });
    await this.rec.run(C.snapshot, (ran) => this.snapshot(ran));
    await this.rec.run(C.schedule, (ran) => this.schedule(ran));
    await this.rec.run(C.milliseconds, (ran) => this.milliseconds(ran));
    // Last, because it is the one whose price depends most on how Clay counts steps.
    await this.rec.run(C.repeat, (ran) => this.repeated(ran));
    await this.cleanUp();
  }

  private async held(ran: Ran[]): Promise<Outcome> {
    const m = this.ready();
    await this.clay.agree([
      ["workflows", "test-data", "add", m.wf, "--trigger", m.trigger, "--rows", '[{"inputs":{"check":"row one"},"label":"check"}]'],
      `clay workflows test-data run ${m.wf} --trigger ${m.trigger} --rows <the row just added>`,
    ], `${this.noBudget && `${this.noBudget}\n  `}One made-up row, and one test run of it. Clay should hold the run and ask.`);
    const row = await this.addRow(ran, m.wf, m.trigger, '[{"inputs":{"check":"row one"},"label":"check"}]');
    const run = await this.spend(m.wf, "the test run", "row one");
    const a = this.clay.run(ran, ["workflows", "test-data", "run", m.wf, "--trigger", m.trigger, "--rows", row]);
    const id = this.began(run, a);
    if (!id) return { verdict: "couldn't tell", why: a.exitCode === 0 ? "Clay ran the test without asking you first, so there was no request to read." : `Clay neither ran nor held the test: ${gave(a)}` };
    const seen = readRequest(obj(need(this.clay.run(ran, ["approvals", "get", id]), "show the request").json), m.wf, row);
    const missing = [!TEST_RUN_ACTIONS.has(seen.action) && `a test action gw knows (it says ${seen.action || "none"})`, !seen.ours && "its workflow", !seen.rows && "its row"].filter(Boolean);
    const shows = missing.length ? `The held test does NOT show ${missing.join(", ")}` : `The held test is ${seen.action} and names its workflow and its row; sourceRunId is ${seen.source}`;
    const { request: approved, answer } = await this.approve(ran, id, "Approving starts this one run:");
    run.id ??= runId(approved.result);
    this.credits.save();
    const refused = refusedAfterApproval(approved);
    if (missing.length) return { verdict: "fail", why: `${shows}.` };
    if (approved.decision !== "approved" || refused) return { verdict: "couldn't tell", why: `${shows}. The approval ${refused ? `wasn't carried out (${refused.said})` : `gave no clear answer (${said(answer)})`}, so its run id is unknown. Run this part again.` };
    return { verdict: run.id ? "pass" : "fail", why: `${shows}. Approving it ${run.id ? "answered with the run's id" : "did NOT answer with a run's id"}.` };
  }

  private async source(ran: Ran[]): Promise<Outcome> {
    const m = this.ready();
    const args = ["workflows", "nodes", "test", m.wf, m.step, "--inputs", '{"check":"fail"}'];
    await this.clay.agree([args], "A test of one step, with an input its code fails on. When Clay holds it, only the request is read here; C11 asks before it runs.");
    const run = await this.spend(m.wf, "the step test", "fail");
    const a = this.clay.run(ran, args);
    const id = this.began(run, a);
    this.failing = { run, held: id };
    if (!id) return { verdict: "couldn't tell", why: a.exitCode === 0 ? "Clay ran the step test without asking you first, so there was no request to read." : `Clay neither ran nor held the step test: ${gave(a)}` };
    const seen = readRequest(obj(need(this.clay.run(ran, ["approvals", "get", id]), "show the request").json), m.wf);
    const keys = Object.keys(seen.input);
    if (!seen.action || !keys.length) return { verdict: "couldn't tell", why: `The request shows no ${seen.action ? "input" : "action"}, so what it holds is unknown. Hand the result file to an agent.` };
    const rule = Object.hasOwn(SINGLE_NODE_TESTS, seen.action) ? SINGLE_NODE_TESTS[seen.action] : undefined;
    if (!rule) return { verdict: "fail", why: `Clay calls a held step test ${seen.action}, which gw doesn't take for one.` };
    const strange = keys.filter((k) => !rule.keys.includes(k)).map((k) => (/^\w{1,40}$/.test(k) ? k : "an odd key"));
    const wrong = [
      strange.length && `holds keys gw doesn't know (${strange.join(", ")})`, !seen.ours && "doesn't name its workflow", seen.input[rule.node] !== m.step && `doesn't name its step in ${rule.node}`,
      seen.source === "an id" && "names a source run, though none was given",
    ].filter(Boolean);
    if (wrong.length) return { verdict: "fail", why: `The request ${wrong.join(", and ")}, so gw refuses it.` };
    return { verdict: "pass", why: `sourceRunId is ${seen.source === "null" ? "there and null" : seen.source} for a test without a source run, and gw knows every key of the request.` };
  }

  private async failed(ran: Ran[]): Promise<Outcome> {
    const m = this.ready();
    if (!this.failing) throw new Skipped("Not run: the step test of C2 wasn't started.");
    const { run, held } = this.failing;
    if (held) {
      // It was counted when it was made. What Clay has charged since may have used up its room.
      await this.room(() => 0);
      const { request: approved, answer } = await this.approve(ran, held, "Approving runs that one step, which then fails:");
      run.id ??= runId(approved.result);
      this.credits.save();
      const refused = refusedAfterApproval(approved);
      if (approved.decision !== "approved" || refused) return { verdict: "couldn't tell", why: `The approval ${refused ? `wasn't carried out (${refused.said})` : `gave no clear answer (${said(answer)})`}, so there is no run to look at. Run this part again.` };
      if (!run.id) return { verdict: "fail", why: "The approved step test answered without a run id." };
    }
    if (!run.id) return { verdict: "couldn't tell", why: "Clay didn't start the step test, so there is no run to look at." };
    const done = await this.ended(ran, run.id);
    if (!done) return { verdict: "couldn't tell", why: `The run of the step test hadn't ended after ${this.wait.appear / 1000} seconds.` };
    // Clay can list a run a few seconds late.
    let at = -1;
    for (const began = Date.now(); ; await pause(this.wait.every)) {
      at = this.runs().findIndex((r) => r.runId === run.id);
      if (at >= 0 || Date.now() - began >= this.wait.appear) break;
    }
    this.clay.run(ran, ["workflows", "runs", "list", m.wf, "--limit", "50"]);
    const step = list(done.nodes).find((n) => n.nodeId === m.step);
    const facts = `The run is ${text(done.status)}, its step is ${step ? text(step.status) || "without a status" : "not in it"}${step ? `, ${Array.isArray(step.errors) && step.errors.length ? "with" : "without"} its error` : ""}, and it is ${at < 0 ? "NOT in the run list" : at === 0 ? "the newest in the run list" : `number ${at + 1} in the run list, not the newest`}.`;
    return { verdict: done.status === "failed" && step?.status === "failed" && at === 0 ? "pass" : "fail", why: facts };
  }

  private async refused(ran: Ran[]): Promise<Outcome> {
    this.ready();
    const args = ["workflows", "publish", this.other!, "--no-launch-sequences"];
    await this.clay.agree([["workflows", "graph", "validate", this.other!], args, `${shown(args)}   (once more, only if Clay holds the first)`, "clay approvals deny <the request of the second publish, if it is a new one>"], "A draft that nothing starts, so Clay should refuse to publish it. If Clay publishes it, nothing can run either. A second publish shows whether Clay makes a second request; that one is denied at once.");
    const { valid } = obj(this.clay.run(ran, ["workflows", "graph", "validate", this.other!]).json);
    const p = await this.change(ran, args, "publishing the broken draft");
    const refusal = p.held ? refusedAfterApproval(p.request!) : null;
    let second = "";
    if (p.held) {
      const again = this.request(this.clay.run(ran, args), "the second publish of the broken draft");
      second = again === undefined ? " A second publish wasn't held." : again === p.held ? " A second publish got the SAME request." : " A second publish got a new request.";
      if (again && again !== p.held) deny(this.clay, ran, again);
    }
    if (p.done) return { verdict: "fail", why: `Clay published a draft that nothing starts.${second}` };
    // Held or not, gw reads the same two things: that the draft is invalid (400 and 422 are exit 2), and why.
    const status = refusal?.status ?? 0;
    const invalid = p.held ? status === 400 || status === 422 : p.first.exitCode === 2;
    const code = p.held ? refusal?.code : p.first.error?.code;
    const how = p.held ? (refusal ? `Clay held it and refused it once approved: ${refusal.said}` : `Clay held it, and the approval gave no clear answer (${said(p.answer!)})`) : `Clay refused it with ${said(p.first)}`;
    if (!invalid) return { verdict: "couldn't tell", why: `${how}. That doesn't say the draft is at fault.${second} ${p.held ? "Hand the result file to an agent." : next(p.first)}` };
    if (valid !== false) return { verdict: "couldn't tell", why: `${how}, but Clay's own validation ${valid === true ? "calls the draft valid" : "gave no answer"}, so the draft may not be why.${second} Hand the result file to an agent.` };
    const good = code === "validation_error" && (p.held ? refusal!.message : p.first.error?.message !== "no message");
    return { verdict: good ? "pass" : "fail", why: `${how}${good ? ", with a reason" : ", which gw doesn't take for a refused draft"}. Clay's own validation fails too.${second}` };
  }

  /** Posts one made-up row, told apart from the others by its value. */
  private async send(ran: Ran[], what: string): Promise<{ run: Run; status: number }> {
    const m = this.ready();
    const row = `${what}-${this.token}`;
    const run = await this.spend(m.wf, `the post "${what}"`, row);
    const status = await post(m.url, row);
    ran.push({ command: `POST to the webhook (${what})`, exitCode: 0, answer: http(status) });
    return { run, status };
  }

  private async postToDraft(ran: Ran[]): Promise<void> {
    const m = this.ready();
    if (!m.url) throw new NotRun("Clay gave the draft's webhook no usable address yet, so nothing can be posted to it.");
    await this.clay.agree([`curl -X POST <the throwaway webhook> -d '{"check":"unpublished"}'`], "One post to a webhook that was never published.");
    this.draftPost = await this.send(ran, "unpublished");
  }

  /** How long to watch before no run means none comes: three times what a real one took. */
  private get watch(): number {
    return Math.max(this.wait.absent, (this.shows ?? 0) * 3_000);
  }
  private unread(n: number): Outcome {
    return { verdict: "couldn't tell", why: `Clay lists ${n} run${n === 1 ? "" : "s"} that can't be tied to a post, so which post started what is unknown. Run this part again.` };
  }

  private async unpublished(): Promise<Outcome> {
    const { run, status } = this.draftPost!;
    const waited = () => Date.now() - Date.parse(run.at);
    const { after, strange } = await this.came(run, Math.max(0, this.watch - waited()));
    if (after !== null) return { verdict: "fail", why: `The post to the unpublished webhook got ${http(status)} and started a run.` };
    if (!took(status) && !turnedAway(status)) return { verdict: "couldn't tell", why: `The post got ${http(status)}, ${LOST_POST}` };
    if (this.shows === undefined) return { verdict: "couldn't tell", why: `No run is listed, but ${CHECKS_C.pause.id} didn't measure how long a real one takes to show, so that proves nothing. Run this part again.` };
    if (strange) return this.unread(strange);
    this.credits.close(run);
    return { verdict: "pass", why: `The post got ${http(status)}, and ${Math.round(waited() / 1000)} seconds later it had started no run. A live one showed after ${Math.ceil(this.shows)}.` };
  }

  private async late(ran: Ran[]): Promise<Outcome> {
    const m = this.ready();
    const publish = ["workflows", "publish", m.wf, "--no-launch-sequences"];
    const edit = ["workflows", "nodes", "update", m.wf, m.step, "--input", '{"name":"Answer, edited late"}'];
    await this.clay.agree([publish, edit], "Publishing the working draft. If Clay holds it, the draft is edited before you approve.");
    const first = this.clay.run(ran, publish);
    const id = this.request(first, "publishing the working draft");
    if (!id) return { verdict: "couldn't tell", why: first.exitCode === 0 ? "Clay published without asking you first, so there was no moment between the request and the approval." : `Clay didn't publish it: ${gave(first)}` };
    need(this.clay.run(ran, edit), "edit the draft");
    const { request, answer } = await this.approve(ran, id, "The draft was edited after this request was made. Approving it now shows which one goes live:");
    const live = obj(need(this.clay.run(ran, ["workflows", "get", m.wf]), "show the workflow").json).publishedSnapshotId;
    const refused = refusedAfterApproval(request);
    if (refused) {
      return DRAFT_CHANGED.has(refused.code) && typeof live !== "string"
        ? { verdict: "pass", why: `Clay refused the approval because the draft had changed (${refused.said}), and nothing went live.` }
        : { verdict: "couldn't tell", why: `Clay didn't carry out the approval (${refused.said}), which doesn't say the draft had changed. Run this part again. If the code is the same, hand the result file to an agent.` };
    }
    if (typeof live !== "string") return { verdict: "couldn't tell", why: `Clay shows no published version after the approval (${said(answer)}). Run this part again. If the code is the same, hand the result file to an agent.` };
    const steps = list(obj(need(this.clay.run(ran, ["workflows", "snapshots", "get", m.wf, live]), "show what is live").json).nodes).map((n) => text(n.name));
    if (steps.includes("Answer, edited late")) return { verdict: "fail", why: "The later edit went live, though the approval was asked for before it." };
    return steps.includes("Answer") ? { verdict: "pass", why: "The draft as it was when the request was made went live; the later edit didn't." } : { verdict: "couldn't tell", why: "The live version shows neither step name. Hand the result file to an agent." };
  }

  /** The working workflow, published and live. Clay may hold the publish. */
  private async live(ran: Ran[]): Promise<void> {
    const m = this.ready();
    if (this.status() === "live") return;
    const args = ["workflows", "publish", m.wf, "--no-launch-sequences"];
    await this.clay.agree([args], "The workflow isn't live yet:");
    const p = await this.change(ran, args, "publishing the working draft");
    const refused = p.held ? refusedAfterApproval(p.request!) : null;
    if (!p.done || this.status() !== "live") throw new NotRun(`The throwaway workflow couldn't be made live (${refused?.said ?? said(p.first)}). Run this part again. If the code is the same, hand the result file to an agent.`);
  }

  private async pausing(ran: Ran[]): Promise<Outcome> {
    const m = this.ready();
    if (!m.url) throw new NotRun("Clay gave the webhook no usable address, so nothing can be posted to it.");
    await this.live(ran);
    const set = (status: string) => ["workflows", "triggers", "update", m.trigger, "--input", JSON.stringify({ status })];
    await this.clay.agree([`curl -X POST <the throwaway webhook> -d '{"check":"live"}'`, set("paused"), `curl -X POST <the same> -d '{"check":"paused"}'`, set("live"), `curl -X POST <the same> -d '{"check":"resumed"}'`], "Three posts: while live, while paused, and after resuming. At most three runs.");
    const lost = (what: string, status: number): Outcome => ({ verdict: "couldn't tell", why: `The post ${what} got ${http(status)}, ${LOST_POST}` });
    const live = await this.send(ran, "live");
    if (!took(live.status)) return lost("while live", live.status);
    const shows = (await this.came(live.run, this.wait.appear)).after;
    if (shows === null) return { verdict: "couldn't tell", why: `Even while live, the post (${http(live.status)}) showed no run in ${this.wait.appear / 1000} seconds. Run this part again.` };
    this.shows = shows;
    const paused = await this.change(ran, set("paused"), "pausing the webhook");
    if (!paused.done) return { verdict: "couldn't tell", why: `Clay didn't pause the webhook: ${gave(paused.first)}` };
    const reads = this.status();
    const during = await this.send(ran, "paused");
    if (!took(during.status) && !turnedAway(during.status)) return lost("while paused", during.status);
    const ranPaused = (await this.came(during.run, this.watch)).after !== null;
    const resumed = await this.change(ran, set("live"), "resuming the webhook");
    if (!resumed.done) return { verdict: "couldn't tell", why: `It paused (reads back as ${reads}), but Clay didn't resume it: ${gave(resumed.first)}` };
    const back = this.status();
    const after = await this.send(ran, "resumed");
    if (!took(after.status)) return lost("after resuming", after.status);
    const again = (await this.came(after.run, Math.max(this.wait.appear, this.watch))).after;
    // What was posted while paused may run only now, and later than the new post.
    const end = await this.came(during.run, ranPaused ? 0 : this.watch);
    const problems = [
      reads !== "paused" && `after the pause it reads back as ${reads || "nothing"}`,
      ranPaused && `a post while paused (${http(during.status)}) started a run`,
      !ranPaused && end.after !== null && "resuming also ran what was posted while paused",
      back !== "live" && `after resuming it reads back as ${back || "nothing"}`,
      again === null && `a post after resuming (${http(after.status)}) showed no run in ${Math.round(Math.max(this.wait.appear, this.watch) / 1000)} seconds`,
    ].filter(Boolean);
    if (problems.length) return { verdict: "fail", why: `${problems.join("; ")}.` };
    if (end.strange) return this.unread(end.strange);
    this.credits.close(during.run);
    return { verdict: "pass", why: `Live, a post showed its run in ${Math.ceil(shows)} s. Paused, it got ${http(during.status)} and started none. Resumed, a new post runs, and what was posted while paused still hadn't run ${Math.round((Date.now() - Date.parse(during.run.at)) / 1000)} s after it was sent.${resumed.held ? " Clay asked before resuming." : ""}` };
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
      outputSchema: { got: { type: "string", description: "got" } }, code: `def handler(context):\n    if context.item == "bad":\n        raise ValueError("${MARK}")\n    return {"got": context.item}\n`, incomingEdges: [{ sourceNode: trigger }],
    });
    const after = (repeat: string) => ({
      nodeType: "code", name: "What comes after", inputSchema: { type: "object", properties: { all: { type: "object", sourceNodeId: repeat, sourcePath: "$" } } },
      outputSchema: { seen: { type: "string", description: "seen" } }, code: 'import json\n\ndef handler(context):\n    return {"seen": json.dumps(context.get_input("all"))}\n', incomingEdges: [{ sourceNode: repeat }],
    });
    await this.clay.agree([
      ["workflows", "create", "--name", name, ...this.budget], "clay workflows triggers create, estimate-credits and test-data add on it: a webhook, its price, and one made-up row",
      `clay workflows nodes create <it> --input '${JSON.stringify(each("<the webhook>"))}'`, `clay workflows nodes create <it> --input '${JSON.stringify(after("<Each item>"))}'`,
      "clay workflows test-data run <it> --trigger <the webhook> --rows <the row>",
    ], "A third throwaway workflow: one row of three items, the second of which fails. It is never published.");
    const wf = await this.make(ran, "workflow", name, ["workflows", "create", "--name", name, ...this.budget]);
    const { trigger, node } = this.webhook(ran, wf, { items: { type: "array", items: { type: "string" } } });
    const step = (input: Obj, what: string) => text(obj(need(this.clay.run(ran, ["workflows", "nodes", "create", wf, "--input", JSON.stringify(input)]), what).json).nodeId);
    const repeat = step(each(node), "add a Repeat");
    const next = step(after(repeat), "add the step after it");
    // Clay prices a Repeat for one item, so the other two are added here.
    const [whole, one] = [this.estimate(ran, wf), this.estimate(ran, wf, repeat)];
    if (whole !== null && one !== null) this.price.set(wf, whole + (ITEMS.length - 1) * one);
    const row = await this.addRow(ran, wf, trigger, rows);
    const run = await this.spend(wf, "the test run of the Repeat", ITEMS[2]!);
    const args = ["workflows", "test-data", "run", wf, "--trigger", trigger, "--rows", row];
    const first = this.clay.run(ran, args);
    const held = this.began(run, first);
    if (held) run.id ??= runId((await this.approve(ran, held, "Clay holds this and asks you to approve the test run:")).request.result);
    this.credits.save();
    const id = run.id;
    if (!id) throw new NotRun(held ? "Clay didn't start the approved test run, or gave no id for it. Run this part again." : `Clay didn't start the test run, or gave no id for it: ${gave(first)}`);
    const done = await this.ended(ran, id);
    if (!done) return { verdict: "couldn't tell", why: `The run hadn't ended after ${this.wait.appear / 1000} seconds.` };
    const steps = data(need(this.clay.run(ran, ["workflows", "runs", "steps", wf, id]), "show the run's steps"));
    const parent = steps.find((s) => s.nodeId === repeat && s.stepType !== "entry");
    if (parent?.status === "failed") return { verdict: "fail", why: "One failing item failed the whole Repeat, though it is set to ignore errors." };
    const seen = [...within(steps.find((s) => s.nodeId === next)?.stepOutputs)].map((o) => o.seen).find((x) => typeof x === "string") as string | undefined;
    let got: unknown;
    try {
      got = JSON.parse(seen ?? "null");
    } catch {
      /* cut, or in another form: not readable */
    }
    const became = handedOn(got);
    if (became === null || done.status !== "completed") return { verdict: "couldn't tell", why: `The run is ${text(done.status)}, and what the next step got ${became === null ? "isn't readable" : "is no proof then"}. Hand the result file to an agent.` };
    if (became === "as it came in") return { verdict: "couldn't tell", why: "The failing item came out as it went in, so it may not have failed. Hand the result file to an agent." };
    return { verdict: became === "left out" ? "pass" : "fail", why: `In what the next step got, the failing item is ${became === "left out" ? "left out: two results for three items" : became === "empty" ? "handed on empty: three results for three items" : "handed on with something in its place"}. The run is ${text(done.status)}.` };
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
    const id = await this.make(ran, "audience", this.name("dates"), args);
    const back = need(this.clay.run(ran, ["audiences", "get", id]), "show the audience");
    const read = [...within(obj(back.json).filter)].find((x) => x.operator === "Before")?.value;
    if (read === value) return { verdict: "pass", why: "The date reads back with its milliseconds." };
    const same = typeof read === "string" && Math.floor(Date.parse(read) / 1000) === Math.floor(Date.parse(value) / 1000);
    return { verdict: "fail", why: same ? "The date reads back without its milliseconds, or in another form." : "The date reads back as another moment, or not at all." };
  }

  /** Waits until Clay's charges are final, as far as they can be, and writes down what they come to. */
  private async closeBooks(): Promise<void> {
    this.charges();
    if (this.waiting()) this.clay.io.say(`\nWaiting until Clay's charges are final (up to ${Math.ceil((this.wait.settle + this.wait.appear) / 1000)} seconds) …`);
    for (const until = Date.now() + this.wait.settle + this.wait.appear; this.waiting() && Date.now() < until; this.charges()) await pause(this.wait.every);
    this.sayCredits();
  }
  private sayCredits(): void {
    const { charged, counted } = this.credits;
    this.rec.credits(charged, counted, MOST_CREDITS);
    this.clay.io.say(`\nCredits: Clay charged ${charged} for Part C's runs so far.${counted > charged ? ` Not every charge is final, so it may become ${counted}.` : ""}${charged > MOST_CREDITS ? ` That is more than ${MOST_CREDITS}: Clay charged more than its own price.` : ""}`);
  }
  /** A run Clay only ever held, whose request is denied by now, cost nothing. */
  private neverRan(): void {
    for (const r of this.credits.open.filter((x) => x.held)) {
      const request = this.clay.made.things.find((t) => t.kind === "request" && t.id === r.held);
      if (request?.denied) this.credits.close(r);
      // Decided by somebody else, so it may have run: it keeps counting at the most it can cost.
      else if (request?.gone) delete r.held;
    }
    this.credits.save();
  }

  /** The costs are read first: Clay may not show the runs of a workflow that is gone. */
  private async cleanUp(): Promise<void> {
    await this.closeBooks();
    const before = this.credits.counted;
    const { verdict } = await this.rec.run(CHECKS_C.cleanup, async (ran) => {
      const o = await removeMade(this.clay, ran, this.wait);
      const { made, workspace } = this.clay;
      const elsewhere = made.things.some((t) => !t.gone && t.kind !== "trigger" && t.workspace !== workspace);
      if (this.strays && o.verdict === "pass") return { verdict: "couldn't tell", why: `${o.why} But when this run began, ${this.strays} more workflow${this.strays === 1 ? "" : "s"} of an earlier Part C ${this.strays === 1 ? "was" : "were"} there, which this script has no record of. Delete what is named ${NAMED} in Clay, then run Part C again.` };
      return elsewhere && o.verdict === "pass" ? { verdict: "couldn't tell", why: `${o.why} But an earlier run left things in another client's workspace. Run Part C with that client: it removes them first.` } : o;
    });
    this.told = true;
    this.neverRan();
    if (this.credits.counted !== before) this.sayCredits();
    if (verdict !== "fail" || this.clay.simulated) this.credits.finished = true;
  }

  /** The part stopped midway and may not ask Clay any more: what is still there, from the list, and what to do. */
  leave(): void {
    const left = this.clay.made.left(this.clay.workspace).filter((t) => t.kind !== "trigger");
    if (this.told || !left.length) return;
    this.told = true;
    this.clay.io.say("\nPart C stopped before its clean-up. Still in Clay, as far as this script knows:");
    for (const t of left) this.clay.io.say(`  ${where(t)}`);
    this.sayCredits();
    this.rec.keep(CHECKS_C.cleanup, { verdict: "fail", why: `Part C stopped before its clean-up, so ${left.length} thing${left.length === 1 ? "" : "s"} may still be in Clay. Open the same workspace again (gw client login) and run Part C: it removes them before anything else.`, ran: [], seconds: 0 });
  }
}

export const where = (t: MadeThing): string => `${t.kind} ${t.id ?? "(Clay never gave its id)"} "${t.name}"`;
/** Clay can list a new thing late. After ten minutes only a look in Clay itself can say more. */
const settledAge = (t: MadeThing): boolean => Date.now() - Date.parse(t.at) > 600_000;

/** One look for the exact name written down before the call. Not `sure`: Clay couldn't be read, or has the name twice. */
function lookFor(clay: Clay, t: MadeThing): { id: string | null; sure: boolean } {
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

/** Finds what a lost answer hid: it can show up seconds later. */
async function findByName(clay: Clay, t: MadeThing, wait: Waits): Promise<"there" | "not there" | "unknown"> {
  for (const began = Date.now(); ; await pause(wait.every)) {
    const found = lookFor(clay, t);
    if (found.id) {
      t.id = found.id;
      clay.made.save();
      return "there";
    }
    if (Date.now() - began >= wait.absent) return found.sure ? "not there" : "unknown";
  }
}

/** Says no to a held request. Only Clay's own "denied" means that what it held never happens. */
function deny(clay: Clay, ran: Ran[], id: string): boolean {
  const a = clay.run(ran, ["approvals", "deny", id]);
  const t = clay.made.things.find((x) => x.kind === "request" && x.id === id);
  const denied = a.exitCode === 0 && obj(a.json).decision === "denied";
  if (t && denied) t.denied = true;
  // One that was decided meanwhile needs nothing more either, but what it held may have happened.
  if (t && (denied || a.error?.code === "conflict" || a.exitCode === 6)) t.gone = true;
  clay.made.save();
  return denied;
}

/** Removes what this script made in this workspace, each by its id and only while it still has the name it was given. */
export async function removeMade(clay: Clay, ran: Ran[], wait: Waits): Promise<Outcome> {
  const mine = () => clay.made.left(clay.workspace);
  // In another workspace nothing of this would be found, and it would all look gone.
  if (mine().length && clay.whoami().id !== clay.workspace) throw new StopPart("This login now opens another workspace, so nothing was removed.");
  for (const t of mine().filter((x) => !x.id)) {
    clay.io.say(`  Clay never said whether it made "${t.name}". Looking for it …`);
    if ((await findByName(clay, t, wait)) !== "not there" || !settledAge(t)) continue;
    clay.io.say(`  Clay never listed the ${t.kind} "${t.name}". Look for that name among the ${t.kind}s in Clay yourself. If you see it, ${t.kind === "audience" ? "archive" : "delete"} it.`);
    if (/^\s*gone\s*$/i.test((await clay.io.ask(`  Once you have looked and no ${t.kind} has that name, type gone. Anything else keeps it on the list: `)) ?? "")) {
      t.gone = true;
      clay.looked++;
    }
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
      if (t.kind === "request") {
        if (deny(clay, ran, t.id!)) for (const x of mine()) if (x.held === t.id) x.gone = true;
        clay.made.save();
        continue;
      }
      const get = () => clay.run([], [t.kind === "workflow" ? "workflows" : "audiences", "get", t.id!], { quiet: true });
      let now = get();
      // A thing just made can show up late: only one that stays away is gone.
      for (const began = Date.now(); now.exitCode === 6 && Date.now() - began < wait.absent; now = get()) await pause(wait.every);
      if (now.exitCode === 6 && clay.gone(t.kind as "workflow" | "audience", t.id!)) {
        t.gone = true;
        clay.made.save();
        continue;
      }
      if (now.exitCode !== 0 || obj(now.json).name !== t.name) {
        clay.io.say(`  Left alone: ${t.id} couldn't be read, or no longer has the name this script gave it.`);
        continue;
      }
      const a = clay.run(ran, how(t));
      const held = heldId(a);
      let sent = a.exitCode === 0;
      if (held) {
        const request = clay.made.add({ kind: "request", id: held, name: `removing ${t.name}`, workspace: clay.workspace });
        const go = await clay.agree([["approvals", "approve", held]], "Clay asks you to approve this removal:").then(() => true, (e: unknown) => {
          if (e instanceof NotRun) return false;
          throw e;
        });
        if (go) {
          const done = clay.run(ran, ["approvals", "approve", held]);
          if (done.exitCode === 0 || done.error?.code === "conflict") request.gone = true;
          sent = done.exitCode === 0 && !refusedAfterApproval(obj(done.json));
        } else deny(clay, ran, held);
      }
      if (t.kind === "audience" && sent) t.gone = true;
      for (const began = Date.now(); !t.gone; await pause(wait.every)) {
        if (clay.gone(t.kind as "workflow" | "audience", t.id!)) t.gone = true;
        else if (!sent || Date.now() - began >= wait.absent) break;
      }
      clay.made.save();
    }
  }
  // A trigger goes with its workflow.
  if (!mine().some((t) => t.kind === "workflow")) for (const t of mine()) if (t.kind === "trigger") t.gone = true;
  clay.made.save();
  const left = mine().filter((t) => t.kind !== "trigger");
  const there = left.filter((t) => t.id);
  for (const t of left) clay.io.say(`  ${t.id ? "STILL THERE" : "MAY BE THERE"}: ${where(t)}`);
  if (there.length) return { verdict: "fail", why: `${there.length} of the things this script made are still there: ${there.map((t) => t.kind).join(", ")}.${agreed ? "" : " You didn't agree to remove them."} Their names are on your screen. Run Part C again and say yes to the clean-up, or delete them by hand in Clay.` };
  const old = left.filter(settledAge);
  if (old.length) return { verdict: "couldn't tell", why: `${old.map((t) => `Clay never listed the ${t.kind} "${t.name}". If you see it in Clay, ${t.kind === "audience" ? "archive" : "delete"} it.`).join(" ")} Then run Part C again and type gone when it asks.` };
  if (left.length) return { verdict: "couldn't tell", why: `Everything Clay confirmed is gone, but Clay never said whether it made ${left.length} more, and a look for ${left.length === 1 ? "it" : "them"} settled nothing. Run Part C again in ten minutes: it looks again first.` };
  return { verdict: "pass", why: `Every workflow this script made is deleted. Clay keeps two things out of sight: the audience, archived, and the approval requests this script knows of, all decided or denied, so they start nothing.${clay.looked ? ` For ${clay.looked} of them, which Clay never listed, that is what you saw in Clay.` : ""}` };
}
