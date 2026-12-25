import { expect, test } from "bun:test";
import { draftWrites, leavesClay } from "../src/core/draft-reach.ts";
import { addressOf, httpCall } from "../src/core/http-step.ts";
import { liveSteps, ungatedWrites } from "../src/core/made-guard.ts";

/** An HTTP step can be a lookup or a webhook (ORCHID-752): every place that holds a method counts, and a person sees the call without its secrets. */
const lit = (value: unknown) => ({ type: "static", value });
const GET = { method: lit("GET"), url: lit("https://api.example.com/v1/companies") };
const http = (inputs: object = GET, step: object = {}, tool: object = {}) => ({ id: "h", name: "Look up", nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "http-api-v2", inputMappingConfig: inputs, ...tool }], incomingEdges: [{ sourceNodeId: "tn" }], ...step });
const draft = (node: object) => ({ summary: { workflowId: "wf_1", triggers: [{ id: "trg_1", nodeId: "tn", triggerType: "manual" }], edges: [] }, nodes: [node] });
const facts = { switches: [], readOnly: [], client: "acme", play: "p", read: () => undefined };
const reads = (node: object) => httpCall(node, "http-api-v2").reads;

test("a step reads only when every place that holds its method fixes GET", () => {
  expect(reads(http())).toBe(true);
  expect(reads(http({ ...GET, method: lit("head") }))).toBe(true);
  const post = lit("POST");
  const elsewhere: [string, object][] = [
    ["the tool's inputs", http({ ...GET, method: post })],
    ["the tool entry", http(GET, {}, { method: "POST" })],
    ["the step", http(GET, { method: "POST" })],
    ["the step's inputs", http(GET, { inputMappingConfig: { method: post } })],
    ["nodeConfig", http(GET, { nodeConfig: { method: "DELETE" } })],
    ["deep in nodeConfig", http(GET, { nodeConfig: { request: { httpMethod: post } } })],
    ["a pinned input", http(GET, { inputSchema: { properties: { method: { type: "string", sourceNodeId: "tn", sourcePath: "$.method" } } } })],
    ["an input's default", http(GET, { inputSchema: { properties: { method: { type: "string", default: "PUT" } } } })],
    ["a value from the row", http({ ...GET, method: { type: "reference", expression: "{{method}}" } })],
    ["nowhere", http({ url: GET.url })],
  ];
  for (const [where, node] of elsewhere) {
    expect([where, reads(node)]).toEqual([where, false]);
    // Known to send, so Build has to put it behind the live-run gate.
    expect([where, draftWrites(draft(node), null, facts).map((w) => w.kind)]).toEqual([where, ["sends"]]);
    expect(ungatedWrites(draft(node), facts, false)).toEqual([expect.stringContaining('The draft\'s step "Look up" can send to a web address (')]);
  }
  // A description of the input changes nothing.
  expect(reads(http(GET, { inputSchema: { properties: { method: { type: "string", description: "POST or GET" } } } }))).toBe(true);
});

test("a header or a parameter that turns GET into another method counts as one", () => {
  const over = [
    { headers: lit({ "X-HTTP-Method-Override": "DELETE" }) }, { headers: lit([{ name: "x-method-override", value: "PUT" }]) }, { headers: { type: "static", value: '{"X-HTTP-Method":"POST"}' } }, { "headers|X-HTTP-Method-Override": lit("POST") },
    { url: lit("https://api.example.com/v1/companies?_method=delete") }, { queryParams: lit({ _method: "PATCH" }) },
  ];
  for (const more of over) {
    expect([more, reads(http({ ...GET, ...more }))]).toEqual([more, false]);
    expect(draftWrites(draft(http({ ...GET, ...more })), null, facts)).toEqual([expect.objectContaining({ kind: "sends", why: expect.stringContaining("a header or a parameter can turn its method into another") })]);
  }
  expect(reads(http({ ...GET, headers: lit({ Accept: "application/json", "X-Payment-Method": "card" }) }))).toBe(true);
});

test("Gate B shows the method and the address of each call, so a webhook doesn't look like a lookup", () => {
  const why = (node: object) => liveSteps(draft(node), facts, [])!.map((x) => [x.why, x.writes ?? false]);
  expect(why(http())).toEqual([["calls a web address (GET https://api.example.com/v1/companies), and Greenware can't prove that it only reads", false]]);
  // GET all the same: a webhook a GET sets off isn't Build's error, and the address says what it is.
  expect(why(http({ method: lit("GET"), url: lit("https://hooks.zapier.com/hooks/catch/123456/abcdef/?x=1") }))[0]![0]).toContain("(GET https://hooks.zapier.com/…)");
  expect(why(http({ method: lit("POST"), url: lit("https://hooks.slack.com/services/T0/B0/xyz") }))).toEqual([["can send to a web address (POST https://hooks.slack.com/…): its method isn't fixed at GET everywhere the step holds one", true]]);
  // Two calls in one step are both shown, the one that sends first.
  const two = http();
  two.tools.push({ ...two.tools[0]!, actionKey: "http-api-jwt", inputMappingConfig: { method: lit("POST"), url: lit("https://crm.example.com/tasks") } });
  const [both] = why(two);
  expect(both![0]).toMatch(/^can send to a web address \(POST https:\/\/crm\.example\.com\/tasks\).*, and calls a web address \(GET https:\/\/api\.example\.com\/v1\/companies\)/);
  expect(draftWrites(draft(two), null, facts).every(leavesClay)).toBe(true);
});

test("an address never shows what could be a secret", () => {
  const cases: [unknown, string | null][] = [
    ["https://user:pa55@api.example.com/v1/list", "https://api.example.com/v1/list"],
    ["https://api.example.com/list?api_key=abc123", "https://api.example.com/list?…"],
    ["https://api.example.com/sk_live_4242424242/list", "https://api.example.com/…/list"],
    ["https://api.example.com/v2/token-abc/list", "https://api.example.com/v2/…/list"],
    ["https://example.com/webhook/a/b/c", "https://example.com/webhook/…"],
    ["https://a1b2c3d4e5f6a7.m.pipedream.net/", "https://….m.pipedream.net"],
    ["https://{{host}}/x", "an address set while it runs"],
    ["https://api.example.com/{{domain}}", "https://api.example.com/…"],
    [{ type: "reference", expression: "{{url}}" }, "an address set while it runs"],
    ["", null],
  ];
  for (const [url, shown] of cases) expect([url, addressOf(url)]).toEqual([url, shown]);
});
