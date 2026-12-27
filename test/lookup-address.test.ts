/** A person says once that a GET to one address only looks something up; every later play of the client uses it (ORCHID-739). */
import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkDeclarations, openDeclarations } from "../src/core/declarations.ts";
import { type DraftFacts, draftWrites, stepWrites } from "../src/core/draft-reach.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { lookupAddress, plannedLookups, vouchForAddress } from "../src/core/lookup-address.ts";
import { testableCommand } from "../src/core/made-events.ts";
import { eventRule } from "../src/core/made-guard.ts";
import { createPlay, loadPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { declareReadOnly, loadReadOnly } from "../src/core/read-only-functions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
  delete process.env.GW_STAGE;
});

const HOST = "https://api.example.com/v1/company";
const BARE = `${HOST}?domain={row}&format=json`;
/** The same with the header LOOKUP fixes. */
const ADDRESS = `${BARE} [accept: application/json]`;
const lit = (value: unknown) => ({ type: "static", value });
const ref = (expression: string) => ({ type: "reference", expression });
const LOOKUP = { method: lit("GET"), url: lit(HOST), "queryString|domain": ref("{{domain}}"), queryString: lit({ format: "json" }), "headers|Accept": lit("application/json"), followRedirects: lit(true), body: lit("") };
type Body = Record<string, unknown>;
const http = (inputMappingConfig: object, over: Body = {}, tool: Body = {}): Body => ({ nodeType: "tool", inputSchema: { type: "object", properties: { domain: { type: "string", sourceNodeId: "tn", sourcePath: "$.domain" } } }, tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "http-api-v2", inputMappingConfig, ...tool }], ...over });
const draft = (...steps: Body[]) => ({ summary: { workflowId: "wf_1", triggers: [{ id: "trg_1", nodeId: "tn" }], edges: [] }, nodes: steps.map((s, i) => ({ id: `n${i}`, name: `Look up ${i}`, ...s, incomingEdges: [{ sourceNode: "tn" }] })) });
const said = (...ids: string[]): DraftFacts["readOnly"] => ids.map((id) => ({ id, by: "pat", at: "2026-01-01T00:00:00Z", seen: {}, showed: "a web address" }));
const facts = (...ids: string[]): DraftFacts => ({ switches: [], readOnly: said(...ids), client: "acme", play: "p", read: () => undefined });
const asks = (body: Body) => draftWrites(draft(body), null, facts()).map((w) => w.declare);

test("one address is written one way, and what a person couldn't judge from it is no address", () => {
  for (const [given, is] of [
    [HOST, HOST], ["https://API.example.com:443/v1/./x/../company", HOST], ["https://api.example.com", "https://api.example.com/"], [`${HOST}?format=json&domain={row}`, BARE], [`${HOST}?format=json&domain={row}  [Accept:application/json]`, ADDRESS], [`${HOST} [x-b: 2] [X-A: 1 and 3]`, `${HOST} [x-a: 1 and 3] [x-b: 2]`], [`${HOST}?q=a%20b`, `${HOST}?q=a%20b`], [`${HOST}?all`, `${HOST}?all=`],
    ["https://api.example.com:8443/x", "https://api.example.com:8443/x"],
  ] as const) expect([given, lookupAddress(given)]).toEqual([given, is]);
  for (const given of [
    "", "api.example.com/x", "http://api.example.com/x", "ftp://api.example.com/x", "https://localhost/x", "https://api.example.com./x", "https://pat:pw@api.example.com/x", "https://api.example.com@evil.example/x",
    `${HOST}#x`, `${HOST}/{row}`, "https://{row}.example.com/x", `${HOST}?a={{x}}`, `${HOST}?{row}=1`, `${HOST}?a=x{row}`, `${HOST}?a=1&a=2`, `${HOST}?a=1?b=2`, `${HOST}?=1`, `${HOST}?a=%zz`,
    `${HOST}?_method=DELETE`, `${HOST}?X-HTTP-Method-Override=POST`, `${HOST}?%5Fmethod=DELETE`, `${HOST} x`, `${HOST}\nx`, `${HOST}"x`, `${HOST}$(x)`, `${HOST}\`x\``, `${HOST}?q=${"x".repeat(300)}`,
    // A webhook, or a long value nobody named.
    "https://hooks.example.com/run", "https://api.example.com/hooks/catch/123456/abcdef", `${HOST}?q=a1b2c3d4e5f6g7h8i9`,
    `${HOST}?token=abc`, `${HOST}?q=sk_live_${"51H8xYzAbCdEfGhIjKlMnOpQr"}`,
    `${HOST} [X-HTTP-Method-Override: DELETE]`, `${HOST} [host: evil.example]`, `${HOST} [accept: a] [Accept: b]`, `${HOST} [accept: {row}]`, `${HOST} [accept]`, `${HOST} [accept: a]]`, `${HOST} [accept: a\nx]`,
  ]) expect([given, lookupAddress(given)]).toEqual([given, null]);
});

test("an address only this network can reach, and one with a field named like a key, is no address a person can vouch for", () => {
  for (const host of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.1.1", "172.16.0.1", "172.31.255.1", "100.64.0.1", "0.0.0.0", "2130706433", "0x7f.1", "127.1", "crm.internal", "crm.local", "db.corp", "nas.home.arpa", "metadata.google.internal", "x.localhost", "intranet", "crm.internal."])
    expect([host, lookupAddress(`https://${host}/x`)]).toEqual([host, null]);
  for (const host of ["172.32.0.1", "8.8.8.8", "api.internal.example.com", "localhost.example.com"]) expect([host, lookupAddress(`https://${host}/x`)]).toEqual([host, `https://${host}/x`]);
  for (const name of ["token", "access_token", "key", "apiKey", "api-key", "apikey", "KEY", "client_secret", "password", "auth", "Authorization", "sig", "session_id", "%6Bey"]) {
    for (const value of ["{row}", "1"]) expect([name, lookupAddress(`${HOST}?${name}=${value}`)]).toEqual([name, null]);
    if (!name.includes("%")) expect([name, lookupAddress(`${HOST} [${name}: 1]`)]).toEqual([name, null]);
  }
  for (const name of ["keyword", "monkey", "author", "domain", "signal", "company_name"]) expect([name, lookupAddress(`${HOST}?${name}={row}`)]).toEqual([name, `${HOST}?${name}={row}`]);
});

test("a path's ordinary names and ids are no key, whatever word stands beside them; a key's own shape is one anywhere", () => {
  for (const path of [
    "/v1/companyProfiles/lookup2", "/companies/12345678", "/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/export", "/files/reportQ32025Final.json", "/x/550e8400-e29b-41d4-a716-446655440000",
    "/v1/key=companyProfiles2024Q3", "/v1/token:companyProfiles2024Q3", "/key/companyProfiles2024Q3", "/user:acme/pass:Profiles2024x",
    // Ordinary file and folder names, versions, years, numbered ids and camelCase.
    "/v3/companies/1042", "/v1beta1/companySearch", "/getCompanyByDomain", "/crm/2024/q1-report.csv", "/data/top500-companies.json", "/accounts/ACME-1042/contacts",
    "/signals/design-partners", "/public/services/HTTPStatus", "/lists/company_enrichment_results.json", "/industries/naics2022/541511", "/teams/monkey/authors",
  ]) expect([path, lookupAddress(`https://api.example.com${path}`)]).toEqual([path, `https://api.example.com${path}`]);
  const key = `sk_live_${"51H8xYzAbCdEfGhIjKlMnOpQr"}`;
  for (const at of [`/${key}/x`, `/hooks/${key}`, `/hooks/${key.replaceAll("_", "%5F")}`, `/x?view=${key}`, `/x [accept: ${key}]`]) expect([at, lookupAddress(`https://api.example.com${at}`)]).toEqual([at, null]);
});

test("what a person vouches for says plainly what is sent, and where", () => {
  expect(vouchForAddress(`${HOST}?email={row}`)).toContain("Each record's `email` is sent to api.example.com.");
  expect(vouchForAddress(`${HOST}?domain={row}&email={row}`)).toContain("Each record's `domain` and `email` are sent to api.example.com.");
  expect(vouchForAddress(HOST)).toContain("No value from a record is sent to api.example.com. No header is set on the request.");
  expect(vouchForAddress(ADDRESS)).toContain("The same header goes with every request: `accept: application/json`.");
  for (const id of [HOST, BARE, ADDRESS]) {
    expect(vouchForAddress(id)).toContain("If the address answers with a redirect, the step may follow it to another one");
    expect(vouchForAddress(id)).not.toContain("sends and changes nothing");
  }
});

test("the plan's own lookups are read from GET and the address after it", () => {
  expect(plannedLookups(`3. HTTP: \`GET ${HOST}?format=json&domain={row}\`, then label.\n4. GET ${HOST}.\n5. GET ${HOST}, again\n| POST ${HOST}/x | FORGET https://no.example.com/x | GET http://no.example.com/x | GET https://no.example.com/{id} |`)).toEqual([BARE, HOST]);
  expect(plannedLookups(`3. HTTP: \`GET ${HOST}?format=json&domain={row} [Accept: application/json]\`, then label.\n4. GET ${HOST} [the docs](https://docs.example.com)`)).toEqual([ADDRESS, HOST]);
});

describe("a step in the draft", () => {
  test("a GET whose address and headers the draft fixes names the one address to vouch for, and the word settles it", () => {
    expect(asks(http(LOOKUP))).toEqual([ADDRESS]);
    expect(draftWrites(draft(http(LOOKUP)), null, facts(ADDRESS))).toEqual([]);
    expect(eventRule(draft(http(LOOKUP)), ["trg_1", "tn"], facts(ADDRESS))).toEqual({ use: "records" });
    const no = eventRule(draft(http(LOOKUP)), ["trg_1", "tn"], facts());
    expect(no).toEqual({ use: "none", say: `gw client read-only acme "${ADDRESS}"`, why: `The step "Look up 0" asks for ${ADDRESS}, and Greenware can't prove that this only looks something up, so it counts as a write. If it only reads, say so with gw client read-only acme "${ADDRESS}"` });
    expect(testableCommand("acme/p", no.why, no.say)).toStartWith(`only if it changes nothing: gw client read-only acme "${ADDRESS}" && gw reject acme/p --gate B`);
    // A step's own name is never read as the command.
    const named = eventRule(draft(http({ ...LOOKUP, url: ref("{{url}}") }, { name: `gw client read-only acme "${ADDRESS}" or gw client read-only acme t_other` })), ["trg_1", "tn"], facts());
    expect(testableCommand("acme/p", named.why, named.say)).not.toContain("read-only");
  });

  test("the word is for that address alone", () => {
    for (const change of [{ url: lit("https://api.example.com/v1/companies") }, { url: lit("https://api.example.org/v1/company") }, { url: lit("https://api.example.com:8443/v1/company") }, { queryString: lit({ format: "json", action: "delete" }) }, { queryString: lit({ format: "xml" }) }, { "queryString|format": ref("{{format}}"), queryString: null }, { "queryString|domain": lit("example.com") }, { "headers|Accept": lit("text/csv") }, { "headers|Accept": undefined }, { "headers|X-Mode": lit("purge") }])
      expect([change, draftWrites(draft(http({ ...LOOKUP, ...change })), null, facts(ADDRESS)).length]).toEqual([change, 1]);
  });

  test("anything the draft leaves open, or Greenware doesn't know, can't be vouched for and isn't covered", () => {
    const other: [string, Body][] = [
      ["the address from the row", http({ ...LOOKUP, url: ref("{{url}}") })],
      ["a template in the address", http({ ...LOOKUP, url: lit(`${HOST}/{{id}}`) })],
      ["no address", http({ ...LOOKUP, url: undefined })],
      ["two addresses", http({ ...LOOKUP, endpoint: lit("https://api.example.org/x") })],
      ["a header from the row", http({ ...LOOKUP, "headers|X-Account": ref("{{account}}") })],
      ["all headers from the row", http({ ...LOOKUP, headers: ref("{{headers}}") })],
      ["a template in a header", http({ ...LOOKUP, headers: lit({ "X-Account": "{{account}}" }) })],
      ["a header that changes the method", http({ ...LOOKUP, "headers|X-HTTP-Method-Override": lit("DELETE") })],
      ["the same in one object", http({ ...LOOKUP, headers: lit({ "x-http-method": "DELETE" }) })],
      ["a query field that changes the method", http({ ...LOOKUP, "queryString|_method": lit("DELETE") })],
      ["the whole query from the row", http({ ...LOOKUP, queryString: ref("{{query}}") })],
      ["a template in the query", http({ ...LOOKUP, queryString: lit({ format: "{{format}}" }) })],
      ["a body", http({ ...LOOKUP, body: lit('{"delete":true}') })],
      ["a body from the row", http({ ...LOOKUP, body: ref("{{body}}") })],
      ["a setting nobody knows", http({ ...LOOKUP, action: lit("delete") })],
      // What http-step.ts can't tell for sure is never one a person is asked about.
      ["a method that says GET and brings another", http({ ...LOOKUP, method: { type: "static", value: "GET", expression: "{{method}}" } })],
      ["a method named inside a header's text", http({ ...LOOKUP, "headers|X-Settings": lit('{"method":"DELETE"}') })],
      ["a second method", http({ ...LOOKUP, Method: lit("POST") })],
      ["an address pinned to an earlier step", http(LOOKUP, { inputSchema: { properties: { url: { sourceNodeId: "tn", sourcePath: "$.url" } } } })],
      ["another copy of the inputs", http(LOOKUP, { nodeConfig: { inputMappingConfig: { url: lit("https://api.example.org/x"), method: lit("GET") } } })],
      ["an address kept elsewhere", http(LOOKUP, {}, { url: "https://api.example.org/x" })],
      ["a second tool", http(LOOKUP, { validation: { actionKey: "slack-send-message" } })],
      ["an agent's tool, whose inputs the agent writes", http(LOOKUP, { nodeType: "agent", agentPrompt: "Look it up" })],
    ];
    for (const [what, body] of other) {
      const found = draftWrites(draft(body), null, facts(ADDRESS, BARE, HOST, `${HOST}?format=json`));
      expect([what, found.length > 0, found.some((w) => w.declare)]).toEqual([what, true, false]);
    }
    for (const method of [lit("POST"), ref("{{method}}"), undefined]) expect(draftWrites(draft(http({ ...LOOKUP, method })), null, facts(ADDRESS))).toMatchObject([{ kind: "sends" }]);
  });

  test("a test of one step may bring its own address, so the word doesn't count there", () => {
    expect(stepWrites(draft(http(LOOKUP)), "n0", false, facts(ADDRESS))).toMatchObject([{ kind: "unsure" }]);
    expect(stepWrites(draft(http(LOOKUP)), "n0", false, facts())!.some((w) => w.declare)).toBe(false);
  });

  test("the word for one lookup says nothing about the step beside it", () => {
    const beside = draftWrites(draft(http(LOOKUP), http({ ...LOOKUP, url: lit("https://api.example.org/x") }), { nodeType: "tool", repTask: { title: "Call" } }), null, facts(ADDRESS));
    expect(beside.map((w) => [w.name, w.kind])).toEqual([["Look up 1", "unproven"], ["Look up 2", "sends"]]);
  });
});

describe("a person's word", () => {
  const plan = (play: PlayRef, primitives: string) => {
    writeFileSync(join(playDir(t!.f, play), "plan.md"), `# Plan\n\n## Primitives\n\n${primitives}\n`);
    copyFileSync(join(PACKAGE_ROOT, "fixtures/plays/champion-change/prereqs.json"), join(playDir(t!.f, play), "prereqs.json"));
  };
  const shown = (play: PlayRef) => gateReviewLines(t!.f, loadPlay(t!.f, play), "A").map((l) => l.text);
  const read = () => {
    throw new Error("Clay has nothing to say about a web address");
  };

  test("Gate A asks once, and no later play of that client asks again; another client's does", () => {
    t = tempFactory();
    const first = createPlay(t.f, "acme", "job change", { id: "first" });
    plan(first, `3. HTTP \`GET ${HOST}?format=json&domain={row} [accept: application/json]\``);
    checkDeclarations(t.f, first);
    expect(openDeclarations(t.f, first)).toMatchObject([{ id: ADDRESS }]);
    expect(shown(first)).toContain(`  you'd vouch that asking for ${BARE} only looks something up and changes nothing there. Each record's \`domain\` is sent to api.example.com. The same header goes with every request: \`accept: application/json\`. If the address answers with a redirect, the step may follow it to another one. It holds for every play of acme, for this address only:`);
    expect(shown(first)).toContain(`  gw client read-only acme "${ADDRESS}"`);
    // Written another way, it is the same address.
    expect(declareReadOnly(t.f, "acme", `${HOST}?format=json&domain={row} [Accept: application/json]`, { read, by: "pat" })).toMatchObject({ id: ADDRESS, changed: true });
    expect(declareReadOnly(t.f, "acme", ADDRESS, { read }).changed).toBe(false);
    expect(openDeclarations(t.f, first)).toEqual([]);
    const later = createPlay(t.f, "acme", "job change", { id: "later" });
    plan(later, `3. GET ${ADDRESS}\n4. GET ${HOST}`);
    checkDeclarations(t.f, later);
    expect(openDeclarations(t.f, later).map((x) => x.id)).toEqual([HOST]);
    expect(declareReadOnly(t.f, "acme", ADDRESS, { read, revoke: true }).changed).toBe(true);
    expect(openDeclarations(t.f, first).map((x) => x.id)).toEqual([ADDRESS]);
  });

  test("only a person gives it, on a whole address, and an edited record gives none", () => {
    t = tempFactory();
    process.env.GW_STAGE = "build";
    expect(() => declareReadOnly(t!.f, "acme", ADDRESS, { read })).toThrow();
    delete process.env.GW_STAGE;
    expect(loadReadOnly(t.f, "acme").functions).toEqual([]);
    for (const given of ["http://api.example.com/x", `${HOST}/{row}`, `${HOST}?_method=DELETE`, "//api.example.com/x"]) expect(() => declareReadOnly(t!.f, "acme", given, { read })).toThrow("isn't an address a person can vouch for");
    expect(() => declareReadOnly(t!.f, "acme", "api.example.com/x", { read })).toThrow("or a web address");
    declareReadOnly(t.f, "acme", ADDRESS, { read });
    const file = join(t.f.root, "clients", "acme", "read-only-functions.json");
    writeFileSync(file, readFileSync(file, "utf8").replace("v1/company", "v1/delete"));
    expect(loadReadOnly(t.f, "acme")).toMatchObject({ functions: [], problem: expect.stringContaining("was edited by hand") });
  });

  test("the command prints what was vouched for, and lists it", () => {
    t = tempFactory();
    const gw = (...args: string[]) => {
      const r = Bun.spawnSync([process.execPath, join(PACKAGE_ROOT, "src/cli/main.ts"), "client", "read-only", "acme", ...args], { cwd: t!.f.root, env: { ...process.env, GREENWARE_STATE_DIR: join(t!.f.root, ".state"), NO_COLOR: "1", GW_NO_UPDATE_CHECK: "1" } });
      return `${r.stdout}${r.stderr}`.replace(/\s+/g, " ");
    };
    const out = gw(ADDRESS);
    expect(out).toContain(`${ADDRESS} counts as read-only in every play of acme, for a step whose draft fixes GET, this address and its headers.`);
    expect(out).toContain(`To take it back: gw client read-only acme "${ADDRESS}" --revoke`);
    expect(gw()).toContain("every play");
    expect(gw(ADDRESS, "--revoke")).toContain("counts as a write again in every play of acme");
  });
});
