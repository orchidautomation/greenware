import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classify } from "../src/clay/classes.ts";
import { clayx, clayxReads, EXIT_DENIED, EXIT_WORKSPACE } from "../src/clay/clayx.ts";
import { loadClient } from "../src/core/factory.ts";
import { createPlay, loadPlay } from "../src/core/play.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { fakeClayBin, tempFactory, type TempFactory } from "./helpers.ts";

const query = 'select from companies where industry = "Software Development"';
const preview = ["searches", "preview", "create", "--entity-type", "companies", "--query", query];
const iterator = ["searches", "query-mode", "create", "--query", query];
const reference = ["searches", "query-mode", "reference", "--sections", "grammar,rules,company-fields"];
const page = ["searches", "query-mode", "run", "search_example", "--limit", "1"];
let t: TempFactory;
const oldBin = process.env.GW_CLAY_BIN;
beforeEach(() => {
  t = tempFactory();
});
afterEach(() => {
  if (oldBin === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = oldBin;
  t.cleanup();
});

test("Research and Plan receive query docs, an iterator handle, and an estimate, never row contents", async () => {
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
    "searches query-mode")
      if [ "$3" = reference ]; then echo '{"reference":"grammar"}'; else echo '{"searchId":"search_example","sourceType":"companies","data":["private sample"]}'; fi;;
    "searches preview") echo '{"entityType":"companies","method":"criteria","provider":"clay","revision":1,"preview":{"totalCount":42,"revision":1,"sampleRows":["private sample"]}}'; echo 'private sample' >&2;;`);
  for (const stage of ["research", "plan"] as const) {
    const o = { factory: t.f, client: loadClient(t.f, "acme"), stage, mode: "live" as const };
    const [docs, nonRead] = await clayxReads([reference, preview], o);
    expect(docs?.json).toEqual({ reference: "grammar" });
    expect(nonRead?.stderr).toContain("not_a_read");
    const handle = clayx(iterator, o);
    expect(handle.json).toEqual({ searchId: "search_example", sourceType: "companies" });
    expect(JSON.stringify(handle)).not.toContain("private sample");
    const count = clayx(preview, o);
    expect(count.exitCode).toBe(0);
    expect(JSON.parse(count.stdout)).toEqual({ preview: { totalCount: 42 } });
    expect(count.json).toEqual({ preview: { totalCount: 42 } });
    expect(JSON.stringify(count)).not.toContain("private sample");
    const denied = clayx(page, o);
    expect(JSON.parse(denied.stderr).error).toMatchObject({ code: "stage_permission_denied", details: { permittedStages: ["verify"] } });
  }
  expect(classify(reference).cls).toBe("read");
  expect(classify(page).cls).toBe("spend");
  expect(clayx(iterator, { factory: t.f, client: loadClient(t.f, "acme"), stage: "verify", mode: "live" }).exitCode).toBe(0);
});

test("paid pages, exports, bulk preview rows, provider switches, and undocumented sizing forms never dispatch", () => {
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, "");
  for (const stage of ["research", "plan"] as const) {
    const opts = { factory: t.f, client: loadClient(t.f, "acme"), stage, mode: "live" as const };
    for (const args of [
      page, ["searches", "query-mode", "export", "search_example"],
      ["searches", "preview", "read", "sscp_example", "--all-preview-rows"],
      ["searches", "preview", "edit", "sscp_example", "--query", query],
      [...preview, "--provider=google_maps"], [...preview, "--inputs", "{}"], [...preview, "--query", query],
      [...preview, "--workflow-id", "wf_1"], [...preview, "--", "run"],
      ["searches", "preview", "create", "--entity-type", "people", "--query", query],
      ["searches", "query-mode", "create", "--query", "count from people"], [...iterator, "--limit", "20"],
    ]) {
      expect(clayx(args, opts).exitCode).toBe(EXIT_DENIED);
    }
  }
  expect(clayx([...preview, "--"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "publish", mode: "live" }).exitCode).toBe(EXIT_DENIED);
  expect(existsSync(join(t.f.root, "clay-calls.txt"))).toBe(false);
});

test("sizing needs a permitted stage and pinned, matching workspace", () => {
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, "", "ws_other");
  const o = { factory: t.f, client: loadClient(t.f, "acme"), mode: "live" as const };
  expect(clayx(preview, { ...o, stage: "spec" }).exitCode).toBe(EXIT_DENIED);
  expect(clayx(preview, { ...o, stage: "human" }).exitCode).toBe(EXIT_DENIED);
  expect(clayx(iterator, { ...o, stage: "plan", client: { ...o.client, clayWorkspaceId: null } }).exitCode).toBe(EXIT_WORKSPACE);
  expect(clayx(preview, { ...o, stage: "research" }).exitCode).toBe(EXIT_WORKSPACE);
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim()).toBe("whoami");
});

test("missing or stale estimates and Clay errors never return record contents or a made-up zero", () => {
  const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "research" as const, mode: "live" as const };
  for (const fields of [
    { previewSkipped: { reason: "private sample" } },
    { preview: { totalCount: "private sample", revision: 1 } },
    { preview: { totalCount: 42, revision: 0 } },
    { preview: { totalCount: -1, revision: 1 } },
    { preview: { totalCount: 42, revision: 1, isCurrent: false } },
    { entityType: "people", preview: { totalCount: 42, revision: 1 } },
  ]) {
    const stdout = JSON.stringify({ entityType: "companies", method: "criteria", provider: "clay", revision: 1, ...fields, private: "private sample" });
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"searches preview") echo '${stdout}'; echo 'private sample' >&2;;`);
    const r = clayx(preview, o);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(JSON.stringify(r)).not.toContain("private sample");
  }
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"searches preview") echo 'private sample'; echo '{"error":{"code":"auth_forbidden","message":"private sample"}}' >&2; exit 3;;`);
  const r = clayx(preview, o);
  expect(r.exitCode).toBe(3);
  expect(r.stdout).toBe("");
  expect(r.stderr).toContain("auth_forbidden");
  expect(JSON.stringify(r)).not.toContain("private sample");
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"searches preview") echo '{"entityType":"companies","method":"criteria","provider":"clay","revision":1,"preview":{"totalCount":0,"revision":1}}';;`);
  expect(clayx(preview, o).json).toEqual({ preview: { totalCount: 0 } });
});

test("the rendered Plan asks for an account agent before lookup chains under an Audiences trigger", () => {
  const play = loadPlay(t.f, createPlay(t.f, "acme", "score closed-won accounts"));
  const prompt = renderStagePrompt(t.f, play, "plan", []);
  expect(prompt).toMatch(/under an Audiences trigger[^\n]*account agent[^\n]*before[^\n]*(?:SOQL|lookup)/i);
  expect(prompt).toContain("searches preview create --entity-type");
});
