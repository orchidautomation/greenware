import { expect, test } from "bun:test";
import { draftWrites, leavesClay, snapshotGraph } from "../src/core/draft-reach.ts";
import { addressOf, httpCall, testBodyOf } from "../src/core/http-step.ts";
import { liveSteps, ungatedWrites } from "../src/core/made-guard.ts";

/** An HTTP step can be a lookup or a webhook (ORCHID-752): every place that holds a method counts, and a person sees the call without its secrets. */
const lit = (value: unknown) => ({ type: "static", value });
const GET = { method: lit("GET"), url: lit("https://api.example.com/v1/companies") };
const http = (inputs: object = GET, step: object = {}, tool: object = {}) => ({ id: "h", name: "Look up", nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "http-api-v2", inputMappingConfig: inputs, ...tool }], incomingEdges: [{ sourceNodeId: "tn" }], ...step });
const draft = (node: object) => ({ summary: { workflowId: "wf_1", triggers: [{ id: "trg_1", nodeId: "tn", triggerType: "manual" }], edges: [] }, nodes: [node] });
const facts = { switches: [], readOnly: [], client: "acme", play: "p", read: () => undefined };
const does = (node: object) => httpCall(node, "http-api-v2").does;
const reads = (node: object) => does(node) === "reads";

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
    { url: lit("https://api.example.com/v1/companies?_method=delete") }, { url: lit("https://api.example.com/v1/companies?%5Fmethod=delete") }, { queryParams: lit({ _method: "PATCH" }) },
  ];
  for (const more of over) {
    expect([more, reads(http({ ...GET, ...more }))]).toEqual([more, false]);
    expect(draftWrites(draft(http({ ...GET, ...more })), null, facts)).toEqual([expect.objectContaining({ kind: "sends", why: expect.stringContaining("a header or a parameter can turn its method into another") })]);
  }
  expect(reads(http({ ...GET, headers: lit({ Accept: "application/json", "X-Api-Version": "2" }) }))).toBe(true);
});

test("no method found is never a GET, and what the step holds under another action's name counts", () => {
  expect(httpCall({ nodeType: "tool" }, "http-api-v2")).toMatchObject({ does: "sends", shown: "no method given: an address the draft doesn't show" });
  // Refused before this list existed too: the entry sits inside something that names another action.
  const inside = { id: "h", nodeType: "tool", nodeConfig: { actionKey: "enrich-company", then: { actionKey: "http-api-v2", inputMappingConfig: { method: lit("POST"), url: GET.url } } } };
  expect([does(inside), does(http(GET, { nodeConfig: { actionKey: "enrich-company", method: "POST" } }))]).toEqual(["sends", "sends"]);
});

test("a method said in another shape is found, and a shape Greenware doesn't fully know is never shown as a plain GET", () => {
  const sends: object[] = [
    { ...GET, "request|method": lit("POST") }, { ...GET, "options.method": lit("DELETE") }, { ...GET, options: lit('{"method":"POST"}') }, { ...GET, request: lit([{ name: "method", value: "PUT" }]) },
  ];
  for (const inputs of sends) expect([inputs, does(http(inputs))]).toEqual([inputs, "sends"]);
  const unclear: object[] = [
    { ...GET, method: { ...lit("GET"), expression: "{{method}}" } }, { ...GET, headers: { type: "reference", expression: "{{headers}}" } }, { ...GET, headers: lit({ Authorization: "{{token}}" }) },
    { ...GET, url: { type: "reference", expression: "https://api.example.com/v1?{{query}}" } }, { ...GET, url: { type: "reference", expression: "{{url}}" } }, { ...GET, options: lit("{method: POST}") }, { ...GET, "headers|X-Payment-Method": lit("card") },
  ];
  for (const inputs of unclear) {
    expect([inputs, does(http(inputs))]).toEqual([inputs, "unclear"]);
    const [w, ...more] = draftWrites(draft(http(inputs)), null, facts);
    expect([w!.kind, w!.why.includes("(GET"), more]).toEqual(["unsure", false, []]);
    expect(w!.why).toContain("a method Greenware can't tell for sure:");
    // A lookup whose key comes from the row stays Build's to leave without a gate.
    expect(ungatedWrites(draft(http(inputs)), facts, false)).toEqual([]);
  }
  expect(reads(http({ ...GET, url: { type: "reference", expression: "https://api.example.com/v1/{{domain}}" } }))).toBe(true);
});

test("a published version's toolData is read as graph get's tool, so a fixed GET stays a read (GitHub #465)", () => {
  const answer = {
    id: "snap_1",
    workflow: { id: "wf_1" },
    edges: [],
    nodes: [{
      id: "nd_1", name: "Look up", nodeType: "tool",
      tools: [{
        toolType: "clay_action",
        toolData: { type: "clay_action", actionPackageId: "pkg_clay", actionKey: "http-api-v2", parameters: { method: { type: "select", displayName: "Method" }, url: { type: "text" }, headers: { type: "text" } } },
        inputMappingConfig: { method: lit("GET"), url: lit("https://dns.google/resolve/{{domain}}") },
      }],
    }],
  };
  const graph = snapshotGraph(answer, "wf_1", "snap_1")!;
  const node = graph.nodes[0]!;
  expect(httpCall(node, "http-api-v2").does).toBe("reads");
  expect(draftWrites(graph, null, facts).some((w) => w.kind === "sends")).toBe(false);
  // The same shape as graph get gives the same answer.
  const flat = { id: "nd_1", name: "Look up", nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "http-api-v2", inputMappingConfig: { method: lit("GET"), url: lit("https://dns.google/resolve/{{domain}}") } }] };
  expect(httpCall(flat, "http-api-v2")).toEqual(httpCall(node, "http-api-v2"));
  // A POST in the same shape still sends.
  const post = snapshotGraph({ ...answer, nodes: [{ ...answer.nodes[0]!, tools: [{ ...answer.nodes[0]!.tools[0]!, inputMappingConfig: { ...answer.nodes[0]!.tools[0]!.inputMappingConfig, method: lit("POST") } }] }] }, "wf_1", "snap_1")!;
  expect(draftWrites(post, null, facts).map((w) => w.kind)).toContain("sends");
});

test("Gate B shows the method and the address of each call, so a webhook doesn't look like a lookup", () => {
  const why = (node: object) => liveSteps(draft(node), facts, [])!.map((x) => [x.why, x.writes ?? false]);
  // A plain GET to a fixed address is one a person can vouch for, so the whole address is in the command.
  expect(why(http())).toEqual([[`asks for https://api.example.com/v1/companies, and Greenware can't prove that this only looks something up, so it counts as a write. If it only reads, say so with gw client read-only acme "https://api.example.com/v1/companies"`, false]]);
  expect(why(http({ method: lit("GET"), url: lit("https://api.example.com/v1/companies"), headers: { type: "reference", expression: "{{headers}}" } }))).toEqual([["calls a web address (a method Greenware can't tell for sure: https://api.example.com/v1/…), and Greenware can't tell what its settings make of the call", false]]);
  // GET all the same: a webhook a GET sets off isn't Build's error, and the address says what it is.
  expect(why(http({ method: lit("GET"), url: lit("https://hooks.zapier.com/hooks/catch/123456/abcdef/?x=1") }))[0]![0]).toContain("(GET https://hooks.zapier.com/…)");
  expect(why(http({ method: lit("POST"), url: lit("https://hooks.slack.com/services/T0/B0/xyz") }))).toEqual([["can send to a web address (POST https://hooks.slack.com/…): its method isn't fixed at GET everywhere the step holds one", true]]);
  // Two calls in one step are both shown, the one that sends first.
  const two = http();
  two.tools.push({ ...two.tools[0]!, actionKey: "http-api-jwt", inputMappingConfig: { method: lit("POST"), url: lit("https://crm.example.com/tasks") } });
  const [both] = why(two);
  expect(both![0]).toMatch(/^can send to a web address \(POST https:\/\/crm\.example\.com\/tasks\).*, and calls a web address \(GET https:\/\/api\.example\.com\/v1\/…\)/);
  expect(draftWrites(draft(two), null, facts).every(leavesClay)).toBe(true);
});

test("an address never shows what could be a secret", () => {
  const HIDDEN = "an address Greenware can't show safely";
  const cases: [unknown, string | null][] = [
    ["https://user:pa55@api.example.com/v1/list", "https://api.example.com/v1/…"],
    ["https://api.example.com/list?api_key=abc123", "https://api.example.com/list/…"],
    ["https://api.example.com/list", "https://api.example.com/list"],
    ["https://api.example.com/sk_live_4242424242/list", "https://api.example.com/…"],
    ["https://api.example.com/key/summer/list", "https://api.example.com/…"],
    ["https://api.example.com/v1/token/summer", "https://api.example.com/v1/…"],
    ["https://example.com/webhook/a/b/c", "https://example.com/…"],
    ["https://hooks.example.com/a", "https://hooks.example.com/…"],
    ["https://a1b2c3d4e5f6a7.m.pipedream.net/", "https://….m.pipedream.net"],
    // Where the login ends is a guess.
    ["https://user:p/ss@host", HIDDEN], ["https://user:p?ss@host/x", HIDDEN], ["https://user:p#ss@host", HIDDEN], ["https://user%40host/x", HIDDEN], ["https://us er:pw@host/x", HIDDEN], ["api.example.com/v1", HIDDEN],
    ["https://{{host}}/x", "an address set while it runs"],
    ["https://api.example.com/{{domain}}", "https://api.example.com/…"],
    [{ type: "reference", expression: "{{url}}" }, "an address set while it runs"],
    ["", null],
  ];
  for (const [url, shown] of cases) expect([url, addressOf(url)]).toEqual([url, shown]);
});

test("an HTTP call inside another action's entry is listed, with its own method and address", () => {
  const nested = (method: string) => ({ id: "h", name: "Look up", nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "enrich-company", inputMappingConfig: {}, onEmpty: { actionPackageId: "pkg_clay", actionKey: "http-api-v2", inputMappingConfig: { ...GET, method: lit(method) } } }], incomingEdges: [{ sourceNodeId: "tn" }] });
  expect(draftWrites(draft(nested("POST")), null, facts)).toEqual([expect.objectContaining({ kind: "sends", why: expect.stringContaining("(POST https://api.example.com/v1/…") })]);
  expect(draftWrites(draft(nested("GET")), null, facts)).toEqual([expect.objectContaining({ kind: "unsure", why: expect.stringContaining("(GET https://api.example.com/v1/…") })]);
});

test("a call written as a command, or a method in an input's value, choices or expression, is one Greenware can't judge", () => {
  const input = (more: object) => http(GET, { inputSchema: { properties: { method: { type: "string", ...more } } } });
  const unclear = [
    http({ ...GET, note: lit("curl -X POST https://api.example.com/v1/tasks") }), http({ ...GET, options: lit("--request DELETE") }),
    input({ value: "POST" }), input({ enum: ["GET", "POST"] }), input({ expression: "{{verb}}" }),
  ];
  for (const node of unclear) {
    expect([node, does(node)]).toEqual([node, "unclear"]);
    expect(ungatedWrites(draft(node), facts, false)).toEqual([]);
  }
  for (const node of [input({ value: "GET" }), input({ enum: ["GET", "HEAD"] })]) expect([node, does(node)]).toEqual([node, "reads"]);
});

test("a step's flat inputs are read as JSON Schema's are", () => {
  const pinned = { type: "string", sourceNodeId: "tn", sourcePath: "$.x" };
  for (const fields of [{ method: { type: "string", description: "POST or GET" } }, { url: pinned }, { method: { type: "string", default: "PUT" } }, { method: pinned }, { properties: pinned }, { body: { type: "string", description: 'such as {"mode":"test"}' } }]) {
    const [full, flat] = [http(GET, { inputSchema: { type: "object", properties: fields } }), http(GET, { inputSchema: fields })];
    expect([fields, httpCall(flat, "http-api-v2"), testBodyOf(flat)]).toEqual([fields, httpCall(full, "http-api-v2"), testBodyOf(full)]);
  }
  expect(reads(http(GET, { inputSchema: { method: { type: "string", description: "POST or GET" }, url: pinned } }))).toBe(true);
});

test('a body that says "mode": "test" is told as it is written, and nothing else is', () => {
  const says = (more: object) => testBodyOf(http({ ...GET, ...more }));
  expect(says({ body: lit('{"mode":"test","email":"{{email}}","count":{{count}}}') })).toBe('"mode": "test"');
  expect(says({ body: lit({ options: { run_mode: "test" } }) })).toBe('"run_mode": "test"');
  expect(says({ requestBody: { type: "template", expression: '{ "Mode" : "TEST" }' } })).toBe('"Mode": "TEST"');
  for (const more of [{}, { body: lit('{"mode":"live"}') }, { body: lit('{"mode":"{{mode}}"}') }, { body: lit('{"plan":"test","note":"mode test"}') }, { headers: lit({ mode: "test" }) }]) expect([more, says(more)]).toEqual([more, undefined]);
  expect(testBodyOf(http(GET, { inputSchema: { properties: { body: { description: 'such as {"mode":"test"}' } } } }))).toBeUndefined();
});
