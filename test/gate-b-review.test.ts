/**
 * An approval of Gate B covers what the person was shown (ORCHID-752): the hash of a review holds what Clay showed of
 * the draft's steps then, and approving reads them again.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, setSystemTime, spyOn, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClayTwin, twinCatalog } from "../src/clay/twin.ts";
import { advance } from "../src/core/engine.ts";
import { gateReview, loadApproval, openReview, reviewGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { marked } from "../src/core/gate-block.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideRead as decideGate, readBy, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(180_000);

let t: TempFactory;
let atGateB: string;
let wf: string;
let agent: string;
const ref = { client: "acme", id: "gates" };
const suppress = twinCatalog().functions.find((x) => x.id === "function:t_suppress") as unknown as { columns: object[] };
const asShipped = [...suppress.columns];

const twin = (...args: string[]) => {
  const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};
/** The table function every sample draft calls gets one more column. */
const column = (actionKey: string, inputsBinding: object[] = []) =>
  void (suppress.columns = [...asShipped, { id: "f_new", name: "Post it", type: "action", settings: { actionPackageId: "pkg_x", actionKey, inputsBinding } }]);
const http = (url: string) => column("http-api-v2", [{ name: "method", formulaText: '"POST"' }, { name: "url", formulaText: JSON.stringify(url) }]);
/** The tools of the saved agent "Label it" runs. */
const tools = (...keys: string[]) => {
  const path = join(t.f.root, ".greenware", "twin", "state.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  state.claygents[agent].tools = keys.map((key) => ({ type: "integration", key, usesClayKey: true, config: null }));
  writeFileSync(path, JSON.stringify(state));
};

// One sample play, brought to Gate B once; each test starts from a copy of it.
beforeAll(async () => {
  t = tempFactory({ gold: true });
  const scripted = new ScriptedRunner("lookalikes");
  const runner: Runner = { name: "scripted", runStage: async (ctx: StageContext) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage !== "build") return r;
    const file = join(ctx.dir, "build.json");
    const b = JSON.parse(readFileSync(file, "utf8"));
    const spec = { name: "Label it", nodeType: "agent", agentName: "Labeller", agentPrompt: "Is this company a partner?", incomingEdges: [{ sourceNode: b.nodes[0].id }] };
    const id = twin("workflows", "nodes", "create", b.workflowId, "--input", JSON.stringify(spec)).nodeId as string;
    agent = `c_${id}`;
    b.nodes.push({ id, name: spec.name, nodeType: spec.nodeType });
    b.planDeltas.push({ kind: "node-added", node: spec.name, reason: "the test adds it" });
    writeFileSync(file, JSON.stringify(b));
    return r;
  } };
  createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: ref.id });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
  wf = snapshotOf(t.f, loadPlay(t.f, ref))!.workflowId;
  atGateB = mkdtempSync(join(tmpdir(), "gw-test-gate-b-"));
  cpSync(t.f.root, atGateB, { recursive: true });
});
beforeEach(() => {
  rmSync(t.f.root, { recursive: true, force: true });
  cpSync(atGateB, t.f.root, { recursive: true });
});
let clay: ReturnType<typeof spyOn> | undefined;
afterEach(() => {
  clay?.mockRestore();
  clay = undefined;
  setSystemTime();
  suppress.columns = [...asShipped];
});
afterAll(() => {
  rmSync(atGateB, { recursive: true, force: true });
  t.cleanup();
});

/** Clay from now on: every call is counted, the ones `lost` picks get no answer, and `says` can answer in its place. */
function watchClay(lost: (call: string, nth: number) => boolean = () => false, says: (call: string) => string | null = () => null): string[] {
  const calls: string[] = [];
  clay?.mockRestore();
  const real = ClayTwin.prototype.exec;
  clay = spyOn(ClayTwin.prototype, "exec").mockImplementation(function (this: ClayTwin, args: string[], ...rest: unknown[]) {
    const call = args.join(" ");
    calls.push(call);
    if (lost(call, calls.filter((c) => c === call).length)) return { exitCode: 1, stdout: "", stderr: JSON.stringify({ error: { code: "internal_error", message: "Clay is down" } }) } as never;
    const said = says(call);
    if (said !== null) return { exitCode: 0, stdout: said, stderr: "" } as never;
    return (real as (...a: unknown[]) => never).call(this, args, ...rest);
  } as never);
  return calls;
}
const GRAPH = () => `workflows graph get ${wf} --mode full`;

/** What a person reads: the review as `gw show` and the popup print it, and its hash. */
const read = () => {
  const review = reviewGate(t.f, ref, "B");
  return { hash: review.hash, text: gateReviewLines(t.f, loadPlay(t.f, ref), "B", review).map((l) => l.text).join("\n") };
};
/** Panes nobody opened for a decision: the board, the watch pane, the popup's list of gates. */
const panes = () => {
  const play = loadPlay(t.f, ref);
  return [gateReviewLines(t.f, play, "B").map((l) => l.text)].join("\n");
};
const approve = (hash?: string) => decideGate(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true, expectedArtifactHash: hash });
/** The refusal, or "approved". */
const outcome = (hash?: string): string => {
  try {
    readBy(() => approve(hash));
  } catch (e) {
    expect(loadApproval(t.f, ref, "B")).toBeNull();
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
    return (e as Error).message;
  }
  expect(loadApproval(t.f, ref, "B")).not.toBeNull();
  return "approved";
};
const REFUSED = "Gate B: nothing was approved, because Clay shows something other than the review you read:";
const LAST = "Gate B: nothing was approved, because Clay shows something other than the review last shown:";
const newHash = (refusal: string) => /--expect ([0-9a-f]{64})$/.exec(refusal)![1]!;
const POST = 'whose column "Post it" writes or sends outside Clay';


test("nothing changed: an hour of open panes reads nothing from Clay and keeps nothing, and the approval passes the first time, with the hash and without", () => {
  const kept = join(playDir(t.f, ref), ".greenware", "gate-review.json");
  const events = join(playDir(t.f, ref), "events.jsonl");
  for (const withHash of [true, false]) {
    const { hash } = read();
    const before = [readFileSync(kept, "utf8"), readFileSync(events, "utf8")];
    const calls = watchClay();
    for (let minute = 0; minute <= 60; minute += 5) {
      setSystemTime(new Date(Date.now() + 5 * 60_000));
      panes();
    }
    expect(calls).toEqual([]);
    expect([readFileSync(kept, "utf8"), readFileSync(events, "utf8")]).toEqual(before);
    // Reading the review again gives the same hash: nothing in it moves with the clock or with Clay's order.
    expect(read().hash).toBe(hash);
    expect(outcome(withHash ? hash : undefined)).toBe("approved");
    clay!.mockRestore();
    rmSync(t.f.root, { recursive: true, force: true });
    cpSync(atGateB, t.f.root, { recursive: true });
  }
  // Nobody opened a review: refused once, though nothing is news and Clay still shows what the play reached Gate B with.
  const unseen = outcome();
  expect(unseen).toStartWith("Gate B: nothing was approved, because you haven't been shown this review yet.\nThe review now:\n");
  expect(unseen).toContain("\nVERDICT\n");
  expect(unseen).toMatch(/--expect [0-9a-f]{64}/);
  expect(outcome()).toBe("approved");
});

test("a function that gains a Slack column after the review: the approval is refused also when the read after the draft check fails", () => {
  const { hash } = read();
  column("slack-send-message");
  // The check against Build's record reads the draft first; every later read of it gets no answer.
  watchClay((call, nth) => call === GRAPH() && nth > 1);
  let blind = "";
  for (let tries = 0; tries < 2; tries++) {
    const said = outcome(hash);
    expect(said).toContain("Clay gave no answer about the draft itself");
    expect(said).toContain("Greenware got no answer from Clay about the draft itself, also when it asked again. If you approve now, you approve without knowing what that does");
    blind = newHash(said);
    expect(blind).not.toBe(hash);
    watchClay((call, nth) => call === GRAPH() && nth > 1);
  }
  // Clay answers again: neither the first hash nor the one for "couldn't be read" covers the Slack post.
  clay!.mockRestore();
  for (const old of [hash, blind, hash, blind]) expect(outcome(old)).toContain(`${POST} (slack-send-message)`);
  expect(outcome(newHash(outcome(hash)))).toBe("approved");
});

test("only one part of the review can't be read on approving, the live triggers or what is behind a listed step: refused, and it names the part", () => {
  const { hash } = read();
  watchClay((call) => call.startsWith("workflows triggers list"));
  expect(outcome(hash)).toContain("Greenware got no answer from Clay about which triggers are live, also when it asked again");
  clay!.mockRestore();

  column("slack-send-message");
  const listed = read();
  expect(listed.text).toContain(`${POST} (slack-send-message)`);
  watchClay((call) => call.startsWith("tables columns get t_suppress"));
  const said = outcome(listed.hash);
  expect(said).toStartWith(REFUSED);
  expect(said).toContain("Clay gave no answer about the table function t_suppress");
});

test("Clay stays unreadable: the review names the part, asks a few times and no more, and approving that review is the person's choice", () => {
  const calls = watchClay((call) => call.startsWith("tables columns get t_suppress"));
  const { hash, text } = read();
  expect(text).toContain("Greenware got no answer from Clay about the table function t_suppress, also when it asked again. If you approve now, you approve without knowing what that does");
  const asked = calls.filter((c) => c.startsWith("tables columns get t_suppress")).length;
  expect([asked > 2, asked <= 5]).toEqual([true, true]);
  expect(panes()).toContain("got no answer from Clay about the table function t_suppress");
  expect(outcome(hash)).toBe("approved");
});

test("an empty answer, with exit 0, is no answer either: the review doesn't take it for a function without columns", () => {
  const { hash } = read();
  watchClay(() => false, (call) => (call.startsWith("tables columns get t_suppress") ? '{"data":[]}' : null));
  expect(outcome(hash)).toContain("got no answer from Clay about the table function t_suppress");
});

test("a read that fails once is asked again: the review is the same one, and the approval passes", () => {
  const { hash } = read();
  watchClay((call, nth) => call.startsWith("tables columns get t_suppress") && nth === 1);
  expect(outcome(hash)).toBe("approved");
});

test("a listed sender that now sends something else, or somewhere else: refused, and the review says what is different", () => {
  const step = (text: string, name: string) => text.split("\n").find((l) => l.replace(/^[ !]*/, "").startsWith(`"${name}"`))!;
  // Another action in the same column.
  column("slack-send-message");
  let was = read();
  column("add-contact-to-campaign");
  let said = outcome(was.hash);
  expect(said).toStartWith(REFUSED);
  expect(said).toContain(`\n- "Suppression check": now calls the table function t_suppress, ${POST} (add-contact-to-campaign). Before: calls the table function t_suppress, ${POST} (slack-send-message)`);

  // Another tool of the same agent.
  suppress.columns = [...asShipped];
  tools("slack-send-message");
  was = read();
  tools("gmail-send-email");
  said = outcome(was.hash);
  expect(said).toContain('\n- "Label it": now ');
  expect(said).toContain(`the agent behind it (${agent}) has changed since then`);

  // Another address: Gate B shows only its start, and never what may be a secret in it.
  tools();
  http("https://api.example.com/v1/secret-one");
  was = read();
  expect(step(was.text, "Suppression check")).toContain("(method POST, https://api.example.com/v1/…)");
  http("https://api.example.com/v1/secret-two");
  said = outcome(was.hash);
  expect(said).toContain('\n- "Suppression check": the function behind it (t_suppress) has changed since then\n');
  expect(step(said, "Suppression check")).toContain("the function behind it (t_suppress) has changed since");
  expect(was.text + said).not.toContain("secret-");
  expect(readFileSync(join(playDir(t.f, ref), ".greenware", "gate-review.json"), "utf8")).not.toContain("secret-");
  // The old review never comes back, however often it is tried.
  expect(outcome(was.hash)).toStartWith(REFUSED);
});

test("the popup is open while the draft changes and a pane, or another person, looks at it: typing approve there approves nothing", async () => {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  const popup = (meanwhile: () => void) => {
    // The word, then the one for publishing without client standards.
    const keys = [() => (meanwhile(), "approve"), () => "no standards"];
    return gatesPopup(t.f, { asker: { question: async () => keys.shift()?.() ?? null, close() {} } });
  };
  try {
    for (const looks of [panes, () => void read()]) {
      lines.length = 0;
      await popup(() => {
        column("slack-send-message");
        setSystemTime(new Date(Date.now() + 6 * 60_000));
        looks();
      });
      expect(loadApproval(t.f, ref, "B")).toBeNull();
      expect(lines.join(" ").replace(/\s+/g, " ")).toContain(`Nothing decided: ${REFUSED} - "Suppression check" wasn't there: calls the table function t_suppress, ${POST} (slack-send-message)`);
      suppress.columns = [...asShipped];
    }
    // The same keys with nothing changed do approve.
    await popup(() => void panes());
    expect(loadApproval(t.f, ref, "B")).not.toBeNull();
  } finally {
    log.mockRestore();
  }
});

test("without a hash the approval is about the last review somebody opened: a pane doesn't count as one, and a refusal does", () => {
  read();
  column("slack-send-message");
  panes();
  const said = outcome();
  expect(said).toStartWith(LAST);
  expect(said).toContain(`"Suppression check" wasn't there: calls the table function t_suppress, ${POST} (slack-send-message)`);
  // It printed the whole review, so the same command passes, and only while Clay shows the same.
  column("add-contact-to-campaign");
  expect(outcome()).toStartWith(LAST);
  expect(outcome()).toBe("approved");
});

test("what is kept is the review that was printed, not the draft as it is by then: a step that changed in between is asked about", () => {
  const opened = openReview(t.f, ref, "B");
  column("slack-send-message");
  opened.printed();
  const said = outcome();
  expect(said).toStartWith(LAST);
  expect(said).toContain(`"Suppression check" wasn't there: calls the table function t_suppress, ${POST} (slack-send-message)`);
  expect(outcome()).toBe("approved");
});

test("without a hash and with nobody ever shown a review: refused once, with what changed since the play reached Gate B, and also when nothing was kept", () => {
  column("slack-send-message");
  expect(outcome()).toStartWith(`Gate B: nothing was approved, because you haven't been shown this review yet. Since the play reached Gate B:\n- "Suppression check" wasn't there: `);
  expect(outcome()).toBe("approved");

  rmSync(t.f.root, { recursive: true, force: true });
  cpSync(atGateB, t.f.root, { recursive: true });
  suppress.columns = [...asShipped];
  // A gw from before this brought the play here. A pane says that nothing was read, and reads nothing itself.
  rmSync(join(playDir(t.f, ref), ".greenware", "gate-review.json"));
  expect(panes()).toContain("Greenware hasn't read this draft's steps for Gate B yet. Open the review with gw show");
  expect(existsSync(join(playDir(t.f, ref), ".greenware", "gate-review.json"))).toBe(false);
  const first = outcome();
  expect(first).toStartWith("Gate B: nothing was approved, because you haven't been shown this review yet.\nThe review now:\n");
  expect(first).not.toContain("last shown"); // no review was ever shown, so none can differ
  expect(outcome()).toBe("approved");
});

test("a review printed in a refusal counts as shown, so its lines carry the marks every screen gives them", () => {
  const marks = (refusal: string) => refusal.slice(refusal.indexOf("The review now:")).split("\n").filter((l) => /^ *! /.test(l));
  const screen = () => gateReviewLines(t.f, loadPlay(t.f, ref), "B", reviewGate(t.f, ref, "B")).filter((l) => l.tone === "warn" || l.tone === "bad").map((l) => marked(l).text).filter((l) => /^ *! /.test(l));
  // Nobody was shown one yet: the whole review.
  const unseen = marks(outcome());
  expect(unseen.length).toBeGreaterThan(2);
  expect(unseen).toEqual(screen());
  // Clay shows other steps than the one they read: those steps, and what is wrong with each.
  const { hash } = read();
  column("slack-send-message");
  const news = marks(outcome(hash));
  expect(news.some((l) => l.includes(POST))).toBe(true);
});

test("what is kept of the reviews is signed: a hand-edited one counts for nothing", () => {
  read();
  const path = join(playDir(t.f, ref), ".greenware", "gate-review.json");
  column("slack-send-message");
  const now = JSON.parse(readFileSync(path, "utf8"));
  now.reviews[0].parts = [];
  writeFileSync(path, JSON.stringify(now));
  expect(outcome()).toContain("because you haven't been shown this review yet.");
});

test("the command a refusal prints keeps --not-a-secret, so the words it stands for aren't refused next", () => {
  read();
  column("slack-send-message");
  expect(() => decideGate(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true, vouched: { notASecret: true } })).toThrow(/--expect [0-9a-f]{64} --not-a-secret$/);
});

test("page 2 of a list keeps failing, behind a cursor that is another one each time: approving what the review said still works", () => {
  let page = 0;
  watchClay((call) => call.startsWith("workflows triggers list --cursor"), (call) => (call === "workflows triggers list" ? JSON.stringify({ data: [], cursor: `next-${++page}` }) : null));
  const { hash, text } = read();
  expect(text).toContain("Greenware got no answer from Clay about which triggers are live");
  expect(outcome(hash)).toBe("approved");
  expect(page).toBeGreaterThan(1);
});

test("one page of a list fails, and what is on the pages Clay did show counts: a sequence that begins there after the review refuses its approval", () => {
  const SEQUENCES = "sequences list --filter status=active --limit 100";
  const sequence = (id: string) => ({ id, name: "Outreach", status: "active", audience: { id: "audseg_1" } });
  const page = (data: object[]) => watchClay((call) => call.startsWith("sequences list") && call.includes("--cursor"), (call) => (call === SEQUENCES ? JSON.stringify({ data, cursor: "p2" }) : null));
  page([]);
  const before = read();
  expect(before.text).not.toContain("Outreach");
  page([sequence("sq_1")]);
  const refusal = outcome(before.hash);
  expect(refusal).toStartWith(REFUSED);
  expect(refusal).toContain('the active sequence "Outreach" takes its leads from an audience');
  expect(refusal).toContain("Clay didn't show every active sequence in this workspace, so something else live may start from Audiences");
  // Another one with the same name isn't the one that was shown.
  const { hash } = read();
  expect(hash).not.toBe(before.hash);
  page([sequence("sq_2")]);
  expect(outcome(hash)).toContain("what is live and starts from Audiences isn't the same as before, though it has the same names");
  expect(outcome(read().hash)).toBe("approved");
});

test("the same things in another order, an edit time, a count of runs or a new name for the workspace are no change; a setting nobody knows is one", () => {
  column("slack-send-message");
  tools("slack-send-message", "gmail-send-email");
  let was = read();
  suppress.columns = [...suppress.columns].reverse().map((c) => ({ ...c, runCount: 12, updatedAt: "2026-12-01T00:00:00Z" }));
  const get = `claygents get ${agent}`;
  const real = twin("claygents", "get", agent) as { tools: object[] };
  const says = (more: object) => watchClay(() => false, (call) => (call === get ? JSON.stringify({ ...real, tools: [...real.tools].reverse(), updatedAt: "2026-12-01T00:00:00Z", runCount: 9, ...more }) : null));
  says({ workspace: { id: "ws_demo", name: "A new name for the workspace" } });
  expect(outcome(was.hash)).toBe("approved");
  clay!.mockRestore();

  rmSync(t.f.root, { recursive: true, force: true });
  cpSync(atGateB, t.f.root, { recursive: true });
  tools("slack-send-message", "gmail-send-email");
  was = read();
  says({ handoff: "sales" });
  expect(outcome(was.hash)).toContain(`the agent behind it (${agent}) has changed since then`);
});

test("a Clay that needs a moment: a read that fails three times in a row is asked again, and nobody has to approve twice", () => {
  const { hash } = read();
  watchClay((call, nth) => call.startsWith("tables columns get t_suppress") && nth <= 3);
  expect(outcome(hash)).toBe("approved");
});

test("an approval without a hash says which review it covered and when that was opened, and the record keeps it", () => {
  const said: string[] = [];
  const plain = (hash?: string) => readBy(() => decideGate(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true, expectedArtifactHash: hash, report: (l) => void said.push(l) }));
  setSystemTime(new Date("2027-01-02T03:04:05Z"));
  const { hash } = read();
  setSystemTime(new Date("2027-01-02T05:00:00Z"));
  plain();
  expect(said.join("\n")).toContain(`This approval covers the Gate B review shown at 2027-01-02 03:04 UTC, hash ${hash}`);
  expect(loadApproval(t.f, ref, "B")!.review).toEqual({ hash, at: expect.stringMatching(/^2027-01-02T03:04/) });

  rmSync(t.f.root, { recursive: true, force: true });
  cpSync(atGateB, t.f.root, { recursive: true });
  said.length = 0;
  // The refusal that showed the review is the look that counts.
  expect(() => plain()).toThrow("you haven't been shown this review yet");
  plain();
  expect(said.join("\n")).toMatch(/This approval covers the Gate B review shown at \d{4}-\d\d-\d\d \d\d:\d\d UTC, hash [0-9a-f]{64}/);

  // With a hash the person said it themselves.
  rmSync(t.f.root, { recursive: true, force: true });
  cpSync(atGateB, t.f.root, { recursive: true });
  const named = read().hash;
  said.length = 0;
  plain(named);
  expect(said.join("\n")).not.toContain("This approval covers");
  expect(loadApproval(t.f, ref, "B")!.review).toMatchObject({ hash: named });
});

test("every approve command gw show prints at Gate B names the review it printed", () => {
  for (const more of [[], ["--details"]]) {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "show", "acme/gates", ...more], { cwd: t.f.root, env: { ...process.env, GREENWARE_STATE_DIR: join(t.f.root, ".state"), NO_COLOR: "1", COLUMNS: "400" } });
    const out = r.stdout.toString();
    const hash = /gate B hash ([0-9a-f]{64})/.exec(out)![1]!;
    const commands = out.split("\n").filter((l) => /gw approve acme\/gates/.test(l));
    expect(commands.length).toBeGreaterThan(0);
    for (const l of commands) expect(l).toContain(`--expect ${hash}`);
  }
});

test("a stage never opens a review: what it reads is no person's look", () => {
  process.env.GW_PLAY = "acme/gates";
  try {
    expect(gateReview(t.f, ref, "B")).toBeNull();
  } finally {
    delete process.env.GW_PLAY;
  }
});
