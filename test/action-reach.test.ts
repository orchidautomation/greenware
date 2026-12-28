import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import catalog from "../src/clay/action-catalog.json" with { type: "json" };
import { actionReach, REVIEWED_INSIDE, REVIEWED_OUTSIDE, WRITE_WORDS } from "../src/clay/action-reach.ts";
import { sha256 } from "../src/core/fsutil.ts";
import { draftWrites, stepWrites, type WriteStep, leavesClay } from "../src/core/draft-reach.ts";
import { type DoorSwitch, nodeFacts, nodeReach } from "../src/core/golive.ts";
import { catalogChanges, catalogText, recordActions, type RecordedAction } from "../scripts/record-clay-actions.ts";

/** What a test run can reach outside Clay (ORCHID-752): a step runs for real, so only a proven read is "inside". */

const ACTIONS: RecordedAction[] = catalog.actions;
const packageOf = (key: string) => ACTIONS.find((a) => a.key === key)!.package;
const reachOf = (key: string) => actionReach(packageOf(key), key).reach;

describe("every action in Clay's catalog", () => {
  test("has a class and a reason", () => {
    const classes = ACTIONS.map((a) => actionReach(a.package, a.key));
    expect(classes.every((c) => (c.reach === "inside" || c.reach === "outside") && c.why.length > 10)).toBe(true);
    expect({ inside: classes.filter((c) => c.reach === "inside").length, outside: classes.filter((c) => c.reach === "outside").length }).toEqual({ inside: 607, outside: 157 });
  });

  test.each([
    "lead-reply-from-master-inbox-v2", "lead-forward-from-master-inbox", "notion-append-content-to-page", "google-docs-append-text-to-document-v2",
    "activecampaign-create-object", "lead-add-to-global-block-list", "http-api-v2", "http-api-jwt", "send-message-to-channel-botname", "apify-run-actor", "ads-smart-match",
  ])("%s is outside", (key) => {
    expect(reachOf(key)).toBe("outside");
  });

  test.each([
    "find-email-v2", "findymail-find-work-email", "enrich-person-v2", "cpj-enrich-company-v2", "hubspot-lookup-object", "salesforce-lookup-via-soql", "slack-lookup-user-by-email",
    "lookup-in-audiences", "upsert-audiences-record", "generate-email-permutations", "remove-whitespace-from-text", "normalize-company-name", "scrape-website", "mistral",
  ])("%s stays inside, so a plain enrichment workflow isn't stopped", (key) => {
    expect(reachOf(key)).toBe("inside");
  });

  test("an action Greenware hasn't recorded is outside: a made-up key, a known key under another package, no package, no label", () => {
    expect(actionReach("67ba01e9-1898-4e7d-afe7-7ebe24819a57", "enrich-everything").reach).toBe("outside");
    expect(actionReach("00000000-0000-4000-8000-000000000000", "find-email-v2").reach).toBe("outside");
    expect(actionReach("", "find-email-v2").reach).toBe("outside");
    expect(actionReach("", "").reach).toBe("outside");
    expect(ACTIONS.find((a) => a.key === "get-repo-summary")!.labels).toEqual([]);
    expect(reachOf("get-repo-summary")).toBe("outside");
    // The twin's package holds only its own reads and Audiences writes.
    expect(actionReach("pkg_clay", "find-people").reach).toBe("inside");
    expect(actionReach("pkg_clay", "send-message").reach).toBe("outside");
    expect(actionReach("pkg_salesforce", "create-object").reach).toBe("outside");
  });

  test("the recorded handoff actions, one by one: a write is outside and a lookup inside, each for the reason given", () => {
    // Read against each action's own definition, not only its label (fixtures/twin/recorded-handoff-actions.json).
    const SENDS = 'Clay labels it "Send Data"';
    const READS = 'Clay labels it "Enrich Data" and its name says no write';
    const recorded = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/twin/recorded-handoff-actions.json"), "utf8")).actions as { packageId: string; actionKey: string }[];
    expect(Object.fromEntries(recorded.map((a) => { const r = actionReach(a.packageId, a.actionKey); return [a.actionKey, [r.reach, r.why]]; }))).toEqual({
      ...Object.fromEntries(["add-lead-to-campaign", "create-object", "google-sheets-add-row-v2", "hubspot-create-association", "hubspot-create-object", "outreach-create-task", "send-message-to-channel-botname", "slack-send-message-to-dm", "update-object", "upsert-object"].map((k) => [k, ["outside", SENDS]])),
      ...Object.fromEntries(["cpj-enrich-company-v2", "cpj-find-lists-of-people-v2", "find-company-lookalikes-v2", "hubspot-find-owner", "hubspot-lookup-object", "lookup-in-audiences", "salesforce-lookup-by-id", "salesforce-lookup-record-v2", "salesforce-lookup-via-soql", "slack-lookup-user-by-email", "smartlead-lookup-lead-status"].map((k) => [k, ["inside", READS]])),
    });
  });
});

/**
 * Actions whose name and label disagree, each read by a person: "Enrich Data" that names a write, or another label on
 * a name that reads like a lookup. A new recording that adds one fails here until it is read and listed.
 */
const READ_WORDS = /(?:^|-)(?:find|get|lookup|search|enrich|list|check|verify|validate|retrieve|pull)(?:-|$)/;
const disagrees = (a: RecordedAction) => (a.labels.join() === "Enrich Data" ? WRITE_WORDS.test(a.key) : READ_WORDS.test(a.key));
const REVIEWED: Record<"inside" | "outside", string[]> = {
  inside: [
    "autobound-generate-content", "emailbison-find-lead", "generate-email-permutations", "gong-get-call-details", "gong-get-call-transcript", "google-docs-find-document-v2",
    "instantly-v2-find-leads", "leadiq-generate-value-proposition", "reddit-get-link-comments", "remove-whitespace-from-text", "sendoso-get-recommendations",
    "versium-online-audience-append-v2", "zenrows-run-scrape",
  ],
  outside: [
    "activecampaign-add-to-automation", "activecampaign-create-association", "activecampaign-create-object", "activecampaign-update-object", "add-person-to-flow",
    "apollo-oauth-add-contact-to-sequence-v2", "apollo-oauth-create-contact", "apollo-oauth-update-contact", "apollo-oauth-update-status-in-sequence", "assign-user-action",
    "attio-create-list-entry", "attio-create-record", "attio-update-list-entry", "attio-update-record", "attio-upsert-list-entry", "attio-upsert-record", "bitly-customize-link",
    "canva-export-design", "canva-upload-asset-from-url", "databricks-insert-row", "databricks-update-row", "databricks-upsert-row", "dynamics-365-create-object",
    "dynamics-365-update-object", "get-repo-summary", "heygen-generate-template-video", "heygen-generate-video", "hubspot-add-to-list", "lead-add-to-global-block-list",
    "marketo-create-object", "marketo-update-object", "octave-create-call-prep-notes", "octave-create-personalized-content", "octave-create-personalized-email-sequence",
    "octave-run-sequence-runner", "octave-use-custom-runner", "pardot-create-list", "pardot-create-list-membership", "pardot-delete-list-membership", "pardot-update-list",
    "push-data", "rox-update-contact", "salesforce-convert-lead", "salesforge-add-lead-to-existing-sequence", "salesforge-upsert-contact-into-workspace",
    "sendspark-add-prospect-to-video-campaign-v2", "tavus-generate-video-v2", "twain-v2-generate-sequence-v2", "woodpecker-add-prospect-to-campaign",
    "woodpecker-add-prospect-to-database", "woodpecker-update-prospect-in-campaign", "woodpecker-update-prospect-in-database",
  ],
};
const unreviewed = (actions: RecordedAction[]) => actions.filter(disagrees).map((a) => a.key).filter((k) => !REVIEWED.inside.includes(k) && !REVIEWED.outside.includes(k));

describe("a person has read what Clay's labels and names can't settle", () => {
  test("every action whose name and label disagree is in the reviewed table, with the class the code gives it", () => {
    expect(unreviewed(ACTIONS)).toEqual([]);
    const listed = (reach: "inside" | "outside") => ACTIONS.filter((a) => disagrees(a) && actionReach(a.package, a.key).reach === reach).map((a) => a.key);
    expect(listed("inside")).toEqual(REVIEWED.inside);
    expect(listed("outside")).toEqual(REVIEWED.outside);
  });

  test("a new recording that adds one is caught", () => {
    const added: RecordedAction[] = [
      { key: "acme-create-deal", package: "p", labels: ["Enrich Data"] }, { key: "acme-find-deal", package: "p", labels: ["Send Data"] },
      { key: "acme-get-deal", package: "p", labels: [] }, { key: "acme-enrich-deal", package: "p", labels: ["Enrich Data"] },
    ];
    expect(unreviewed([...ACTIONS, ...added])).toEqual(["acme-create-deal", "acme-find-deal", "acme-get-deal"]);
  });

  test("every \"Enrich Data\" action with no write word was read for a hidden write", () => {
    // A write no word names (a new vendor verb) would be called inside. When this fails, read each key the recorder
    // printed as added: put a hidden write in REVIEWED_OUTSIDE or its verb in WRITE_WORDS, then record the new hash.
    const read = ACTIONS.filter((a) => a.labels.join() === "Enrich Data" && !WRITE_WORDS.test(a.key)).map((a) => `${a.package}/${a.key}`).sort();
    expect({ count: read.length, hash: sha256(read) }).toEqual({ count: 593, hash: "0472fa03ea79d9d0ed1c6f18df0aa70dafc647ecf7848314297cb078ca8731c2" });
  });

  test("each reviewed entry is a real action, has a reason, and is one the rule alone would class the other way", () => {
    const ids = new Set(ACTIONS.map((a) => `${a.package}/${a.key}`));
    for (const [id, why] of [...Object.entries(REVIEWED_INSIDE), ...Object.entries(REVIEWED_OUTSIDE)]) {
      expect(ids.has(id)).toBe(true);
      expect(why.length).toBeGreaterThan(20);
    }
    const byRule = (id: string) => ACTIONS.find((a) => `${a.package}/${a.key}` === id)!.labels.join() === "Enrich Data" && !WRITE_WORDS.test(id.split("/")[1]!);
    expect(Object.keys(REVIEWED_INSIDE).filter(byRule)).toEqual([]);
    expect(Object.keys(REVIEWED_OUTSIDE).filter((id) => !byRule(id))).toEqual([]);
  });
});

const action = (key: string, inputMappingConfig: Record<string, unknown> = {}, pkg = packageOf(key)) => ({ toolType: "clay_action", actionPackageId: pkg, actionKey: key, inputMappingConfig });
const lit = (value: unknown) => ({ type: "static", value });
const USE_AI = "67ba01e9-1898-4e7d-afe7-7ebe24819a57";
const reach = (body: Record<string, unknown>) => {
  const { nodeType, tools } = nodeFacts(body);
  return nodeReach(nodeType!, tools);
};

describe("a step whose own contents decide", () => {
  test("Use AI is inside only as Classify, with no tool or MCP connection", () => {
    const ai = (config: Record<string, unknown>, pkg = USE_AI) => reach({ nodeType: "tool", tools: [action("use-ai", config, pkg)] }).inside;
    expect(ai({ useCase: lit("decision"), decisionConfig: lit("{}"), prompt: { type: "reference", expression: "{{x}}" } })).toBe(true);
    expect(ai({ useCase: lit("decision"), mcpSettings: lit(null) })).toBe(true);
    expect(ai({ useCase: lit("decision"), mcpSettings: lit("[{\"server\":\"crm\"}]") })).toBe(false);
    expect(ai({ useCase: lit("claygent") })).toBe(false);
    expect(ai({ useCase: { type: "reference", expression: "{{decision}}" } })).toBe(false);
    expect(ai({})).toBe(false);
    expect(ai({ useCase: lit("decision") }, "someone-elses-package")).toBe(false);
    // The proof is Greenware's reading of the settings; a key can't carry it.
    expect(reach({ nodeType: "tool", tools: [action("use-ai?useCase=decision", {}, USE_AI)] }).inside).toBe(false);
  });

  test("an agent is outside even when its step lists only reads: its tools are set on the Claygent", () => {
    expect(reach({ nodeType: "agent", tools: [] }).inside).toBe(false);
    expect(reach({ nodeType: "agent", tools: [action("find-email-v2")] }).inside).toBe(false);
  });

  test("a waterfall is what its providers and validation are", () => {
    const waterfall = (keys: string[], validation: string | null) => reach({
      nodeType: "waterfall",
      waterfallConfig: { providers: keys.map((k) => ({ id: k, actionPackageId: packageOf(k), actionKey: k })), validation: validation && { actionPackageId: packageOf(validation), actionKey: validation } },
    });
    expect(waterfall(["findymail-find-work-email", "prospeo-find-work-email-v2"], "debounce-verify-emails-v2").inside).toBe(true);
    expect(waterfall(["findymail-find-work-email", "attio-create-record"], null)).toEqual({ inside: false, why: "calls attio-create-record, which can reach outside Clay" });
    expect(reach({ nodeType: "waterfall" }).inside).toBe(false);
  });

  test("functions, workflow functions, messages, rep tasks and unknown tools are outside", () => {
    expect(reach({ nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "t_1" }] }).inside).toBe(false);
    expect(reach({ nodeType: "subworkflow_call", subworkflowId: "wf_1" }).inside).toBe(false);
    expect(reach({ nodeType: "tool", message: { body: "hi" } }).inside).toBe(false);
    expect(reach({ nodeType: "tool", repTask: {} }).inside).toBe(false);
    expect(reach({ nodeType: "tool", tools: [{ toolType: "mcp", actionPackageId: packageOf("find-email-v2"), actionKey: "find-email-v2" }] }).inside).toBe(false);
  });
});

describe("what a test run would reach outside Clay, for the guard", () => {
  /** Every step that may leave Clay: in a run of the whole graph, or in a test from `start` on. */
  const outsideSteps = (nodes: unknown, edges: unknown, switches: DoorSwitch[] = [], start?: string): WriteStep[] | null => {
    const graph = { nodes, summary: { edges } };
    const facts = { switches, readOnly: [], client: "acme", play: "p", read: () => undefined };
    return (start === undefined ? draftWrites(graph, null, facts) : stepWrites(graph, start, true, facts))?.filter(leavesClay) ?? null;
  };
  const node = (id: string, name: string, after: string[], extra: Record<string, unknown>) => ({ id, name, incomingEdges: after.map((sourceNode) => ({ sourceNode })), ...extra });
  const tool = (key: string) => ({ nodeType: "tool", tools: [action(key)] });
  // Listed out of order on purpose: start → find → (route → slack → crm, score)
  const nodes = [
    node("n_crm", "Update the deal", ["n_slack"], tool("hubspot-update-object")),
    node("n_slack", "Tell the AE", ["n_route"], tool("send-message-to-channel-botname")),
    node("n_score", "Score fit", ["n_find"], { nodeType: "code" }),
    node("n_find", "Find email", ["n_start"], tool("find-email-v2")),
    node("n_route", "Good fit?", ["n_find"], { nodeType: "conditional" }),
  ];
  const ids = (steps: WriteStep[] | null) => steps?.map((s) => s.id).sort();

  test("the whole graph: every step that can send or write, by the name a person gave it", () => {
    expect(outsideSteps(nodes, [])).toEqual([
      { id: "n_crm", name: "Update the deal", kind: "sends", what: '"hubspot-update-object"', why: "writes or sends outside Clay (hubspot-update-object)" },
      { id: "n_slack", name: "Tell the AE", kind: "sends", what: '"send-message-to-channel-botname"', why: "writes or sends outside Clay (send-message-to-channel-botname)" },
    ]);
  });

  test("from a start node: only it and what runs after it", () => {
    expect(ids(outsideSteps(nodes, [], [], "n_find"))).toEqual(["n_crm", "n_slack"]);
    expect(ids(outsideSteps(nodes, [], [], "n_crm"))).toEqual(["n_crm"]);
    expect(outsideSteps(nodes, [], [], "n_score")).toEqual([]);
    // Wiring is read from the summary edges and outgoingEdges too, in either spelling.
    const bare = nodes.map(({ incomingEdges: _, ...n }) => n);
    expect(ids(outsideSteps(bare, [{ sourceNodeId: "n_score", targetNodeId: "n_crm" }], [], "n_score"))).toEqual(["n_crm"]);
    expect(ids(outsideSteps([{ ...bare[2]!, outgoingEdges: [{ targetNode: "n_slack" }] }, bare[1]!], [], [], "n_score"))).toEqual(["n_slack"]);
  });

  test("a plain enrichment workflow is empty", () => {
    const plain = [node("a", "Find email", [], tool("find-email-v2")), node("b", "Check it", ["a"], tool("neverbounce-validate-email")), node("c", "Save", ["b"], tool("upsert-audiences-record")), node("d", "Trigger", [], { nodeType: "trigger" })];
    expect(outsideSteps(plain, [])).toEqual([]);
    expect(outsideSteps([], [])).toEqual([]);
  });

  test("what can't be read is never empty", () => {
    expect(outsideSteps(undefined, [])).toHaveLength(1);
    const [unread] = outsideSteps(nodes, undefined)!;
    expect(unread).toMatchObject({ kind: "unread" });
    expect(unread!.id).toBeUndefined();
    expect(outsideSteps([null], [])).toHaveLength(1);
    // From a step on, a graph that can't be read in full has no answer at all.
    expect(outsideSteps(nodes, [{ sourceNodeId: "n_score" }], [], "n_score")).toBeNull();
    expect(outsideSteps(nodes, [], [], "n_gone")).toBeNull();
    expect(outsideSteps(nodes, [{ sourceNodeId: "n_score", targetNodeId: "n_gone" }], [], "n_score")).toBeNull();
    expect(outsideSteps([{ id: "x" }], [])).toMatchObject([{ id: "x", name: "x", kind: "unsure", field: true, why: `is a step Greenware can't read, so it can't tell what it does: it has no "nodeType" (it has only "id")` }]);
  });

  test("a loop still lists each step once", () => {
    const loop = [node("a", "A", ["b"], tool("push-data")), node("b", "B", ["a"], tool("http-api-v2"))];
    expect(ids(outsideSteps(loop, [], [], "a"))).toEqual(["a", "b"]);
  });

  const switches: DoorSwitch[] = [
    { function: "t_crm", writesWhen: { Production: true, "Dry Run": false }, label: "standard" },
    { function: "wf_save", writesWhen: { "Dry Run": false }, label: "standard" },
  ];
  const crm = (inputMappingConfig: Record<string, unknown>) => [node("w", "Save to CRM", [], { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_crm", inputMappingConfig }] })];
  test.each([
    ["every switch input at its dry-run value", { production: lit(false), dry_run: lit(true) }, []],
    ["one input turned on", { production: lit(true), dry_run: lit(true) }, ["w"]],
    ["an input left out", { dry_run: lit(true) }, ["w"]],
    ["an input mapped from a record", { production: { type: "reference", expression: "{{live}}" }, dry_run: lit(true) }, ["w"]],
    ["text instead of a boolean", { production: lit("false"), dry_run: lit(true) }, ["w"]],
    ["the same input held twice, once on", { production: lit(false), Production: lit(true), dry_run: lit(true) }, ["w"]],
  ])("a declared write switch: %s", (_name, config, want) => {
    expect(ids(outsideSteps(crm(config), [], switches))).toEqual(want);
  });

  test("a switch covers only the function it names, on a table or a workflow function", () => {
    expect(ids(outsideSteps(crm({ production: lit(false), dry_run: lit(true) }), []))).toEqual(["w"]);
    const save = (id: string, extra = {}) => [node("s", "Save deal", [], { nodeType: "subworkflow_call", subworkflowId: id, inputMappingConfig: { dryRun: lit(true) }, ...extra })];
    expect(outsideSteps(save("wf_save"), [], switches)).toEqual([]);
    expect(ids(outsideSteps(save("wf_other"), [], switches))).toEqual(["s"]);
    expect(ids(outsideSteps(save("wf_save", { message: { body: "x" } }), [], switches))).toEqual(["s"]);
    expect(ids(outsideSteps(crm({}), [], [{ function: "t_crm", writesWhen: {}, label: "standard" }]))).toEqual(["w"]);
  });
});

describe("scripts/record-clay-actions.ts", () => {
  test("rebuilds the checked-in file from a saved list, keeping only key, package and label", () => {
    const text = readFileSync(join(import.meta.dir, "../src/clay/action-catalog.json"), "utf8");
    const data = [
      { type: "function", functionId: "t_private", name: "A workspace function", packageId: "x", actionKey: "private-function" },
      ...[...ACTIONS].reverse().map((a) => ({ type: "action", actionKey: a.key, packageId: a.package, actionLabels: [...a.labels].reverse(), name: "n", availableAppAccounts: [{ id: "aa_1", name: "Private account" }] })),
    ];
    expect(catalogText(recordActions({ data }), catalog.recordedAt)).toBe(text);
  });

  test("refuses a list it can't read, and says what changed", () => {
    expect(() => recordActions({ error: "x" })).toThrow(/expected the output/);
    expect(() => recordActions({ data: [{ actionKey: "a" }] })).toThrow(/without an actionKey and packageId/);
    expect(() => recordActions({ data: [{ actionKey: "a", packageId: "p", actionLabels: [{}] }] })).toThrow(/not a list of text labels/);
    const a = { key: "a", package: "p", labels: ["Enrich Data"] };
    expect(catalogChanges([a, { ...a, key: "gone" }], [{ ...a, labels: [] }, { ...a, key: "new" }])).toEqual([
      "relabelled  a [no label] p (was Enrich Data)", "added       new [Enrich Data] p", "removed     gone [Enrich Data] p",
    ]);
  });

  test("never runs clay or any other program", () => {
    expect(readFileSync(join(import.meta.dir, "../scripts/record-clay-actions.ts"), "utf8")).not.toMatch(/child_process|Bun\.(?:spawn|\$)|execFile|spawn/);
  });
});
