/**
 * The human output of the client and health commands (src/cli/OUTPUT-STYLE.md): each runs on the twin at a fixed
 * width (COLUMNS=80, no TTY, so no color), and we check its first line, that nothing is wider than 80 characters,
 * and its `next:` line.
 */
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { clayConfigHome, loadClient, loadFactory } from "../src/core/factory.ts";

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

function gwEnv(env: Record<string, string>, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], {
    cwd: root,
    env: { ...process.env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "80", NO_COLOR: "", HERDR_BIN_PATH: "/nonexistent/herdr", ...env },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const gw = (...args: string[]) => gwEnv({}, ...args);

/** Lines of output, without the trailing newline. */
const lines = (out: string) => out.replace(/\n$/, "").split("\n");

/** The OUTPUT-STYLE.md checks every restyled command gets. */
function styled(out: string, first: string | RegExp, next?: string) {
  const ls = lines(out);
  if (typeof first === "string") expect(ls[0]).toBe(first);
  else expect(ls[0]).toMatch(first);
  for (const l of ls) expect(l.length).toBeLessThanOrEqual(80);
  expect(out).not.toContain("\x1b["); // no TTY: no color
  if (next !== undefined) expect(ls.at(-1)).toBe(`next: ${next}`);
  return ls;
}

/** A twin factory: acme pinned with a long name and a play, globex added but never pinned. */
function factory() {
  root = mkdtempSync(join(tmpdir(), "gw-out-"));
  expect(gw("init", "--runner=scripted", "--clay=twin").code).toBe(0);
  expect(gw("client", "add", "acme", "--name", "Acme Corporation International Holdings", "--domain", "acme-international-holdings.com", "--workspace-id", "ws_demo").code).toBe(0);
  expect(gw("client", "add", "globex").code).toBe(0);
  expect(gw("idea", "acme", "lookalikes off last 45 days of closed-won", "--id", "la-01", "--no-run").code).toBe(0);
}

test("client list: a fitted table, then each onboarding client's next step", () => {
  factory();
  const r = gw("client", "list");
  expect(r.code).toBe(0);
  const ls = styled(r.out, "2 clients: 0 ready for plays, 2 still onboarding", "gw client research globex --domain <company.com>");
  expect(ls[2]).toMatch(/^CLIENT\s+NAME\s+CLAY WORKSPACE\s+STATUS\s+PLAYS$/);
  expect(ls.find((l) => l.startsWith("acme "))).toMatch(/^acme\s+Acme Corporation.*…\s+ws_demo\s+onboarding\s+1 ready$/);
  expect(ls.find((l) => l.startsWith("globex "))).toMatch(/^globex\s+not pinned\s+onboarding\s+none$/);
  expect(ls).toContain("next: gw client research acme");
  // --json keeps the old fields and adds ready, next and plays.
  const [acme] = JSON.parse(gw("client", "list", "--json").out);
  expect(acme).toEqual({
    id: "acme",
    name: "Acme Corporation International Holdings",
    domain: "acme-international-holdings.com",
    workspaceId: "ws_demo",
    workspaceName: null,
    ready: false,
    next: "gw client research acme",
    plays: { ready: 1 },
  });
}, 60_000);

test("client list with no clients says so and how to start", () => {
  root = mkdtempSync(join(tmpdir(), "gw-out-"));
  gw("init", "--runner=scripted", "--clay=twin");
  const r = gw("client", "list");
  styled(r.out, "No clients yet.", "gw client add <id> --domain <company.com>   # or gw start");
}, 30_000);

test("client status: a verdict, required and optional steps, a hint per distinct command, then next", () => {
  factory();
  const r = gw("client", "status", "globex");
  const ls = styled(r.out, "globex isn't ready for plays yet: 6 required steps left.", "gw client research globex --domain <company.com>   # domain");
  expect(ls).toContain("   REQUIRED");
  expect(ls).toContain("   OPTIONAL");
  expect(ls.find((l) => l.startsWith("✗  Clay workspace"))).toMatch(/not pinned$/);
  expect(ls).toContain("   → gw client login globex");
  expect(ls.filter((l) => l === "   → gw client research globex")).toHaveLength(1); // shared by several steps, shown once
  // A command wider than the terminal breaks before a flag, and still runs when pasted.
  const golden = ls.findIndex((l) => l.startsWith("   → gw client standard globex customer.definition"));
  expect(ls[golden]).toEndWith(" \\");
  expect(ls[golden + 1]!.trim()).toBe('--golden "companies:<record id>=excluded as customer"');
}, 60_000);

test("client standards, decisions and precedent: a count, a table, and where the rest is", () => {
  factory();
  styled(gw("client", "standards", "acme").out, "acme has no standards yet.", 'gw client standard acme customer.definition --rule "…"');
  gw("client", "standard", "acme", "customer.definition", "--rule", "Paying customer: Salesforce Account.Type = Customer and an active contract this quarter");
  const std = styled(gw("client", "standards", "acme").out, "acme has 1 standard; every plan must map each one.", 'gw client standard acme reach.company.exclude --rule "…"');
  expect(std.find((l) => l.startsWith("customer.definition"))).toMatch(/^customer\.definition\s+v1\s+Paying customer: .*…\s+none\s+none$/);

  styled(gw("client", "decisions", "acme").out, "acme has no decisions yet.", 'gw client decide acme outreach.sequencer "<tool>"');
  gw("client", "decide", "acme", "outreach.sequencer", "Outreach only", "--note", "from the kickoff");
  const dec = styled(gw("client", "decisions", "acme").out, "acme has 1 decision; every stage reads them from decisions.md.");
  expect(dec.find((l) => l.startsWith("outreach.sequencer"))).toMatch(/^outreach\.sequencer\s+Outreach only \(from the kick.*\s+\S+\s+\d{4}-\d\d-\d\d$/);

  styled(gw("client", "precedent", "acme").out, "acme has no precedent yet.", "gw status acme   # its plays");
  const line = (key: string, source: string) =>
    `${JSON.stringify({ key, answer: "Audience audseg_closedwon (closed-won in the last 45 days, US only)", source, evidence: "gw clay audiences get", play: "acme/old-01", at: "2026-11-01T00:00:00.000Z" })}\n`;
  appendFileSync(join(root, "clients", "acme", "answers.jsonl"), line("seeds.closed_won", "workspace") + line("standing.us-only", "standing"));
  const pre = styled(gw("client", "precedent", "acme").out, "acme has 2 precedent entries (1 play-scoped): the client's defaults for Clarify.", "gw client precedent acme --forget seeds.closed_won");
  expect(pre.find((l) => l.startsWith("seeds.closed_won"))).toMatch(/acme\/old-01\s+\[play-scoped\]$/);
}, 60_000);

test("models: one line on what it shows, then the fitted table", () => {
  factory();
  const ls = styled(gw("models").out, "The model and effort each of the 12 agents runs with, and where it's set.");
  expect(ls[2]).toMatch(/^AGENT\s+TIER\s+MODEL\s+FROM\s+EFFORT\s+FROM$/);
  expect(ls.find((l) => l.startsWith("verify "))).toMatch(/^verify\s+mid\s+\S+\s+\S+\s+\S+\s+\S+$/);
}, 30_000);

test("a copied client folder: every command refuses with the one-line fix, and gw doctor lists it", () => {
  factory();
  cpSync(join(root, "clients", "acme"), join(root, "clients", "acme-copy"), { recursive: true });
  const says = /clients\/acme-copy\/client\.yaml says id: acme, but its folder is clients\/acme-copy/;
  for (const args of [["client", "status", "acme-copy"], ["client", "list"], ["idea", "acme-copy", "lookalikes off closed-won", "--no-run"], ["client", "login", "acme-copy"]]) {
    const r = gw(...args);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(says);
  }
  expect(existsSync(join(root, "plays", "acme-copy"))).toBe(false);
  // gw doctor survives the mismatch: it names the folder and keeps checking the healthy client.
  const d = gw("doctor");
  expect(d.code).toBe(1);
  expect(d.out).toContain("client acme-copy identity");
  expect(d.out).toMatch(/clients\/acme-copy\/client\.yaml says id: acme/);
  expect(d.out).toContain("next: set id: acme-copy");
  expect(d.out).toContain("folder to clients/acme");
  expect(d.out).toMatch(/✓ client acme\s+twin mode/);
}, 60_000);

test("doctor groups its checks, and every ✗ has its next:", () => {
  root = mkdtempSync(join(tmpdir(), "gw-out-"));
  gw("init", "--clay", "live");
  gw("client", "add", "acme");
  const r = gwEnv({ GW_CLAY: "", GW_CLAY_BIN: "/nonexistent/clay" }, "doctor");
  expect(r.code).toBe(1);
  const ls = styled(r.out, /^✗ \d+ problems to fix/, "gw client login acme   # then the other fixes above");
  // Groups in order, each check under its own.
  const at = (h: string) => ls.indexOf(h);
  expect(at("tools")).toBeGreaterThan(0);
  expect(at("tools")).toBeLessThan(at("Clay"));
  expect(at("Clay")).toBeLessThan(at("Herdr"));
  expect(at("Herdr")).toBeLessThan(at("factory"));
  expect(at("factory")).toBeLessThan(at("clients"));
  const client = ls.findIndex((l) => l.startsWith("  ✗ client acme"));
  expect(client).toBeGreaterThan(at("clients"));
  // Every ✗ is followed (after its wrapped detail) by its next:.
  ls.forEach((l, i) => {
    if (!/^ {2}✗ /.test(l)) return;
    const after = ls.slice(i + 1);
    const end = after.findIndex((x) => /^ {2}[✓✗·] |^$/.test(x));
    expect(after.slice(0, end === -1 ? undefined : end).some((x) => x.trimStart().startsWith("next: "))).toBe(true);
  });
  // The fix wraps under the row; read together it is the whole command and its note.
  expect(`${ls[client + 1]!.trim()} ${ls[client + 2]!.trim()}`).toBe("next: gw client login acme # the checklist is in gw client status");
}, 30_000);

test("client audience list: before refresh, after refresh, --json, and duplicate-predicate warning on refresh", () => {
  factory();
  // Before refresh: points at gw client refresh.
  const empty = gw("client", "audience", "list", "acme");
  expect(empty.code).toBe(0);
  styled(empty.out, "acme has no workspace inventory yet.", "gw client refresh acme   # collect audiences, filters and counts");

  // Refresh seeded workspace, then render human table and --json.
  const ref = gwEnv({ GW_TWIN_WORKSPACE: "seeded" }, "client", "refresh", "acme");
  expect(ref.code).toBe(0);
  const list = gw("client", "audience", "list", "acme");
  expect(list.code).toBe(0);
  const ls = styled(list.out, /^acme has 1 saved audience \(refreshed \d{4}-\d\d-\d\d\)\.$/, "gw client refresh acme   # re-read audiences and counts");
  expect(ls[2]).toMatch(/^AUDIENCE\s+FILTER\s+COUNT\s+COUNTED\s+OWNER\s+USED BY\s+PINNED BY$/);
  expect(ls[3]).toContain("all records");
  expect(ls[3]).toContain("3");
  expect(ls[3]).toContain("client");

  const jsonOut = gw("client", "audience", "list", "acme", "--json");
  expect(jsonOut.code).toBe(0);
  const parsed = JSON.parse(jsonOut.out);
  expect(parsed).toMatchObject({
    client: "acme",
    workspaceId: "ws_demo",
    audiencesAvailable: true,
    warnings: [],
  });
  expect(parsed.audiences).toHaveLength(1);
  expect(parsed.audiences[0]).toMatchObject({
    entityType: "companies",
    id: "audseg_closedwon45d",
    name: "Closed-won last 45d",
    filter: { type: "GroupOp", combinationMode: "And", items: [] },
    filterSummary: "all records",
    count: 3,
    owner: "client",
    usedBy: [],
    pinnedBy: [],
  });
  expect(parsed.audiences[0].countedAt).toBeString();

  // Create two audiences with identical predicates under different names; refresh warns!
  const dupFilter = '{"type":"GroupOp","combinationMode":"And","items":[{"type":"BinOp","key":"country","operator":"Equal","value":"United States"}]}';
  const f = loadFactory(root);
  const acmeTwin = new ClayTwin(root, { configHome: clayConfigHome(f, loadClient(f, "acme")) });
  expect(acmeTwin.exec(["audiences", "create", "--entity-type", "companies", "--name", "US Accounts A", "--filter", dupFilter], root)!.exitCode).toBe(0);
  expect(acmeTwin.exec(["audiences", "create", "--entity-type", "companies", "--name", "US Accounts B", "--filter", dupFilter], root)!.exitCode).toBe(0);
  const dupRefresh = gwEnv({ GW_TWIN_WORKSPACE: "seeded" }, "client", "refresh", "acme");
  expect(dupRefresh.code).toBe(0);
  expect(dupRefresh.out).toContain("Duplicate companies audience predicates under different names");
  expect(dupRefresh.out).toContain("US Accounts A");
  expect(dupRefresh.out).toContain("US Accounts B");
}, 60_000);
