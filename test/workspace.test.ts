import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { researchClient } from "../src/cli/client-setup.ts";
import { clientDir } from "../src/core/factory.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_CLAY_BIN;
});

test("refresh writes workspace facts: counts, saved audiences and field ids", async () => {
  t = tempFactory();
  const w = await refreshWorkspace(t.f, "acme");
  expect(w.recordCounts).toEqual({ companies: 3, people: 3, deals: null });
  expect(w.audiencesAvailable).toBe(true);
  expect(w.audiences.companies?.[0]).toMatchObject({ id: "audseg_closedwon45d" });
  expect(w.fields.companies).toContainEqual({ id: "audf_customer", name: "Active Customer", dataType: "boolean" });
  expect(JSON.parse(readFileSync(join(clientDir(t.f, "acme"), "workspace.json"), "utf8")).workspaceId).toBe("ws_demo");
});

/** A live-mode client whose every Audiences read fails with `code` (Clay's error envelope, exit `exit`). */
function audiencesFail(code: string, exit: number) {
  t = tempFactory();
  t.f.config.clay = "live";
  const err = JSON.stringify({ error: { code, message: `Clay said ${code}` } });
  // The rest of the workspace reads fine: the twin's two house functions, so research's scripted shortlist places both.
  const fns = JSON.stringify({ workspace: { id: "ws_demo" }, data: [{ id: "wf_twinfn_route", name: "route_to_owner", kind: "workflow_function" }, { id: "function:t_suppress", name: "suppression_check", entityType: "company" }] });
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `  "whoami"*) echo '{"workspace":{"id":"ws_demo","name":"Acme Inc"}}';;\n  "functions list") echo '${fns}';;\n  audiences*) echo '${err}' >&2; exit ${exit};;`);
}

test("a Clay plan without Audiences is a fact, not a failure: refresh writes audiencesAvailable false and status stays ready-able", async () => {
  audiencesFail("plan_upgrade_required", 1);
  const w = await refreshWorkspace(t.f, "acme");
  const saved = JSON.parse(readFileSync(join(clientDir(t.f, "acme"), "workspace.json"), "utf8"));
  expect(saved).toMatchObject({ audiencesAvailable: false, audiencesUnavailable: "Clay said plan_upgrade_required", recordCounts: { companies: null, people: null, deals: null }, audiences: {}, fields: {} });
  expect(w.audiencesAvailable).toBe(false);
  const item = clientReadiness(t.f, "acme").items.find((i) => i.key === "workspace")!;
  expect(item.state).toBe("done");
  expect(item.detail).toContain("Audiences unavailable on this Clay plan");
});

test("other Audiences failures (auth, mixed errors) still fail the refresh and write nothing", async () => {
  audiencesFail("auth_required", 3);
  await expect(refreshWorkspace(t.f, "acme")).rejects.toThrow(/Couldn't read acme's Audiences: .*auth_required/);
  expect(existsSync(join(clientDir(t.f, "acme"), "workspace.json"))).toBe(false);
});

test("research on a plan without Audiences finishes, warns once, and still shortlists functions", async () => {
  audiencesFail("plan_upgrade_required", 1);
  const lines: string[] = [];
  await researchClient(t.f, "acme", { domain: "acme.example", log: (l) => lines.push(l) });
  const dir = clientDir(t.f, "acme");
  expect(existsSync(join(dir, "research", "brief.md"))).toBe(true);
  expect(existsSync(join(dir, "workspace.json"))).toBe(true);
  expect(lines.filter((l) => l.includes("Audiences unavailable on this Clay plan"))).toHaveLength(1);
  expect(lines.some((l) => l.startsWith("Function shortlist"))).toBe(true);
});

test("saved audiences past Clay's first page are collected; a walk that fails leaves that type out rather than cut short (ORCHID-603)", async () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const page = (id: string, cursor?: string) => JSON.stringify({ workspace: { id: "ws_demo" }, data: [{ id, name: id }], ...(cursor ? { cursor } : {}) });
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `  "audiences list") case "$*" in
      *"people --cursor"*) echo '{"error":{"code":"network_error","message":"reset"}}' >&2; exit 5;;
      *people*) echo '${page("audseg_p1", "p2")}';;
      *"--cursor c2"*) echo '${page("audseg_2")}';;
      *) echo '${page("audseg_1", "c2")}';;
    esac;;`);
  const w = await refreshWorkspace(t.f, "acme");
  expect(w.audiences.companies?.map((a) => a.id)).toEqual(["audseg_1", "audseg_2"]);
  expect(w.audiences.people).toBeUndefined();
});
