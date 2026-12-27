import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { BUILT_GRAPH } from "../src/core/built-graph.ts";
import { advance } from "../src/core/engine.ts";
import { clayConfigHome, loadClient } from "../src/core/factory.ts";
import { sha256 } from "../src/core/fsutil.ts";
import { draftDrift } from "../src/core/freeze.ts";
import { decideGate } from "../src/core/gates.ts";
import { nodeContent } from "../src/core/graph-diff.ts";
import { canonical, signRecord } from "../src/core/integrity.ts";
import { appendEvent, loadPlay, playDir } from "../src/core/play.ts";
import type { SnapshotRecord } from "../src/core/schemas.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { ignoreLinesCheck } from "../src/cli/ignore-lines.ts";
import { decideShown, factoryAtGateA, fakeClayBin, type TempFactory } from "./helpers.ts";
import { OTHER_NAMES, SECRET_NAMES, SHAPES } from "./private-data-tables.ts";

/** Whole plays on the twin: nothing private is staged, nothing gw decides changes because something was hidden (ORCHID-765). */
setDefaultTimeout(120_000);

const ref = { client: "acme", id: "p-01" };
const slack = (team: string) => `https://hooks.slack.com/${["services", team, "B0FAKE000", "fake7Zp2Lx9Vb4Nc8Rt5"].join("/")}`;
const KEY = ["q7Zp2Lx9", "Vb4Nc8Rt", "5Wm1Ks6Hd3"].join("");
const TOKEN = ["sk", "ant", "api03", `${KEY}${KEY}`].join("-");
const INPUTS = { notify: slack("T0FAKE000"), headers: { "X-Acme-Env": "sandbox", "X-Api-Key": KEY }, owner: "jane.doe@northwind.example", phone: "+1 415 555 0132", note: "Ask the owner first" };

let t: TempFactory;
afterEach(() => t?.cleanup());
beforeAll(async () => (await factoryAtGateA()).cleanup());

const scripted = new ScriptedRunner("lookalikes");
/** `human` is a person with the client's Clay open, which no rule of gw's covers. */
const clay = (stage: "build" | "human", ...args: string[]) => {
  if (stage === "human") {
    const c = loadClient(t.f, "acme");
    const r = new ClayTwin(t.f.root, { workspaceName: `${c.name} (twin)`, configHome: clayConfigHome(t.f, c) }).exec(args, t.f.root, "lookalikes")!;
    if (r.exitCode !== 0) throw new Error(`${args.slice(0, 3).join(" ")}: ${r.stderr}`);
    return JSON.parse(r.stdout) as Record<string, unknown>;
  }
  const r = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage, play: ref, mode: "twin" });
  if (r.exitCode !== 0) throw new Error(`${args.slice(0, 3).join(" ")}: ${r.stderr}`);
  return r.json as Record<string, unknown>;
};
type Node = { id: string; name: string; code?: string };
const graphOf = (wf: string) => clay("build", "workflows", "graph", "get", wf, "--mode", "full") as unknown as { summary: { triggers: Array<{ id: string }> }; nodes: Node[] };

/** The scripted play with Build's agent also making `edits`, the way an agent would: a write, then a read. */
const building = (edits: (wf: string, ctx: StageContext) => void): Runner => ({
  name: "building",
  runStage: async (ctx) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage === "build") edits((JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")) as { workflowId: string }).workflowId, ctx);
    return r;
  },
});
const setTrigger = (wf: string, settings: object, stage: "build" | "human" = "build") => clay(stage, "workflows", "triggers", "update", graphOf(wf).summary.triggers[0]!.id, "--input", JSON.stringify(settings));

async function toGateB(edits: (wf: string, ctx: StageContext) => void): Promise<SnapshotRecord> {
  t = await factoryAtGateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const play = await advance(t.f, ref, { runner: building(edits) });
  expect([play.stage, play.statusMessage]).toEqual(["gate_b", play.statusMessage]);
  return snapshotOf(t.f, ref)!;
}
const approveB = () => decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true });
const write = (path: string, text: string) => (mkdirSync(dirname(join(t.f.root, path)), { recursive: true }), writeFileSync(join(t.f.root, path), text));

describe("what is hidden is still compared, on the values Clay has", () => {
  test("a changed webhook, header, key or phone number stops Gate B and Publish, and is named by its place", async () => {
    const snap = await toGateB((wf) => setTrigger(wf, { inputs: INPUTS }));
    const wf = snap.workflowId;
    const file = readFileSync(join(playDir(t.f, ref), "snapshot.json"), "utf8");
    for (const gone of [KEY, "sandbox", "fake7Zp", "jane.doe", "555 0132"]) expect(file).not.toContain(gone);
    expect(draftDrift(t.f, ref, "human")).toEqual([]);
    const changes: Array<[path: string, inputs: object]> = [
      ["inputs.notify", { ...INPUTS, notify: slack("T0OTHER00") }],
      ["inputs.headers.X-Acme-Env", { ...INPUTS, headers: { ...INPUTS.headers, "X-Acme-Env": "production" } }],
      ["inputs.headers.X-Api-Key", { ...INPUTS, headers: { ...INPUTS.headers, "X-Api-Key": `${KEY}9` } }],
      ["inputs.phone", { ...INPUTS, phone: "+1 415 555 0133" }],
    ];
    for (const [path, inputs] of changes) {
      setTrigger(wf, { inputs }, "human");
      const drift = draftDrift(t.f, ref, "human");
      expect(drift).toEqual([expect.stringContaining(`changed after Build: a hidden value in \`${path}\` changed`)]);
      for (const gone of [KEY, "production", "T0OTHER00", "0133"]) expect(drift[0]).not.toContain(gone);
    }
    expect(approveB).toThrow(/a hidden value in `inputs\.phone` changed/);
    setTrigger(wf, { inputs: INPUTS }, "human");
    approveB();
    setTrigger(wf, { inputs: { ...INPUTS, notify: slack("T0OTHER00") } }, "human");
    const play = await advance(t.f, ref, { runner: scripted });
    expect(play.status).toBe("blocked");
    expect(play.statusMessage).toContain("a hidden value in `inputs.notify` changed");
    expect(existsSync(join(playDir(t.f, ref), "published.json"))).toBe(false);
    setTrigger(wf, { inputs: INPUTS }, "human");
    expect(draftDrift(t.f, ref, "human")).toEqual([]);
  });

  /** A play at Gate B whose snapshot is as `main` wrote it before ORCHID-765: raw settings, plain hashes. */
  async function olderAtGateB(): Promise<string> {
    t = await factoryAtGateA();
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    expect((await advance(t.f, ref, { runner: building((wf) => setTrigger(wf, { inputs: INPUTS })), maxSteps: 1 })).stage).toBe("verify");
    const snap = snapshotOf(t.f, ref)!;
    const wf = snap.workflowId;
    const trigger = clay("human", "workflows", "triggers", "get", Object.keys(snap.triggerSettings!)[0]!);
    const volatile = new Set(["updatedAt", "createdAt", "lastRunAt", "lastTriggeredAt", "webhookUrl", "outputSchema"]);
    const bodies = new Map(graphOf(wf).nodes.map((n) => [n.id, n as unknown as Record<string, unknown>]));
    const { mac: _, triggerHashes: __, ...rest } = snap;
    const older = {
      ...rest,
      triggerSettings: { [Object.keys(snap.triggerSettings!)[0]!]: Object.fromEntries(Object.entries(trigger).filter(([k]) => !volatile.has(k))) },
      draftNodes: Object.fromEntries(Object.entries(snap.draftNodes!).map(([id, n]) => [id, bodies.has(id) ? { ...n, hash: sha256([canonical(nodeContent(bodies.get(id)!))]) } : n])),
    };
    writeFileSync(join(playDir(t.f, ref), "snapshot.json"), JSON.stringify(signRecord(t.f.root, older)));
    expect((await advance(t.f, ref, { runner: scripted })).stage).toBe("gate_b");
    expect(draftDrift(t.f, ref, "human")).toEqual([]);
    return wf;
  }

  test("a play an older gw built, its snapshot raw with plain hashes, is approved and published", async () => {
    await olderAtGateB();
    approveB();
    const play = await advance(t.f, ref, { runner: scripted });
    expect([play.stage, play.status, play.statusMessage]).toEqual(["document", "done", play.statusMessage]);
    expect(existsSync(join(playDir(t.f, ref), "published.json"))).toBe(true);
  });

  test("an older snapshot still drifts when a hidden value does, without showing the old or new one", async () => {
    const wf = await olderAtGateB();
    setTrigger(wf, { inputs: { ...INPUTS, notify: slack("T0OTHER00") } }, "human");
    const drift = draftDrift(t.f, ref, "human");
    expect(drift).toEqual([expect.stringContaining("a hidden value in `inputs.notify` changed")]);
    for (const gone of ["fake7Zp", "T0OTHER00", KEY]) expect(drift[0]).not.toContain(gone);
    expect(approveB).toThrow(/a hidden value in `inputs\.notify` changed/);
  });

  test("no hash in a committed record of the draft can be tried against a guess", async () => {
    const snap = await toGateB((wf) => setTrigger(wf, { inputs: INPUTS }));
    const bodies = graphOf(snap.workflowId).nodes as unknown as Array<Record<string, unknown>>;
    const guesses = new Set([...bodies.flatMap((b) => [sha256([canonical(nodeContent(b))]), sha256([canonical(b)])]), ...Object.values(INPUTS).map((v) => sha256([canonical(v)]))]);
    const committed = readFileSync(join(playDir(t.f, ref), "snapshot.json"), "utf8") + readFileSync(join(playDir(t.f, ref), BUILT_GRAPH), "utf8");
    expect([...guesses].filter((hash) => committed.includes(hash))).toEqual([]);
    for (const n of Object.values(snap.draftNodes!)) expect(n.hash).toStartWith("keyed:");
  });
});

test("fake private values planted everywhere, a play run to the end, git add -A: none of them is staged", async () => {
  const people = Array.from({ length: 6 }, (_, i) => `lead${i}@northwind.example`);
  const OPT_OUTS = ["stop@globex.example", "never@initech.example"];
  await toGateB((wf, ctx) => {
    setTrigger(wf, { inputs: INPUTS });
    const code = graphOf(wf).nodes.find((n) => n.code)!;
    clay("build", "workflows", "nodes", "update", wf, code.id, "--input", JSON.stringify({ code: `# ask ${INPUTS.owner}\napi_key = "${KEY}"\n${code.code}` }));
    graphOf(wf);
    clay("build", "workflows", "nodes", "get", wf, code.id);
    appendEvent(t.f, ctx.play, "agent.text", { text: `Wrote to ${INPUTS.owner} (${INPUTS.phone}) with ${TOKEN}; posting to ${INPUTS.notify}` }, "build");
    appendEvent(t.f, ctx.play, "agent.tool", { name: "Write", input: { file_path: "out/people.json", content: JSON.stringify(people) } }, "build");
    appendEvent(t.f, ctx.play, "agent.tool", { name: "Bash", input: { command: `curl -H 'X-Api-Key: ${KEY}' https://api.example.com/${people[0]}` } }, "build");
  });
  clay("human", "audiences", "create", "--entity-type", "people", "--name", "Fit, less opt-outs", "--description", "x", "--filter", JSON.stringify({ type: "GroupOp", combinationMode: "And", items: OPT_OUTS.map((value) => ({ type: "BinOp", key: "email", dataPath: ["email"], operator: "NotEqual", value, entityType: "CONTACT" })) }));
  const facts = await refreshWorkspace(t.f, "acme");
  expect(JSON.stringify(facts)).toContain(OPT_OUTS[0]!); // the engine works on Clay's own
  approveB();
  expect((await advance(t.f, ref, { runner: scripted })).status).toBe("done");

  const dir = `plays/${ref.client}/${ref.id}`;
  const list = `email\n${people.join("\n")}\n`;
  for (const path of ["customers.csv", "LEADS.CSV", "leads.csv.bak", "leads.numbers", "clients/acme/closed-won.csv", `${dir}/notes/export.xlsx`]) write(path, list);
  for (const path of ["clients/acme/research/people.json", "out/accounts-2026-12.json", `${dir}/out/people.json`, `${dir}/build/node.json`]) write(path, JSON.stringify(people));
  const kept = `${dir}/deliverables/named-accounts-tiering.json`;
  write(kept, '{"tiers":["A","B"]}');

  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: t.f.root }).stdout.toString();
  git("init", "-q");
  git("add", "-A");
  const staged = git("diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);
  for (const path of [kept, `${dir}/events.jsonl`, `${dir}/snapshot.json`, `${dir}/${BUILT_GRAPH}`, `${dir}/published.json`, "clients/acme/workspace.json"]) expect(staged).toContain(path);
  const planted = [KEY, TOKEN, "fake7Zp2Lx9", INPUTS.owner, "555 0132", "sandbox", ...people, ...OPT_OUTS];
  const found = staged.flatMap((path) => {
    const text = readFileSync(join(t.f.root, path), "utf8");
    return planted.filter((value) => text.includes(value)).map((value) => `${path}: ${value}`);
  });
  expect(found).toEqual([]);
});

test("every shape with every name through gw clay-read and a whole play to Gate B: the folder has none of the keys, and doctor finds none", async () => {
  const PLAIN = "Winter-horses";
  const isWord = (name: string) => /^[A-Za-z_]\w*$/.test(name);
  const inputs = Object.fromEntries(SECRET_NAMES.flatMap((name, i) => [[name, i % 2 ? KEY : PLAIN], [`${name} ${i}`, { type: "static", value: i % 2 ? PLAIN : KEY }]]));
  // Services that take the key as `api`, `apiId` or a name of their own.
  const URLS = ["api", "apiId", "api_id", "zone"].map((name) => `https://api.example.com/v1?q=1&${name}=${KEY}`);
  const code = ["cfg = {}", ...SECRET_NAMES.filter(isWord).map((name) => `${name} = "${PLAIN}"`), ...SECRET_NAMES.map((name) => `cfg[${JSON.stringify(name)}] = "${KEY}"`), `zone = "${KEY}"`, ...URLS.map((url, i) => `u${i} = "${url}"`)].join("\n");
  await toGateB((wf) => {
    setTrigger(wf, { inputs: { ...inputs, api_key: { type: "static", value: KEY }, zone: KEY, ...Object.fromEntries(URLS.map((url, i) => [`url_${i}`, url])) } });
    const node = graphOf(wf).nodes.find((n) => n.code)!;
    clay("build", "workflows", "nodes", "update", wf, node.id, "--input", JSON.stringify({ code: `${code}\n${node.code}` }));
    clay("build", "workflows", "nodes", "get", wf, node.id);
  });
  expect(draftDrift(t.f, ref, "human")).toEqual([]);

  // As a stage and a person read a table, through the command itself.
  const columns = SHAPES.flatMap(([, make]) => [...SECRET_NAMES.flatMap((name) => [make(name, PLAIN), make(name, KEY)]), ...OTHER_NAMES.map((name) => make(name, KEY))]).concat(URLS.map((url) => ({ url, formulaText: `"${url}&d=" + {{f_1}}` }))).filter((x) => x !== null);
  const answer = join(t.f.root, "..", `columns-${process.pid}.json`);
  writeFileSync(answer, JSON.stringify({ data: columns, workspace: { id: "ws_demo" } }));
  const bin = fakeClayBin(t.f.root, `  "tables columns") cat "${answer}";;`);
  const gw = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "live", GW_CLAY_BIN: bin, GW_NO_UPDATE_CHECK: "1" } });
  const read = gw("clay-read", "acme/p-01", "--", "tables", "columns", "get", "t_1", "f_1");
  rmSync(answer);
  const shown = read.stdout.toString();
  expect((JSON.parse(shown) as { data: unknown[] }).data).toHaveLength(columns.length);
  for (const key of [KEY, PLAIN]) expect(shown + read.stderr.toString()).not.toContain(key);

  Bun.spawnSync(["git", "init", "-q"], { cwd: t.f.root });
  const files = Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard", "-z"], { cwd: t.f.root }).stdout.toString().split("\0").filter(Boolean);
  for (const name of ["snapshot.json", BUILT_GRAPH, "events.jsonl"]) expect(files).toContain(`plays/acme/p-01/${name}`);
  expect(files.filter((path) => [KEY, PLAIN].some((key) => readFileSync(join(t.f.root, path), "utf8").includes(key)))).toEqual([]);
  // The hashes beside `inputs.api_key.value` are gw's own, and nobody has to revoke one.
  expect(readFileSync(join(playDir(t.f, ref), "snapshot.json"), "utf8")).toMatch(/"inputs\.api_key\.value":\s*"[0-9a-f]{64}"/);
  Bun.spawnSync(["git", "add", "-A"], { cwd: t.f.root });
  expect(ignoreLinesCheck(t.f)?.detail ?? "").not.toContain("key");
  // A play's own record is still read: only the hashes gw put under its names are passed over.
  const approval = `plays/acme/p-01/approvals/A.json`;
  const was = readFileSync(join(t.f.root, approval), "utf8");
  for (const more of [{ shown: { "plan.md": KEY } }, { zone: "9f".repeat(32) }]) {
    write(approval, JSON.stringify({ ...JSON.parse(was), ...more }));
    expect(ignoreLinesCheck(t.f)!.detail).toContain(`check whether it's a key: ${approval}`);
  }
  write(approval, was);
  // One that is there is found: by its name it is a key; for its looks alone it is only to be checked.
  write("plays/acme/p-01/notes.md", `Zone ${KEY}\n`);
  write("clients/acme/crm.json", JSON.stringify({ "Apollo Key": PLAIN }));
  expect(ignoreLinesCheck(t.f)!.detail).toStartWith("a file holds a key git has or would commit: clients/acme/crm.json. ");
  expect(ignoreLinesCheck(t.f)!.detail).toContain("a file has a value that looks generated: check whether it's a key: plays/acme/p-01/notes.md");
});

test("a play with awkward ordinary names runs to the end, and its records read as Clay has them", async () => {
  const CODE = "# owner 0051x00000AbCdEAAZ, dedupe by account_key\npromo_code = 'SPRING2026SAVE20'\n";
  const settings = { name: "Inbound auth", inputs: { source: "Get auth token", account_key: "0015g00000XyZabAAC", rows: "cell 1000000 rows", due: "fax 2026-12-25" } };
  const snap = await toGateB((wf) => {
    setTrigger(wf, settings);
    const code = graphOf(wf).nodes.find((n) => n.code)!;
    clay("build", "workflows", "nodes", "update", wf, code.id, "--input", JSON.stringify({ code: `${CODE}${code.code}`, description: "Get auth token, then dedupe by account key" }));
    clay("build", "workflows", "nodes", "get", wf, code.id);
  });
  expect(Object.values(snap.triggerSettings!)[0]).toMatchObject(settings);
  const built = JSON.parse(readFileSync(join(playDir(t.f, ref), BUILT_GRAPH), "utf8")) as { nodes: Node[] };
  const live = graphOf(snap.workflowId).nodes;
  expect(built.nodes.map((n) => [n.name, n.code])).toEqual(live.map((n) => [n.name, n.code]));
  expect(built.nodes.some((n) => n.code?.startsWith(CODE))).toBe(true);
  approveB();
  expect((await advance(t.f, ref, { runner: scripted })).status).toBe("done");
  expect(loadPlay(t.f, ref).attempts.every((a) => a.outcome !== "flawed")).toBe(true);
});
