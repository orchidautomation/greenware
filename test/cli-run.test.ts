/**
 * The CLI contract an agent drives headless: exit codes by where the play lands, `--json` shapes, the
 * structured `next` step, `--detach` + `gw wait`, `gw clay --client`, and signal handling. Every test runs
 * gw as a separate process in a throwaway twin factory (never the real ~/.greenware or the real claude).
 */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { loadFactory } from "../src/core/factory.ts";
import { loadPlay, savePlay } from "../src/core/play.ts";
import { validateStage } from "../src/core/validate.ts";
import { stageSettingsFiles, until } from "./run-helpers.ts";

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let root = "";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

function gwEnv(env: Record<string, string>, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], {
    env: { ...process.env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", ...env },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const gw = (...args: string[]) => gwEnv({}, ...args);
/** `gw wait` gives up on a ready play nobody runs after IDLE_MS (10 s); these tests shorten it. */
const IDLE = { GW_WAIT_IDLE_MS: "200" };

/** A twin factory with client acme and a queued (ready, not run) play acme/<id>. */
function queued(id = "p-01"): string {
  root = mkdtempSync(join(tmpdir(), "gw-run-"));
  expect(gw("init", "--runner=scripted", "--clay=twin").code).toBe(0);
  expect(gw("client", "add", "acme", "--workspace-id", "ws_demo").code).toBe(0);
  expect(gw("idea", "acme", "lookalikes off last 45 days of closed-won", "--id", id, "--no-run").code).toBe(0);
  return `acme/${id}`;
}

function json(out: string): any {
  const lines = out.trim().split("\n");
  expect(lines).toHaveLength(1); // --json is one line on stdout
  return JSON.parse(lines[0]!);
}

/** A fake `claude` that records its pid and sleeps (a stage that takes a long time). */
function sleepyClaude(): { bin: string; pids: () => number[] } {
  const bin = join(root, "fake-claude");
  const pidFile = join(root, "fake-pids");
  writeFileSync(bin, `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "2.1.334 (Claude Code)"; exit 0; fi
echo $$ >> "${pidFile}"
exec sleep 60
`);
  chmodSync(bin, 0o755);
  const pids = () => (existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim().split("\n").filter(Boolean).map(Number) : []);
  cleanups.push(() => {
    for (const pid of pids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
  });
  return { bin, pids };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("exit codes: a play that lands blocked exits 3 (gw run still runs every ready play); waiting_human exits 0", () => {
  const ref = queued();
  expect(gw("idea", "acme", "route inbound demo requests", "--id", "p-02", "--no-run").code).toBe(0);
  // No fixtures for this scenario: Decompose's runner fails and the play is blocked.
  const one = gwEnv({ GW_SCENARIO: "nope" }, "run", ref, "--json");
  expect(one.code).toBe(3);
  const r = json(one.out);
  expect(r).toMatchObject({ command: "run", ref, ok: true, from: { stage: "decompose", status: "ready" }, to: { stage: "decompose", status: "blocked" } });
  expect(r.ran).toEqual([{ stage: "decompose", attempt: 1, outcome: "blocked" }]);
  expect(r.next).toMatchObject({ action: "retry", command: `gw retry ${ref}`, needsHuman: false });
  expect(r.next.reason).toContain("no scripted fixture");
  // Found blocked: the same exit code, and the text says what to do.
  const again = gw("run", ref);
  expect(again.code).toBe(3);
  expect(again.out).toContain(`next: fix the cause first (no scripted fixture for nope/decompose), then retry → gw retry ${ref}`);
  expect(gw("show", ref).code).toBe(0); // reads are read-only: 0
  expect(gw("show", ref).out).toContain("  error: no scripted fixture for nope/decompose");

  const all = gwEnv({ GW_SCENARIO: "nope" }, "run", "--json");
  expect(all.code).toBe(3);
  expect(json(all.out).results.map((x: { ref: string }) => x.ref)).toEqual(["acme/p-02"]);

  const healthy = gw("retry", ref);
  expect(healthy.code).toBe(0);
  expect(healthy.out).toContain("is waiting on you in Clarify");
}, 60_000);

test("a play another live process runs is busy: exit 4, with the lease in the --json error", () => {
  const ref = queued();
  mkdirSync(join(root, ".greenware", "locks"), { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(root, ".greenware", "locks", "acme--p-01.lock"), JSON.stringify({ pid: process.pid, host: hostname(), runId: "run-test", startedAt: now, heartbeatAt: now }));
  const r = gw("run", ref);
  expect(r.code).toBe(4);
  expect(r.err).toContain(`is being run by pid ${process.pid}`);
  const j = gw("run", ref, "--json");
  expect(j.code).toBe(4);
  expect(json(j.out)).toMatchObject({ ok: false, error: { code: "play_busy", lease: { pid: process.pid, runId: "run-test" } } });
  expect(gw("retry", ref).code).toBe(4); // retry takes the lease too
  expect(gw("show", ref, "--json").code).toBe(0);
  expect(json(gw("show", ref, "--json").out).next).toMatchObject({ action: "wait", command: `gw wait ${ref}` });
}, 30_000);

test("a bare gw run leaves plays another gw already has, says so, and exits 0; the rest still run", async () => {
  const ref = queued();
  mkdirSync(join(root, ".greenware", "locks"), { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(root, ".greenware", "locks", "acme--p-01.lock"), JSON.stringify({ pid: process.pid, host: hostname(), runId: "run-test", startedAt: now, heartbeatAt: now }));
  const said = `${ref} is already being run by pid ${process.pid} on ${hostname()}, so this gw run leaves it alone.`;
  // Taken after gw run listed it as ready.
  const one = gw("run");
  expect([one.code, one.out.trim(), one.err.trim()]).toEqual([0, said, ""]);
  // Not a result: this run did nothing with it.
  expect(json(gw("run", "--json").out)).toEqual({ command: "run", results: [], held: [], alreadyRunning: [{ ref, lease: expect.objectContaining({ pid: process.pid }) }] });
  // Running already when gw run looked.
  const f = loadFactory(root);
  savePlay(f, { ...loadPlay(f, { client: "acme", id: "p-01" }), status: "running" });
  const two = gw("run");
  expect([two.code, two.out.trim()]).toEqual([0, said]);
  expect(gw("run", ref).code).toBe(4); // named, it stays an error
  // Another play that lands blocked still counts.
  expect(gw("idea", "acme", "route inbound demo requests", "--id", "p-02", "--no-run").code).toBe(0);
  const both = gwEnv({ GW_SCENARIO: "nope" }, "run");
  expect(both.code).toBe(3);
  expect(both.out).toContain(said);
}, 60_000);

test("three gw run at once: the play runs once, and none of them fails", async () => {
  const ref = queued();
  const env = { ...process.env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" };
  const runs = [1, 2, 3].map(() => Bun.spawn(["bun", MAIN, "run"], { env, stdout: "pipe", stderr: "pipe" }));
  expect(await Promise.all(runs.map((r) => r.exited))).toEqual([0, 0, 0]);
  const play = JSON.parse(readFileSync(join(root, "plays", "acme", "p-01", "state.json"), "utf8"));
  expect(play.attempts.filter((a: { stage: string }) => a.stage === "decompose")).toHaveLength(1);
  expect(json(gw("show", ref, "--json").out).status).toBe("waiting_human");
}, 60_000);

test("a run whose process isn't known is never pid 0 in --json: `kill 0` would signal the caller's own process group", () => {
  const ref = queued();
  mkdirSync(join(root, ".greenware", "locks"), { recursive: true });
  writeFileSync(join(root, ".greenware", "locks", "acme--p-01.lock"), '{"pid":'); // cut short: it names nobody
  const busy = gw("run", ref, "--json");
  expect(busy.code).toBe(4);
  expect(json(busy.out).error).toMatchObject({ code: "play_busy", lease: { pid: null } });
  const shown = gw("show", ref, "--json");
  expect(json(shown.out).run).toMatchObject({ state: "live", pid: null });
  const bare = [gw("run"), gw("run", "--json")] as const;
  expect(bare.map((r) => r.code)).toEqual([0, 0]);
  expect(bare[0].out).toContain(`${ref} is already being run by another gw process, so this gw run leaves it alone.`);
  expect(json(bare[1].out).alreadyRunning).toEqual([{ ref, lease: expect.objectContaining({ pid: null }) }]);
  for (const said of [bare[0].out, bare[1].out, busy.out, shown.out, gw("run", ref).err, gw("show", ref).out, gw("status").out]) expect(said).not.toMatch(/"pid":0|pid (?:0|null)\b/);
}, 30_000);

test("status --json is a compact array with next steps; --full keeps the full play states", () => {
  const ref = queued();
  expect(gw("run", ref).code).toBe(0);
  const items = json(gw("status", "--json").out);
  expect(Array.isArray(items)).toBe(true);
  expect(items).toHaveLength(1);
  const it = items[0];
  for (const k of ["ref", "client", "id", "stage", "status", "statusMessage", "updatedAt", "waitingSince", "credits", "next"]) expect(it).toHaveProperty(k);
  expect(it).toMatchObject({ ref, client: "acme", id: "p-01", stage: "clarify", status: "waiting_human", next: { action: "answer", command: `gw questions ${ref}`, needsHuman: true } });
  expect(it).not.toHaveProperty("attempts");
  const full = JSON.parse(gw("status", "--json", "--full").out);
  expect(full[0].attempts.length).toBeGreaterThan(0);
  expect(full[0]).toHaveProperty("spend");
}, 30_000);

test("an unreadable play folder is warned about on stderr and status exits 1, after printing the rest", () => {
  const ref = queued();
  mkdirSync(join(root, "plays", "acme", "broken"), { recursive: true });
  writeFileSync(join(root, "plays", "acme", "broken", "state.json"), "{not json");
  const r = gw("status", "--json");
  expect(r.code).toBe(1);
  expect(json(r.out)[0].ref).toBe(ref);
  expect(r.err).toContain("gw: warning: skipped acme/broken");
}, 30_000);

test("show, questions, logs, client status, client list and models speak --json", () => {
  const ref = queued();
  gw("run", ref);
  const show = json(gw("show", ref, "--json").out);
  expect(show).toMatchObject({ ref, stage: "clarify", stageTitle: "Clarify", status: "waiting_human", blueprint: "lookalikes", openQuestions: ["Q1", "Q2"], run: { state: "idle" } });
  expect(show.reading.job).toBeTruthy();
  expect(show.lastAttempt).toMatchObject({ stage: "clarify", attempt: 1, outcome: "needs_clarification" });
  expect(show.next.needsHuman).toBe(true);

  const q = json(gw("questions", ref, "--json").out);
  expect(q.open).toEqual(["Q1", "Q2"]);
  expect(q.questions[0]).toMatchObject({ id: "Q1", status: "open", answer: null });
  expect(q.questions[0].why).toBeTruthy();
  expect(gw("questions", ref).out).toContain("    why:     ");

  const logs = gw("logs", ref, "--json", "-n", "100");
  expect(logs.code).toBe(0);
  const events = logs.out.trim().split("\n").map((l) => JSON.parse(l));
  expect(events.length).toBeGreaterThan(5);
  // The scripted runner reports its files in directory order, which the filesystem doesn't fix: find the write by target.
  const tools = events.filter((e) => e.type === "agent.tool");
  for (const t of tools) expect(Object.keys(t.data).sort()).toEqual(["name", "target"]);
  expect(tools.map((t) => t.data)).toContainEqual({ name: "Write", target: "breakdown.md" });
  expect(gw("logs", ref).out).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d /m);
  expect(gw("logs", ref, "--errors").out).toBe("");

  const cs = json(gw("client", "status", "acme", "--json").out);
  expect(cs.client).toBe("acme");
  expect(cs.ready).toBe(false);
  const login = cs.items.find((i: { key: string }) => i.key === "login");
  expect(login.state).toBe("done");
  const context = cs.items.find((i: { key: string }) => i.key === "context");
  expect(context.next).toMatchObject({ command: "gw client research acme", needsHuman: false });
  const golden = cs.items.find((i: { key: string }) => i.key === "golden");
  expect(golden.next.needsHuman).toBe(true);
  expect(cs.next).toMatchObject({ command: "gw client research acme --domain <company.com>", needsHuman: false }); // the first required item

  // The original fields, unchanged, plus ready, next and plays (added for the client list table).
  expect(json(gw("client", "list", "--json").out)).toEqual([
    { id: "acme", name: "acme", domain: null, workspaceId: "ws_demo", workspaceName: null, ready: false, next: "gw client research acme --domain <company.com>", plays: { waiting_human: 1 } },
  ]);
  const models = json(gw("models", "--json").out);
  expect(models.find((m: { agent: string }) => m.agent === "plan").model.value).toBeTruthy();
}, 60_000);

test("answer says what's still open, and the gate's next step is the user's decision (never --defaults)", () => {
  const ref = queued();
  const ran = gw("run", ref);
  expect(ran.out).not.toContain("--defaults");
  const one = gw("answer", ref, "Q1", "-");
  expect(one.code).toBe(0);
  expect(one.out).toContain("✓ Answered Q1 for acme/p-01 (its default)\nStill open: Q2.");
  // A shell can change words before gw runs, so what was saved is read back whole (ORCHID-764).
  const words = `over $50M ARR, not the client's own list${", and no agencies".repeat(20)}`;
  const typed = gw("answer", ref, "Q1", words);
  expect(typed.out).toContain(`✓ Answered Q1 for acme/p-01\n  answer: ${words}\nStill open: Q2.`);
  expect(json(gw("questions", ref, "--json").out).questions[0].answer).toBe(words);
  const last = gw("answer", ref, "Q2", "AEs in Salesforce", "--json");
  const r = json(last.out);
  expect(r).toMatchObject({ command: "answer", recorded: ["Q2"], open: [], words: { answer: "AEs in Salesforce" }, to: { stage: "gate_a", status: "gate" } });
  // Q2 was answered in the person's own words, so Clarify's second round follows up on it first.
  expect(r.ran.map((x: { stage: string }) => x.stage)).toEqual(["clarify", "research", "spec", "plan"]);
  // The review isn't printed here, so neither is a yes to it (ORCHID-770).
  expect(r.next).toMatchObject({ action: "approve_gate", command: `gw show ${ref}`, needsHuman: true, gate: { asks: [], accepts: [{ kind: "gold" }] } });
  expect(r.next.reason).toContain("Gate A is the user's decision");
  expect(r.next.review).toContain("plan.md");
  expect(JSON.stringify(r)).not.toContain("--defaults");
  const text = gw("show", ref, "--details").out;
  expect(text).toContain("why this next step: Gate A is your decision");
  expect(text).toContain(`review in ${join(root, "plays", "acme", "p-01")}: spec.md, contract.json, plan.md`);
  // A client with no standards gets no Standards section (ORCHID-265: the scripted plan maps only what the client has).
  expect(readFileSync(join(root, "plays", "acme", "p-01", "plan.md"), "utf8")).not.toMatch(/^## Standards/m);
}, 60_000);

test("a researched client with accepted standards reaches Gate A on the scripted twin (ORCHID-265)", () => {
  root = mkdtempSync(join(tmpdir(), "gw-run-"));
  const env = { GW_TWIN_WORKSPACE: "seeded" };
  const run = (...args: string[]) => gwEnv(env, ...args);
  expect(run("init", "--runner=scripted", "--clay=twin").code).toBe(0);
  expect(run("client", "add", "acme", "--domain", "acme.com").code).toBe(0);
  expect(run("client", "login", "acme").code).toBe(0);
  const proposed = join(root, "clients", "acme", "standards.proposed.json");

  // Research proposes the five core standards. Accepting adopts four: gw can't read all of who the client sells to
  // ("Field service companies …", in a workspace that lists no industries), so that one waits for a person's answer.
  expect(run("client", "research", "acme").code).toBe(0);
  const keys = JSON.parse(readFileSync(proposed, "utf8")).standards.map((s: { key: string }) => s.key);
  const core = ["customer.definition", "reach.company.exclude", "reach.person.exclude", "persona.default", "icp.company.default"];
  expect([...keys].sort()).toEqual([...core].sort());
  const accepted = run("client", "standards", "acme", "--accept");
  expect(accepted.code).toBe(0);
  expect(accepted.out).toContain("✓ Adopted 4 standards for acme.");
  expect(accepted.out).toContain("icp.company.default isn't adopted: who acme sells to is a question for you. Answer it: gw client icp acme");
  // Clay and research give two sizes, and neither was taken: the question covers it, so nothing says that research's was.
  expect(accepted.out).not.toContain("Two company sizes");
  const set = (countries: string) => ["client", "icp", "acme", "--set", "size=200-2,000", "--set", `countries=${countries}`, "--set", "industries=any", "--set", "never=none"];
  expect(run(...set("Canada")).err).toContain('no company in Clay has the country "Canada". Its companies have no country there, so answer that part with "any".');
  // These companies hold no size, country or industry to count by, so a person says it in words instead.
  expect(run(...set("any")).err).toContain("Clay's companies have no employee count field to filter on");
  expect(run("client", "standard", "acme", "icp.company.default", "--rule", "Field service companies with 200-2,000 employees in North America").code).toBe(0);
  const inForce = JSON.parse(readFileSync(join(root, "clients", "acme", "standards.json"), "utf8")).standards.map((s: { key: string }) => s.key);
  expect([...inForce].sort()).toEqual([...core].sort());
  // Research's guess waits for nobody any more, so the client is ready.
  expect(existsSync(proposed)).toBe(false);
  expect(run("client", "list").out).toMatch(/^acme .* ready /m);
  // A standard the sample plan has no node for is mapped "n/a" with a reason, and still passes Plan.
  expect(run("client", "standard", "acme", "naming.prefix", "--rule", "Prefix every play's audiences with ACME").code).toBe(0);

  expect(run("idea", "acme", "lookalikes off last 45 days of closed-won, routed to AEs", "--id", "l1").code).toBe(0);
  const answered = json(run("answer", "acme/l1", "--defaults", "--json").out);
  expect(answered.to).toMatchObject({ stage: "gate_a", status: "gate" });
  const dir = join(root, "plays", "acme", "l1");
  const plan = readFileSync(join(dir, "plan.md"), "utf8");
  for (const key of core) expect(plan).toMatch(new RegExp(`^\\| \`${key.replaceAll(".", "\\.")}\` \\| node \\d`, "m"));
  expect(plan).toContain("| `naming.prefix` | n/a: the scripted sample plan has no node for naming.prefix |");

  // The engine's guard still holds: the same plan without its Standards section fails Plan.
  writeFileSync(join(dir, "plan.md"), plan.replace(/\n## Standards\n[\s\S]*?(?=\n## |$)/, "\n"));
  expect(validateStage("plan", dir, loadFactory(root).config, "acme/l1")).toContain('plan.md is missing the heading "## Standards" (the client has standards every play must map)');
}, 90_000);

test("twin gw run: Clarify asks all six P0s past the per-round limit, and Gate A shows every assumed answer", () => {
  const ref = queued();
  const env = { GW_SCENARIO: "many-p0s" };
  const ran = json(gwEnv(env, "run", ref, "--json").out);
  expect(ran.to).toEqual({ stage: "clarify", status: "waiting_human", message: "8 questions waiting for you (Clarify round 1 of 2)" });
  const qs = json(gwEnv(env, "questions", ref, "--json").out);
  expect(qs.open).toEqual(["Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8"]);
  expect(qs.questions.filter((x: { priority: string; status: string }) => x.priority === "P0" && x.status === "open")).toHaveLength(6);
  const answered = json(gwEnv(env, "answer", ref, "--defaults", "--json").out);
  expect(answered.to).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(answered.to.message).toContain("10 assumed answers to check");
  expect(answered.ran.map((x: { stage: string }) => x.stage)).toEqual(["research", "spec", "plan"]);
  const text = gwEnv(env, "show", ref).out.replace(/\n +/g, " "); // show wraps long lines to the terminal
  expect(text).toContain("Approving keeps these 10 answers, defaults and the agent's own:");
  expect(text).toContain("Q3 Where do approved lookalikes go? A CSV export for the AE team (you accepted the default)");
  expect(text).toContain("Q9 Should company names in the output be normalized? Use Clay's normalized company name (the default)");
  expect(text).toContain("Q10 What marks an opportunity as closed-won? Opportunity stage = Closed Won (client CLAUDE.md, Systems) (the agent's answer)");
  expect(text).toContain(`change one: gw reject ${ref} --gate A --to research --comment "Qn: <your answer>"`);
  const shown = json(gwEnv(env, "show", ref, "--json").out);
  expect(shown.assumed).toHaveLength(10);
  expect(shown.assumed.find((x: { id: string }) => x.id === "Q10")).toEqual({
    id: "Q10", priority: "P0", question: "What marks an opportunity as closed-won?", answer: "Opportunity stage = Closed Won (client CLAUDE.md, Systems)", by: "agent",
    change: `gw reject ${ref} --gate A --to research --comment "Q10: <your answer>"`,
  });
  expect(shown.next.reason).toContain("and the 10 answers Clarify assumed");
  expect(shown.next.reason).toContain(`to change one: gw reject ${ref} --gate A --to research --comment "Qn: `);
  const contract = () => readFileSync(join(root, "plays", "acme", "p-01", "contract.json"), "utf8");
  expect(contract()).toContain("every lookalike scores 0.7 or higher");

  // The change path Gate A prints: stop, answer, re-run from Research. The new answer reaches the contract.
  expect(gwEnv(env, "answer", ref, "Q5", "0.85 or higher").code).toBe(1); // not while it waits at the gate
  expect(gwEnv(env, "stop", ref, "--comment", "change Q5").code).toBe(0);
  expect(gwEnv(env, "answer", ref, "Q5", "0.85 or higher").code).toBe(0);
  const retried = json(gwEnv(env, "retry", ref, "--from", "research", "--json").out);
  expect(retried.to).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(retried.ran.map((x: { stage: string }) => x.stage)).toEqual(["research", "spec", "plan"]);
  expect(contract()).toContain("every lookalike scores 0.85 or higher");
  expect(contract()).not.toContain("0.7 or higher");
  const after = json(gwEnv(env, "show", ref, "--json").out);
  expect(after.assumed.map((x: { id: string }) => x.id)).not.toContain("Q5");
  expect(after.gate.approved).toBe(false);
}, 60_000);

test("--detach returns at once and gw wait then reports the play at Clarify (exit 0)", async () => {
  const ref = queued();
  const t0 = Date.now();
  const d = gw("run", ref, "--detach");
  expect(d.code).toBe(0);
  expect(Date.now() - t0).toBeLessThan(30_000);
  expect(existsSync(join(root, ".greenware", "logs", "acme--p-01.log"))).toBe(true);
  const w = gw("wait", ref, "--timeout", "60");
  expect(w.code).toBe(0);
  expect(w.out).toContain(`${ref}  Clarify · waiting_human`);
  expect(w.out).toContain(`next: answer each one with gw answer ${ref} Qn`);
  const wj = json(gw("wait", ref, "--json").out);
  expect(wj).toMatchObject({ command: "wait", ref, to: { stage: "clarify", status: "waiting_human" }, next: { needsHuman: true } });
  // --no-run and --detach contradict each other.
  expect(gw("answer", ref, "--defaults", "--no-run", "--detach").code).toBe(2);
  expect(gw("run", "--detach").code).toBe(2);
}, 60_000);

test("a slow detached run: started + log, wait times out with 124 while it runs, then stop --force ends it", async () => {
  const ref = queued();
  const claude = sleepyClaude();
  const env = { GW_RUNNER: "headless", GW_CLAUDE_BIN: claude.bin };
  const d = gwEnv(env, "run", ref, "--detach", "--json");
  expect(d.code).toBe(0);
  const r = json(d.out);
  expect(r.detached.pid).toBeGreaterThan(0);
  expect(r.detached.log).toBe(join(root, ".greenware", "logs", "acme--p-01.log"));
  expect(r.next).toMatchObject({ action: "wait", command: `gw wait ${ref}`, needsHuman: false });
  cleanups.push(() => {
    try {
      process.kill(r.detached.pid, "SIGKILL");
    } catch {
      /* gone */
    }
  });
  await until(() => claude.pids().length > 0);
  const w = gwEnv(env, "wait", ref, "--timeout", "1");
  expect(w.code).toBe(124);
  expect(w.out).toMatch(/^still running Decompose \(attempt 1, \d+s; last event \S+ \S+\)/);
  const wj = gwEnv(env, "wait", ref, "--timeout", "1", "--json");
  expect(wj.code).toBe(124);
  expect(json(wj.out)).toMatchObject({ ok: false, error: { code: "timeout" }, run: { state: "live", pid: r.detached.pid } });
  expect(gwEnv(env, "run", ref).code).toBe(4);
  const st = json(gwEnv(env, "status", "--json").out)[0];
  expect(st.run).toMatchObject({ state: "live", pid: r.detached.pid });
  expect(st.next.action).toBe("wait");

  const stop = gwEnv(env, "stop", ref, "--force", "--comment", "test over");
  expect(stop.code).toBe(0);
  expect(stop.out).toContain("is stopped at");
  await until(() => claude.pids().every((p) => !alive(p)) && !alive(r.detached.pid));
}, 60_000);

test("SIGTERM to a foreground gw run leaves the play ready with an interrupted attempt and no agent left", async () => {
  const ref = queued();
  const claude = sleepyClaude();
  const proc = Bun.spawn(["bun", MAIN, "run", ref], {
    env: { ...process.env, GW_HOME: root, GW_RUNNER: "headless", GW_CLAUDE_BIN: claude.bin, GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.push(() => proc.kill("SIGKILL"));
  // The agent is started and its pid recorded on the attempt: what gw's SIGTERM handler reads to take its group down.
  await until(() => {
    try {
      return claude.pids().length > 0 && loadPlay(loadFactory(root), { client: "acme", id: "p-01" }).attempts[0]?.childPid === claude.pids()[0];
    } catch {
      return false;
    }
  });
  // The stage's settings file (it can hold the user's API key) exists while the agent runs...
  expect(stageSettingsFiles(root)).toEqual([join(root, ".greenware", "stages", "acme--p-01", "decompose-1.settings.json")]);
  proc.kill("SIGTERM");
  expect(await proc.exited).toBe(143);
  expect(await new Response(proc.stderr).text()).toContain(`interrupted ${ref}; gw retry ${ref} resumes`);
  // ...and is gone once gw has exited on the signal (gw's own handler ends in process.exit, which skips every finally).
  expect(stageSettingsFiles(root)).toEqual([]);
  await until(() => claude.pids().every((p) => !alive(p)));
  const show = json(gw("show", ref, "--json").out);
  expect(show.status).toBe("ready");
  expect(show.lastAttempt).toMatchObject({ stage: "decompose", outcome: "interrupted", errors: ["gw received SIGTERM"] });
  expect(show.run.state).toBe("idle");
  // A SIGTERM-interrupted run is "interrupted" for `gw wait` too: exit 3, like a run that was killed outright.
  const waited = gwEnv(IDLE, "wait", ref, "--timeout", "60", "--json");
  expect(waited.code).toBe(3);
  expect(json(waited.out)).toMatchObject({ command: "wait", idle: true, interrupted: true, to: { status: "ready" } });
  // `gw retry` resumes it, as the message says.
  const retry = gw("retry", ref);
  expect(retry.code).toBe(0);
  expect(retry.out).toContain("is waiting on you in Clarify");
}, 60_000);

test("SIGTERM to a Herdr viewer that is driving a stage (its pane closing) removes the stage's settings file", async () => {
  const ref = queued();
  const fakeHerdr = join(import.meta.dir, "fake-herdr.ts");
  const release = join(root, "never");
  // No maestro pane: its agent start would block on the fake herdr's startUntilFile before the stage's does.
  writeFileSync(join(root, "factory.yaml"), readFileSync(join(root, "factory.yaml"), "utf8").replace("maestro: true", "maestro: false"));
  // `gw watch <ref> --drive` is what a Herdr tab's viewer pane runs, and the Herdr runner runs in its process
  // (`gw run <ref>` on a Herdr factory only opens the tab). It has no signal handler of its own.
  const proc = Bun.spawn(["bun", MAIN, "watch", ref, "--drive"], {
    env: {
      ...process.env,
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p2",
      GW_HOME: root,
      GW_RUNNER: "herdr",
      GW_CLAY: "twin",
      GW_NO_UPDATE_CHECK: "1",
      HERDR_BIN_PATH: fakeHerdr,
      FAKE_HERDR_LOG: join(root, "herdr-calls.log"),
      FAKE_HERDR_CWD: join(root, "clients", "acme", "plays", "p-01"),
      // The agent start blocks, so the stage is mid-run (its settings file written) when the signal comes.
      FAKE_HERDR_SCRIPT: JSON.stringify({ startUntilFile: release }),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.push(() => proc.kill("SIGKILL"));
  await until(() => stageSettingsFiles(root).length > 0);
  proc.kill("SIGTERM");
  await proc.exited;
  // The viewer still dies of the signal, as it did before the file was cleaned up on exit (the re-raise).
  expect(proc.signalCode === "SIGTERM" || proc.exitCode === 143).toBe(true);
  expect(stageSettingsFiles(root)).toEqual([]);
  writeFileSync(release, ""); // let the fake herdr's blocked start finish
}, 60_000);

test("gw wait on a ready play nobody runs returns 0 with the run command, instead of hanging", () => {
  const ref = queued();
  const t0 = Date.now();
  const w = gwEnv(IDLE, "wait", ref, "--timeout", "60");
  expect(w.code).toBe(0);
  expect(Date.now() - t0).toBeLessThan(20_000);
  expect(w.out).toContain(`next: ready to run; stages take minutes, so detach and wait → gw run ${ref} --detach`);
}, 30_000);

test("gw clay refuses to guess between clients and takes --client", () => {
  queued();
  expect(gw("client", "add", "beta", "--workspace-id", "ws_demo2").code).toBe(0);
  const amb = gw("clay", "--help");
  expect(amb.code).not.toBe(0);
  expect(JSON.parse(amb.err.trim()).error.code).toBe("client_ambiguous");
  const picked = gw("clay", "--client", "acme", "--help");
  expect(picked.code).toBe(0);
  expect(gw("help", "clay").out).toContain("gw clay [--client <id>]");
}, 30_000);

test("idea --no-run and stop print the next step; errors in --json mode are one JSON line on stdout", () => {
  const ref = queued("p-03");
  const idea = gw("idea", "acme", "route inbound", "--id", "p-04", "--no-run");
  expect(idea.out).toContain("next: ready to run; stages take minutes, so detach and wait → gw run acme/p-04 --detach");
  const stop = gw("stop", ref, "--comment", "pause", "--json");
  expect(stop.code).toBe(0);
  expect(json(stop.out)).toMatchObject({ command: "stop", to: { status: "stopped" }, next: { action: "resume", needsHuman: true } });
  const bad = gw("approve", ref, "--gate", "A", "--json");
  expect(bad.code).toBe(1);
  expect(json(bad.out)).toMatchObject({ ok: false, error: { code: "refused" } });
  const usage = gw("show", "--json");
  expect(usage.code).toBe(2);
  expect(json(usage.out).error.code).toBe("usage");
  const missing = gw("show", "acme/nope", "--json");
  expect(json(missing.out).error.code).toBe("not_found");
}, 30_000);
