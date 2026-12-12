import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { researchClient } from "../src/cli/client-setup.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { addClient, clayConfigHome, clientDir, loadClient } from "../src/core/factory.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { duplicatePredicateWarnings, refreshWorkspace, summarizeAudienceFilter } from "../src/core/workspace.ts";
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
  expect(w.audiences.companies?.[0]).toMatchObject({
    id: "audseg_closedwon45d",
    name: "Closed-won last 45d",
    filter: { type: "GroupOp", combinationMode: "And", items: [] },
    count: 3,
    owner: "client",
    usedBy: [],
    pinnedBy: [],
  });
  expect(w.audiences.companies?.[0]?.countedAt).toBeString();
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

test("incremental refresh skips audiences get and search-count when updatedAt has not moved, and re-fetches when it moves", async () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const logFile = join(t.f.root, "clay-calls.log");
  const tsFile = join(t.f.root, "updated-at.txt");
  writeFileSync(tsFile, "2026-12-10T00:00:00.000Z");

  process.env.GW_CLAY_BIN = fakeClayBin(
    t.f.root,
    `  "whoami"*) echo '{"workspace":{"id":"ws_demo","name":"Acme Inc"}}';;
  "audiences list")
    TS=$(cat "${tsFile}")
    if [[ "$*" == *"companies"* ]]; then
      echo "{\\"workspace\\":{\\"id\\":\\"ws_demo\\"},\\"data\\":[{\\"id\\":\\"audseg_1\\",\\"name\\":\\"US Fintech\\",\\"entityType\\":\\"companies\\",\\"description\\":null,\\"updatedAt\\":\\"$TS\\"}]}"
    else
      echo '{"workspace":{"id":"ws_demo"},"data":[]}'
    fi
    ;;
  "audiences get")
    echo "get:$3" >> "${logFile}"
    TS=$(cat "${tsFile}")
    echo "{\\"workspace\\":{\\"id\\":\\"ws_demo\\"},\\"id\\":\\"audseg_1\\",\\"name\\":\\"US Fintech\\",\\"entityType\\":\\"companies\\",\\"description\\":null,\\"updatedAt\\":\\"$TS\\",\\"filter\\":{\\"type\\":\\"GroupOp\\",\\"combinationMode\\":\\"And\\",\\"items\\":[{\\"type\\":\\"BinOp\\",\\"key\\":\\"country\\",\\"operator\\":\\"Equal\\",\\"value\\":\\"United States\\"}]}}"
    ;;
  "audiences records")
    if [[ "$*" == *"--audience-id audseg_1"* ]]; then
      echo "count:audseg_1" >> "${logFile}"
      echo '{"workspace":{"id":"ws_demo"},"count":42}'
    else
      echo '{"workspace":{"id":"ws_demo"},"count":100}'
    fi
    ;;
  "audiences fields")
    echo '{"workspace":{"id":"ws_demo"},"data":[]}'
    ;;
  "signals list")
    echo '{"workspace":{"id":"ws_demo"},"data":[]}'
    ;;`,
  );

  // First refresh fetches get + count.
  const w1 = await refreshWorkspace(t.f, "acme");
  expect(w1.audiences.companies?.[0]).toMatchObject({ id: "audseg_1", count: 42, updatedAt: "2026-12-10T00:00:00.000Z" });
  expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual(["get:audseg_1", "count:audseg_1"]);

  // Second refresh with same updatedAt skips both get and count.
  writeFileSync(logFile, "");
  const w2 = await refreshWorkspace(t.f, "acme");
  expect(w2.audiences.companies?.[0]?.count).toBe(42);
  expect(w2.audiences.companies?.[0]?.countedAt).toBe(w1.audiences.companies?.[0]?.countedAt);
  expect(readFileSync(logFile, "utf8").trim()).toBe("");

  // Third refresh after updatedAt moves re-fetches get and count.
  writeFileSync(tsFile, "2026-12-11T12:00:00.000Z");
  const w3 = await refreshWorkspace(t.f, "acme");
  expect(w3.audiences.companies?.[0]?.updatedAt).toBe("2026-12-11T12:00:00.000Z");
  expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual(["get:audseg_1", "count:audseg_1"]);
});

test("count failure is recorded per audience without failing the refresh", async () => {
  t = tempFactory();
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(
    t.f.root,
    `  "whoami"*) echo '{"workspace":{"id":"ws_demo","name":"Acme Inc"}}';;
  "audiences list")
    if [[ "$*" == *"companies"* ]]; then
      echo '{"workspace":{"id":"ws_demo"},"data":[{"id":"audseg_ok","name":"Good","entityType":"companies","updatedAt":"2026-12-10T00:00:00.000Z"},{"id":"audseg_bad","name":"Broken Count","entityType":"companies","updatedAt":"2026-12-10T00:00:00.000Z"}]}'
    else
      echo '{"workspace":{"id":"ws_demo"},"data":[]}'
    fi
    ;;
  "audiences get")
    if [[ "$3" == "audseg_ok" ]]; then
      echo '{"workspace":{"id":"ws_demo"},"id":"audseg_ok","name":"Good","entityType":"companies","description":null,"filter":{"type":"GroupOp","combinationMode":"And","items":[]}}'
    else
      echo '{"workspace":{"id":"ws_demo"},"id":"audseg_bad","name":"Broken Count","entityType":"companies","description":null,"filter":{"type":"GroupOp","combinationMode":"And","items":[{"type":"BinOp","key":"industry","operator":"Equal","value":"SaaS"}]}}'
    fi
    ;;
  "audiences records")
    if [[ "$*" == *"--audience-id audseg_ok"* ]]; then
      echo '{"workspace":{"id":"ws_demo"},"count":12}'
    elif [[ "$*" == *"--audience-id audseg_bad"* ]]; then
      echo '{"error":{"code":"upstream_timeout","message":"count query timed out"}}' >&2
      exit 1
    else
      echo '{"workspace":{"id":"ws_demo"},"count":100}'
    fi
    ;;
  "audiences fields")
    echo '{"workspace":{"id":"ws_demo"},"data":[]}'
    ;;
  "signals list")
    echo '{"workspace":{"id":"ws_demo"},"data":[]}'
    ;;`,
  );

  const w = await refreshWorkspace(t.f, "acme");
  const okRow = w.audiences.companies?.find((a) => a.id === "audseg_ok")!;
  const badRow = w.audiences.companies?.find((a) => a.id === "audseg_bad")!;
  expect(okRow.count).toBe(12);
  expect(okRow.countError).toBeUndefined();
  expect(badRow.count).toBeNull();
  expect(badRow.countedAt).toBeNull();
  expect(badRow.countError).toContain("count query timed out");
});

test("entity-type mismatch is refused before any search-count call", async () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const countCallsFile = join(t.f.root, "count-calls.log");
  process.env.GW_CLAY_BIN = fakeClayBin(
    t.f.root,
    `  "whoami"*) echo '{"workspace":{"id":"ws_demo","name":"Acme Inc"}}';;
  "audiences list")
    if [[ "$*" == *"companies"* ]]; then
      echo '{"workspace":{"id":"ws_demo"},"data":[{"id":"audseg_mismatch_list","name":"Wrong List Entity","entityType":"people"},{"id":"audseg_mismatch_get","name":"Wrong Get Entity","entityType":"companies"}]}'
    else
      echo '{"workspace":{"id":"ws_demo"},"data":[]}'
    fi
    ;;
  "audiences get")
    echo '{"workspace":{"id":"ws_demo"},"id":"audseg_mismatch_get","name":"Wrong Get Entity","entityType":"people","description":null,"filter":{"type":"GroupOp","combinationMode":"And","items":[]}}'
    ;;
  "audiences records")
    if [[ "$*" == *"--audience-id"* ]]; then
      echo "$*" >> "${countCallsFile}"
      echo '{"workspace":{"id":"ws_demo"},"count":99}'
    else
      echo '{"workspace":{"id":"ws_demo"},"count":100}'
    fi
    ;;
  "audiences fields")
    echo '{"workspace":{"id":"ws_demo"},"data":[]}'
    ;;
  "signals list")
    echo '{"workspace":{"id":"ws_demo"},"data":[]}'
    ;;`,
  );

  const w = await refreshWorkspace(t.f, "acme");
  expect(existsSync(countCallsFile)).toBe(false);
  const byId = Object.fromEntries((w.audiences.companies ?? []).map((a) => [a.id, a]));
  expect(byId.audseg_mismatch_list?.count).toBeNull();
  expect(byId.audseg_mismatch_list?.countError).toContain("entity-type mismatch: expected companies, got people");
  expect(byId.audseg_mismatch_get?.count).toBeNull();
  expect(byId.audseg_mismatch_get?.countError).toContain("entity-type mismatch: expected companies, got people");
  expect(w.warnings?.length).toBeGreaterThanOrEqual(2);
});

test("duplicate predicates under different names produce a warning regardless of GroupOp item order", () => {
  const filterA = {
    type: "GroupOp",
    combinationMode: "And",
    items: [
      { type: "BinOp", key: "country", operator: "Equal", value: "United States" },
      { type: "BinOp", key: "industry", operator: "Equal", value: "Financial Services" },
    ],
  };
  const filterB = {
    type: "GroupOp",
    combinationMode: "AND",
    items: [
      { type: "BinOp", key: "industry", operator: "Equal", value: "Financial Services" },
      { type: "BinOp", key: "country", operator: "Equal", value: "United States" },
    ],
  };
  const warnings = duplicatePredicateWarnings({
    companies: [
      { id: "audseg_a", name: "US Fintech", description: null, filter: filterA },
      { id: "audseg_b", name: "Fintech USA", description: null, filter: filterB },
    ],
  });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("Duplicate companies audience predicates under different names");
  expect(warnings[0]).toContain("US Fintech");
  expect(warnings[0]).toContain("Fintech USA");
  expect(summarizeAudienceFilter(filterA)).toBe('country Equal "United States" AND industry Equal "Financial Services"');
});

test("owner, usedBy, pinnedBy and two-client isolation: one client's inventory never appears in another client's workspace", async () => {
  t = tempFactory();
  addClient(t.f, { id: "globex", name: "Globex Corp", domain: "globex.example", clayWorkspaceId: "ws_demo2" });
  const acmeClient = loadClient(t.f, "acme");
  const globexClient = loadClient(t.f, "globex");

  const acmeTwin = new ClayTwin(t.f.root, { configHome: clayConfigHome(t.f, acmeClient) });
  const globexTwin = new ClayTwin(t.f.root, { configHome: clayConfigHome(t.f, globexClient) });

  // Create distinct audiences and signals in each client's twin workspace.
  const acmeAud = acmeTwin.exec(
    ["audiences", "create", "--entity-type", "companies", "--name", "Acme ICP", "--filter", '{"type":"GroupOp","combinationMode":"And","items":[{"type":"BinOp","key":"country","operator":"Equal","value":"United States"}]}'],
    process.cwd(),
  )!;
  expect(acmeAud.exitCode).toBe(0);
  const acmeAudId = (JSON.parse(acmeAud.stdout) as { id: string }).id;

  const acmeExisting = acmeTwin.exec(
    ["audiences", "create", "--entity-type", "companies", "--name", "Acme Client List", "--filter", '{"type":"GroupOp","combinationMode":"And","items":[{"type":"BinOp","key":"industry","operator":"Equal","value":"Financial Services"}]}'],
    process.cwd(),
  )!;
  expect(acmeExisting.exitCode).toBe(0);
  const acmeExistingId = (JSON.parse(acmeExisting.stdout) as { id: string }).id;

  const acmeSig = acmeTwin.exec(
    ["signals", "create", "--type", "NewHire", "--name", "Acme Hiring", "--input", JSON.stringify({ entityType: "ACCOUNT", segmentIds: [acmeAudId] })],
    process.cwd(),
  )!;
  expect(acmeSig.exitCode).toBe(0);
  const acmeSigId = (JSON.parse(acmeSig.stdout) as { id: string }).id;

  const globexAud = globexTwin.exec(
    ["audiences", "create", "--entity-type", "companies", "--name", "Globex Only", "--filter", '{"type":"GroupOp","combinationMode":"And","items":[{"type":"BinOp","key":"country","operator":"Equal","value":"Canada"}]}'],
    process.cwd(),
  )!;
  expect(globexAud.exitCode).toBe(0);
  const globexAudId = (JSON.parse(globexAud.stdout) as { id: string }).id;

  // Record a factory-owned play using acmeAudId and a published workflow for acme, plus a separate play for globex.
  const acmePlay = createPlay(t.f, "acme", "acme outreach", { id: "acme-01" });
  writeSignedRecord(t.f, join(playDir(t.f, acmePlay), "setup.json"), "setup.json", {
    appliedAt: "2026-12-10T00:00:00.000Z",
    fields: {},
    audiences: { "Acme ICP": acmeAudId },
    audienceFilters: {},
    existingAudiences: [acmeExistingId],
    audienceCounts: {},
    records: {},
    external: [],
  });
  writeFileSync(join(playDir(t.f, acmePlay), "published.json"), JSON.stringify({ workflowId: "wf_acme_1" }));

  const globexPlay = createPlay(t.f, "globex", "globex outreach", { id: "globex-01" });
  writeSignedRecord(t.f, join(playDir(t.f, globexPlay), "setup.json"), "setup.json", {
    appliedAt: "2026-12-10T00:00:00.000Z",
    fields: {},
    audiences: { "Globex Only": globexAudId },
    audienceFilters: {},
    existingAudiences: [],
    audienceCounts: {},
    records: {},
    external: [],
  });
  writeFileSync(join(playDir(t.f, globexPlay), "published.json"), JSON.stringify({ workflowId: "wf_globex_1" }));

  const wAcme = await refreshWorkspace(t.f, "acme");
  const wGlobex = await refreshWorkspace(t.f, "globex");

  const acmeIcp = wAcme.audiences.companies?.find((a) => a.id === acmeAudId);
  expect(acmeIcp).toBeDefined();
  expect(acmeIcp?.owner).toBe("factory");
  expect(acmeIcp?.usedBy).toEqual(["acme/acme-01 (wf_acme_1)"]);
  expect(acmeIcp?.pinnedBy).toEqual([`${acmeSigId} (Acme Hiring)`]);

  const acmeReused = wAcme.audiences.companies?.find((a) => a.id === acmeExistingId);
  expect(acmeReused?.owner).toBe("client");
  expect(acmeReused?.usedBy).toEqual(["acme/acme-01 (wf_acme_1)"]);

  // Strict two-client isolation: neither client sees the other's audiences, plays, or signals.
  const acmeRaw = readFileSync(join(clientDir(t.f, "acme"), "workspace.json"), "utf8");
  const globexRaw = readFileSync(join(clientDir(t.f, "globex"), "workspace.json"), "utf8");
  expect(acmeRaw).not.toContain("Globex Only");
  expect(acmeRaw).not.toContain("globex/globex-01");
  expect(acmeRaw).not.toContain("wf_globex_1");
  expect(globexRaw).not.toContain("Acme ICP");
  expect(globexRaw).not.toContain("acme/acme-01");
  expect(globexRaw).not.toContain("wf_acme_1");
  expect(globexRaw).not.toContain("Acme Hiring");

  const globexOnly = wGlobex.audiences.companies?.find((a) => a.id === globexAudId);
  expect(globexOnly?.owner).toBe("factory");
  expect(globexOnly?.usedBy).toEqual(["globex/globex-01 (wf_globex_1)"]);
  expect(globexOnly?.pinnedBy).toEqual([]);
});
