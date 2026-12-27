import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sha256 } from "../src/core/fsutil.ts";
import { canonical, signRecord } from "../src/core/integrity.ts";
import { contentChanges, edgeChanges, matchesFingerprint, nodeContent, nodeFingerprint, recordedFingerprint } from "../src/core/graph-diff.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
beforeAll(() => {
  t = tempFactory();
  signRecord(t.f.root, {}); // the first signature makes the factory's secret
});
afterAll(() => t.cleanup());

/**
 * The graph from GitHub #163, in the shape `workflows graph get --mode full` returns: edges carry `wfe_` ids on
 * both ends (`incomingEdges` on the target, `outgoingEdges` on the source), tool nodes list `recentOutputPaths`.
 * golive.md edits a constant on Delivery mode; Clay re-created the Signal → Delivery mode edge with a new id.
 */
type Body = Record<string, unknown>;
const graph = (edgeId: string, recent: string[]) => {
  const signal: Body = { id: "wfn_signal", name: "Signal", nodeType: "code", code: "return {signal: true}", incomingEdges: [{ id: "wfe_trg", sourceNode: "wfn_trigger" }], outgoingEdges: [{ id: edgeId, targetNode: "wfn_mode" }] };
  const mode: Body = { id: "wfn_mode", name: "Delivery mode", nodeType: "code", code: 'const MODE = "test";', incomingEdges: [{ id: edgeId, sourceNode: "wfn_signal" }], outgoingEdges: [{ id: "wfe_route", targetNode: "wfn_route" }] };
  const route: Body = {
    id: "wfn_route", name: "Route", nodeType: "conditional", conditionalMode: "rules",
    incomingEdges: [{ id: "wfe_route", sourceNode: "wfn_mode" }],
    outgoingEdges: [{ id: "wfe_owner", targetNode: "wfn_owner", transitionId: "tr_owned", transitionName: "Owned" }, { id: "wfe_merge", targetNode: "wfn_merge", transitionId: "tr_default", transitionName: "Default" }],
  };
  const owner: Body = { id: "wfn_owner", name: "Owner tag", nodeType: "tool", tools: [{ actionKey: "tag-owner" }], recentOutputPaths: recent, incomingEdges: [{ id: "wfe_owner", sourceNode: "wfn_route", transitionId: "tr_owned", transitionName: "Owned" }], outgoingEdges: [{ id: "wfe_out", targetNode: "wfn_merge" }] };
  const merge: Body = {
    id: "wfn_merge", name: "Outcome merge", nodeType: "merge", updatedAt: recent.length ? "2026-12-01T10:00:00Z" : "2026-11-30T09:00:00Z",
    incomingEdges: [{ id: "wfe_out", sourceNode: "wfn_owner" }, { id: "wfe_merge", sourceNode: "wfn_route", transitionId: "tr_default", transitionName: "Default" }],
    outgoingEdges: [],
  };
  return [signal, mode, route, owner, merge];
};
const nodes = (bodies: Body[]) => bodies.map((body) => ({ id: body.id as string, name: body.name as string, body }));

const tested = graph("wfe_01JTYW", []);
const live = graph("wfe_01UQBPJ", ["$.owner", "$.owner.email"]);

describe("a draft node is compared on content, not on how Clay returned it (GitHub #163)", () => {
  test("the reported pair: Owner tag and Outcome merge are unchanged, and the re-created edge is no change", () => {
    for (let i = 0; i < tested.length; i++) {
      expect(contentChanges(tested[i]!, live[i]!, () => false)).toEqual([]);
      expect(nodeFingerprint(live[i]!)).toBe(nodeFingerprint(tested[i]!));
      expect(matchesFingerprint(t.f.root, recordedFingerprint(t.f.root, tested[i]!), live[i]!)).toBe(true);
      // What an older gw recorded, a plain hash, matches too.
      expect(matchesFingerprint(t.f.root, nodeFingerprint(tested[i]!), live[i]!)).toBe(true);
    }
    expect(edgeChanges(nodes(tested), nodes(live))).toEqual([]);
  });

  test("edge order, edge ids and run-derived fields don't change a node's content", () => {
    const merge = tested[4]!;
    const reordered = { ...merge, incomingEdges: [...(merge.incomingEdges as unknown[])].reverse().map((e) => ({ ...(e as Body), id: "wfe_new" })), recentOutputPaths: ["$.x"], lastRunAt: "2026-12-02T00:00:00Z" };
    expect(nodeContent(reordered)).toEqual(nodeContent(merge));
  });

  test("a play recorded before content fingerprints still matches a byte-identical node by its raw hash", () => {
    const raw = sha256([canonical(tested[3]!)]);
    expect(matchesFingerprint(t.f.root, raw, tested[3]!)).toBe(true);
    expect(matchesFingerprint(t.f.root, raw, { ...tested[3]!, tools: [{ actionKey: "tag-someone-else" }] })).toBe(false);
  });
});

describe("a real change still shows, spelled out (GitHub #163, negative)", () => {
  test("an unnamed node change names the node's key with its before and after", () => {
    const changed = { ...live[3]!, tools: [{ actionKey: "tag-someone-else" }] };
    expect(contentChanges(tested[3]!, changed, () => false)).toEqual(['tools [{"actionKey":"tag-owner"}] → [{"actionKey":"tag-someone-else"}]']);
    expect(matchesFingerprint(t.f.root, recordedFingerprint(t.f.root, tested[3]!), changed)).toBe(false);
  });

  test("an added key and a removed key each count", () => {
    expect(contentChanges(tested[0]!, { ...tested[0]!, description: "new" }, () => false)).toEqual(['description (unset) → "new"']);
    const { code: _c, ...noCode } = tested[0]!;
    expect(contentChanges(tested[0]!, noCode, () => false)).toEqual(['code "return {signal: true}" → (unset)']);
  });

  test("an edge to a different node is one removal and one addition, named by endpoints", () => {
    const rewired = graph("wfe_01UQBPJ", []);
    rewired[1]!.incomingEdges = [{ id: "wfe_x", sourceNode: "wfn_trigger" }];
    rewired[0]!.outgoingEdges = [];
    expect(edgeChanges(nodes(tested), nodes(rewired)).sort()).toEqual(["edge Signal → Delivery mode was removed", "edge wfn_trigger → Delivery mode was added"]);
  });

  test("the same endpoints on another route is a different edge", () => {
    const rerouted = graph("wfe_01JTYW", []);
    rerouted[3]!.incomingEdges = [{ id: "wfe_owner", sourceNode: "wfn_route", transitionId: "tr_default", transitionName: "Default" }];
    rerouted[2]!.outgoingEdges = [{ id: "wfe_owner", targetNode: "wfn_owner", transitionId: "tr_default", transitionName: "Default" }, (rerouted[2]!.outgoingEdges as unknown[])[1]];
    const changes = edgeChanges(nodes(tested), nodes(rerouted));
    expect(changes).toContain('edge Route → Owner tag {"transitionId":"tr_default","transitionName":"Default"} was added');
    expect(changes).toContain('edge Route → Owner tag {"transitionId":"tr_owned","transitionName":"Owned"} was removed');
  });

  test("an edge listed a second time between the same nodes is an added edge", () => {
    const doubled = graph("wfe_01JTYW", []);
    doubled[1]!.incomingEdges = [...(doubled[1]!.incomingEdges as unknown[]), { id: "wfe_dup", sourceNode: "wfn_signal" }];
    expect(edgeChanges(nodes(tested), nodes(doubled))).toEqual(["edge Signal → Delivery mode was added"]);
  });

  test("a node whose wiring changed no longer matches its fingerprint", () => {
    const rewired = { ...tested[1]!, incomingEdges: [{ id: "wfe_01JTYW", sourceNode: "wfn_trigger" }] };
    expect(matchesFingerprint(t.f.root, recordedFingerprint(t.f.root, tested[1]!), rewired)).toBe(false);
  });
});
