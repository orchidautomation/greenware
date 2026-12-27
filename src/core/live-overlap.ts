import { isSharedLedgerField } from "./field-budget.ts";
import { nodeFacts, nodeReach } from "./golive.ts";
import type { InboxItem } from "./inbox.ts";

/**
 * Two live plays that write to the same place (ORCHID-762): the same campaign, sequence, list, sheet or channel, or the
 * same field of the same CRM object or Clay audience. Each was approved on its own, so nobody was asked whether both
 * should: a person contacted twice, or a field each play overwrites for the other.
 */
export interface Writes {
  ref: string;
  publishedAt: string;
  /** What it writes to: a stable key, and the words for it. */
  to: ReadonlyMap<string, string>;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const fixed = (v: unknown) => (isObject(v) && v.type === "static" ? v.value : undefined);

/** An input that names where a write goes. A value mapped at run time can't be compared. */
const PLACE = /(?:campaign|sequence|list|channel|sheet|table|board|project|audience|segment|form|calendar|webhook|url|base|database)/i;
/** An input that names the kind of record a CRM write changes. Two plays may both write contacts; the same field is the overlap. */
const OBJECT = /^(?:object_?type|object|entity_?type|record_?type|sobject)$/i;
const AUDIENCE_WRITE = /^(?:upsert|update)-audiences-record$/;

/** Where the steps of a live version write. `fieldNames`: the client's audience fields, by id. */
export function writesOf(nodes: ReadonlyArray<Record<string, unknown>>, fieldNames: ReadonlyMap<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const node of nodes) {
    const step = String(node.name ?? node.id ?? "a step");
    for (const tool of Array.isArray(node.tools) ? node.tools : []) {
      if (!isObject(tool) || tool.toolType !== "clay_action" || !isObject(tool.inputMappingConfig)) continue;
      const action = String(tool.actionKey ?? "");
      const pkg = String(tool.actionPackageId ?? "");
      const audience = AUDIENCE_WRITE.test(action);
      const { nodeType, tools } = nodeFacts({ ...node, tools: [tool] });
      if (!audience && (!nodeType || nodeReach(nodeType, tools).inside)) continue;
      const inputs = Object.entries(tool.inputMappingConfig);
      const object = inputs.find(([k, v]) => OBJECT.test(k) && typeof fixed(v) === "string");
      if (object) {
        const kind = String(fixed(object[1])).toLowerCase();
        for (const [key] of inputs) {
          const [group, field] = key.split("|");
          if (!field || /^selected/i.test(field) || /lookup/i.test(group!)) continue;
          const name = fieldNames.get(field) ?? field;
          // Every play stamps the ledger's own fields by design.
          if (audience && isSharedLedgerField(name)) continue;
          out.set(`${audience ? "audiences" : pkg}:${kind}:${field}`, `the ${kind} field "${name}"${audience ? " in Audiences" : ""} (step "${step}")`);
        }
        continue;
      }
      for (const [key, v] of inputs) {
        const value = fixed(v);
        if (!PLACE.test(key) || (typeof value !== "string" && typeof value !== "number") || value === "") continue;
        out.set(`${pkg}:${key.toLowerCase()}:${value}`, `${key.replace(/[_|]/g, " ")} ${value} (step "${step}")`);
      }
    }
  }
  return out;
}

/** One item for each pair that shares a place, on the play published later, naming the earlier one to pause. */
export function overlapItems(plays: readonly Writes[]): InboxItem[] {
  const byAge = [...plays].sort((a, b) => a.publishedAt.localeCompare(b.publishedAt) || a.ref.localeCompare(b.ref));
  return byAge.flatMap((later, i) => byAge.slice(0, i).flatMap((earlier): InboxItem[] => {
    const shared = [...later.to].filter(([key]) => earlier.to.has(key));
    if (!shared.length) return [];
    const client = later.ref.split("/")[0]!;
    return [{
      key: `overlap:${later.ref}:${earlier.ref.split("/")[1]}`, kind: "overlap", client, play: later.ref,
      title: `writes to the same place as ${earlier.ref}: ${shared[0]![1]}${shared.length > 1 ? ` and ${shared.length - 1} more` : ""}`,
      facts: shared.map(([key]) => key).sort().join(","),
      next: `gw pause ${earlier.ref}`,
      detail: `Both are live. Pause the one that shouldn't run; if both should, hide this with gw inbox ack. Shared: ${shared.map(([, words]) => words).join("; ")}.`,
    }];
  }));
}
