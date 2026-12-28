import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clearFaults, injectFault } from "../src/clay/twin-faults.ts";
import { checkClient } from "../src/core/check.ts";
import { listInbox } from "../src/core/inbox.ts";
import { acknowledge } from "../src/core/inbox-acks.ts";
import { nextStep } from "../src/core/next.ts";
import { pausePlay } from "../src/core/pause.ts";
import { playDir } from "../src/core/play.ts";
import { nowLines } from "../src/tui/now.ts";
import { approved, EDITED, tidyAfterwards, World } from "./publish-world.ts";

tidyAfterwards();

/** ORCHID-794: the workflow a function was made from isn't approved to run. When somebody publishes it, every view says so. */

setDefaultTimeout(60_000);
const CONVERT = "workflows groups publish-as-function";
const NOBODY = "is live in Clay, and nobody approved that";

const published = async (kind: "function" | "routine", during?: (w: World) => void) => {
  const w = new World(await approved(kind), kind);
  w.watching = true;
  w.onCall = (_n, args, run) => {
    const answer = run();
    if (args.join(" ").startsWith(CONVERT)) during?.(w);
    return answer;
  };
  await w.run();
  w.watching = false;
  expect(w.play.status).toBe("done");
  return w;
};
const gw = (w: World, ...args: string[]) => {
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli", "main.ts"), ...args], { cwd: w.f.root, env: { ...process.env, HOME: w.f.root, GW_HOME: w.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "300" } });
  return { code: r.exitCode, out: `${r.stdout}${r.stderr}`.replace(/\s+/g, " ") };
};
const triggers = (w: World) => w.state((s) => s.workflows[w.wf].triggers.map((t: { status: string }) => t.status)) as string[];
const items = (w: World) => checkClient(w.f, "acme").plays[0]!.items;

for (const kind of ["function", "routine"] as const) test(`${kind}: somebody publishes the source after gw is done: gw check, gw show, the inbox and the board name it, never "all fine"`, async () => {
  const w = await published(kind);
  expect(gw(w, "show", `acme/${w.ref.id}`).out).toContain("Not checked since it was published: gw check acme");
  expect(gw(w, "check", "acme").out).toContain("all fine");
  w.publish();
  expect(triggers(w)).toContain("live");
  const { code, out } = gw(w, "check", "acme");
  expect(out).not.toContain("all fine");
  expect(out).toContain(`(${w.wf}) ${NOBODY}: its`);
  expect(out).toContain("trigger starts it");
  expect(code).toBe(0);
  const show = gw(w, "show", `acme/${w.ref.id}`).out;
  expect(show).toContain(`UTC) found: - drift: its source workflow`);
  expect(show).toContain(NOBODY);
  expect(JSON.parse(gw(w, "show", `acme/${w.ref.id}`, "--json").out)).toMatchObject({ lastCheck: { found: [{ kind: "drift", key: `drift:acme/${w.ref.id}:source` }] }, next: { reason: expect.stringContaining("nobody approved that") } });
  expect(listInbox(w.f)).toMatchObject([{ kind: "drift", detail: expect.stringContaining("If it shouldn't run, unpublish it in Clay, or pause its triggers there: https://") }]);
  expect(nowLines(w.f, w.play).map((l) => l.text).join(" ")).toContain("Needs you");
  // The conversion itself changed the source: that isn't an edit.
  expect(out).not.toContain("edited since the test");
});

test("an edit in it that nobody approved is named too, and what the conversion changed is not", async () => {
  const w = await published("function");
  const node = w.state((s) => s.workflows[w.wf].nodes[0]);
  w.clay("workflows", "nodes", "update", w.wf, node.id, "--input", JSON.stringify({ description: EDITED }));
  w.publish();
  const [item] = items(w);
  expect(item!.title).toMatch(/nobody approved that: .*; edited since the test: /);
  expect(item!.title).toContain(node.name);
  // What the conversion took out is no edit.
  expect(item!.detail).not.toContain("removed");
});

test("gw pause stops the function and not its source, so a pause doesn't hide it", async () => {
  const w = await published("function");
  w.publish();
  expect(items(w)).toHaveLength(1);
  await pausePlay(w.f, w.ref);
  expect(listInbox(w.f).map((x) => x.key)).toContain("drift:acme/function-01:source");
  expect(items(w).map((x) => x.key)).toContain("drift:acme/function-01:source");
});

test("a source Clay doesn't show is unknown, never fine", async () => {
  const w = await published("function");
  for (const command of ["workflows get", "workflows triggers list"]) {
    injectFault(w.f.root, { command, match: w.wf, kind: "error", exitCode: 1, code: "internal", message: "try later", times: 9 });
    const { code, out } = gw(w, "check", "acme");
    clearFaults(w.f.root);
    expect(code).toBe(1);
    expect(out).toContain("whether its source workflow is live couldn't be read");
    expect(out).not.toContain("all fine");
    expect(gw(w, "show", "acme/function-01").out).toContain("couldn't check: whether its source workflow is live couldn't be read");
  }
});

test("its steps can't be read: it is live all the same, and the edits are what isn't known", async () => {
  const w = await published("function");
  w.publish();
  injectFault(w.f.root, { command: "workflows snapshots list", match: w.wf, kind: "error", exitCode: 1, code: "internal", message: "try later", times: 9 });
  const check = checkClient(w.f, "acme").plays[0]!;
  expect(check.items[0]!.title).toContain("whether it was edited since the test couldn't be read");
  expect(check.unread).toEqual([expect.stringContaining("what was edited in its live source workflow couldn't be read")]);
});

test("live when Publish looks: gw show and ops.md say it at once, until a check finds it stopped", async () => {
  const w = await published("function", (x) => x.publish());
  const ops = () => readFileSync(join(playDir(w.f, w.ref), "ops.md"), "utf8");
  expect(ops()).toContain(`(${w.wf}) ${NOBODY}`);
  expect(gw(w, "show", "acme/function-01").out).toContain(NOBODY);
  expect(nextStep(w.f, w.play).reason).toContain("nobody approved that (gw show acme/function-01)");
  w.unpublish();
  w.state((s) => s.workflows[w.wf].triggers.forEach((t: { status: string }) => (t.status = "draft")), true);
  expect(items(w)).toEqual([]);
  expect(gw(w, "show", "acme/function-01").out).not.toContain(NOBODY);
  expect(nextStep(w.f, w.play).reason).not.toContain("source workflow");
});

test("a rep's name typed in the source workflow in Clay is in gw check, not in what git takes", async () => {
  const w = await published("function", (x) => {
    x.publish();
    x.state((s) => {
      s.workflows[x.wf].name = "Normalize for Riley Moss";
      s.workflows[x.wf].nodes[0].name = "Ask riley@acme.example";
    }, true);
    x.clay("workflows", "nodes", "update", x.wf, x.state((s) => s.workflows[x.wf].nodes[0].id), "--input", JSON.stringify({ description: EDITED }));
    x.publish();
  });
  for (const file of ["ops.md", "state.json", "events.jsonl"]) expect(readFileSync(join(playDir(w.f, w.ref), file), "utf8")).not.toMatch(/riley/i);
  expect(readFileSync(join(playDir(w.f, w.ref), "ops.md"), "utf8")).toMatch(/source workflow \(wf_\w+\) is live in Clay, and nobody approved that: .*; edited since the test \(\d+ changes?\)/);
  expect(items(w)[0]!.title).toMatch(/source workflow "Normalize for Riley Moss" .*; edited since the test: "Ask riley@acme.example" changed/);
});

test("a person says why it may stay live: it is hidden until another version or trigger is", async () => {
  const w = await published("function");
  w.publish();
  acknowledge(w.f, items(w)[0]!, "we use it for a demo", { by: "dana" });
  expect(listInbox(w.f)).toEqual([]);
  expect(gw(w, "show", "acme/function-01").out).not.toContain(NOBODY);
  w.clay("workflows", "nodes", "update", w.wf, w.state((s) => s.workflows[w.wf].nodes[0].id), "--input", JSON.stringify({ description: EDITED }));
  w.publish();
  items(w);
  expect(listInbox(w.f)).toHaveLength(1);
});

test("a workflow play: what the last check found is in gw show too", async () => {
  const w = new World(await approved("workflow"), "workflow");
  await w.run();
  while (w.play.status === "ready") await w.run();
  expect(w.play.status).toBe("done");
  w.edit();
  w.publish();
  expect(gw(w, "show", "acme/p-01").out).not.toContain("edited in Clay");
  gw(w, "check", "acme");
  expect(gw(w, "show", "acme/p-01").out).toContain("found: - drift: edited in Clay since Gate B");
});
