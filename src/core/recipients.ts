import type { GraphNode } from "./function-contracts.ts";
import { inputs, isRecord, type ListStep, lookedUp, type Nodes, type Pin, pinOf, pins, type Raw } from "./pins.ts";

/**
 * Whom a step contacts (ORCHID-762). An opt-out list clears the one address it looked up and says nothing of any other.
 * So a step that sends counts as covered only when each address it is given is that very field: the same field of the
 * same step or trigger, or a copy of it that can be proven. What can't be traced is not covered, and says why.
 */

/** One field of one step or trigger, in one spelling. */
interface Field {
  from: string;
  path: string;
}
const same = (a: Field, b: Field) => a.from === b.from && a.path === b.path;

/** `$.a["b c"][0]` as one spelling; null for all of an output, several values (`[*]`), or a path nobody can read. */
function spelled(path: string): string | null {
  let rest = path.trim().replace(/^\$/, "");
  const keys: string[] = [];
  while (rest) {
    const m = /^\.?\[(\d+)\]/.exec(rest) ?? /^\.?\["([^"\\]*)"\]/.exec(rest) ?? /^\.?\['([^'\\]*)'\]/.exec(rest) ?? (keys.length ? /^\.([^.[\]*]+)/ : /^\.?([^.[\]*]+)/).exec(rest);
    if (!m) return null;
    keys.push(m[1]!);
    rest = rest.slice(m[0].length);
  }
  return keys.length ? JSON.stringify(keys) : null;
}
const keysOf = (f: Field) => JSON.parse(f.path) as string[];
/** Keys as a person writes them. */
const shown = (keys: readonly string[]) => keys.map((k, i) => (/^\d+$/.test(k) ? `[${k}]` : /^\w+$/.test(k) ? `${i ? "." : ""}${k}` : `[${JSON.stringify(k)}]`)).join("");
const fieldOf = (p: Pin | null, more = ""): Field | null => {
  const path = p && spelled(p.path + more);
  return p && path ? { from: p.from, path } : null;
};

/** What a value in a step's settings holds: one field of another step, a fixed value, nothing, or something nobody can trace. */
type Value = { field: Field } | { fixed: unknown } | "none" | "untraced";
/** `{{name}}` and nothing else, or a part of it (`{{name.email}}`). Inside other text it is no single address. */
const LONE = /^\s*\{\{\s*([^{}.[\]]+?)\s*((?:[.[][^{}]*)?)\}\}\s*$/;
function expression(text: string, named: (name: string) => Pin | null): Value {
  const m = LONE.exec(text);
  if (!m) return text.includes("{{") ? "untraced" : text.trim() ? { fixed: text } : "none";
  const field = m[1] === "__item" ? null : fieldOf(named(m[1]!), m[2]!.trim());
  return field ? { field } : "untraced";
}
function valueOf(v: unknown, node: Raw): Value {
  if (v === null || v === undefined) return "none";
  if (typeof v === "string") return expression(v, (name) => pinOf(name, inputs(node)[name]));
  if (!isRecord(v)) return { fixed: v };
  if (v.type === "skip") return "none";
  if (v.type === "static") return typeof v.value === "string" ? expression(v.value, () => null) : v.value === null || v.value === undefined ? "none" : { fixed: v.value };
  if (v.type === "reference") {
    const own = isRecord(v.sourceBindings) ? v.sourceBindings : {};
    return expression(String(v.expression ?? ""), (name) => pinOf(name, Object.hasOwn(own, name) ? own[name] : inputs(node)[name]));
  }
  if (v.type === "coalesce" && Array.isArray(v.candidates)) {
    // The first of several that has a value: which one that is, only the run knows.
    const each = v.candidates.map((x) => valueOf(x, node)).filter((x) => x !== "none");
    return each.length === 1 ? each[0]! : each.length ? "untraced" : "none";
  }
  const pinned = pinOf("", v);
  if (!pinned) return "untraced";
  const field = fieldOf(pinned);
  return field ? { field } : "untraced";
}

/** A code step that does nothing but hand its inputs on, each under a name of its own. */
const COPIES = /^def handler\((\w+)\):\n[ \t]+return \{((?:"\w+": ?\1\.get_input\("\w+"\)(?:, ?)?)+)\}$/;
/** The field a value was first given in, past steps that provably hand it on as it is. */
function origin(f: Field, nodes: Nodes, lists: readonly ListStep[], seen: ReadonlySet<string> = new Set()): Field {
  const n = nodes.get(f.from);
  const at = `${f.from} ${f.path}`;
  if (!n || seen.has(at) || n.listMode === true) return f;
  const on = (next: Field | null) => (next ? origin(next, nodes, lists, new Set([...seen, at])) : f);
  const list = lists.find((x) => x.id === f.from);
  // The key a list step gives is the value it looked up, tidied.
  if (list) return list.fields.length === 1 && f.path === '["key"]' ? on(fieldOf(lookedUp(n, list.fields)[0] ?? null)) : f;
  const [name, ...deeper] = keysOf(f) as [string, ...string[]];
  if (deeper.length) return f;
  if (n.nodeType === "merge") {
    const v = isRecord(n.mergeInputMappingConfig) ? valueOf(n.mergeInputMappingConfig[name], n) : "untraced";
    return typeof v === "object" && "field" in v ? on(v.field) : f;
  }
  if (n.nodeType !== "code" || typeof n.code !== "string") return f;
  const copied = [...(COPIES.exec(n.code.trim())?.[2] ?? "").matchAll(/"(\w+)": ?\w+\.get_input\("(\w+)"\)/g)].filter((m) => m[1] === name);
  return copied.length === 1 ? on(fieldOf(pinOf(name, inputs(n)[copied[0]![2]!]))) : f;
}

const words = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const has = (ws: readonly string[], ...any: string[]) => ws.some((w) => any.includes(w));
type Role = "address" | "site" | "record" | "content" | "other";
/**
 * What an input of an action is for, by its name: an address it goes to, a company's site, somebody by other means (a
 * record, a profile, a phone number), or what it says and who it is from.
 */
function roleOf(key: string): Role {
  const ws = words(key);
  if (has(ws, "from", "sender", "reply", "mailbox", "owner", "assignee", "mode", "selected", "subject", "body", "text", "html", "note", "notes", "content", "description", "signature", "snippet", "personalization")) return "content";
  if (has(ws, "phone", "mobile", "sms", "whatsapp", "linkedin", "twitter", "handle", "profile")) return "record";
  if (has(ws, "contact", "lead", "person", "people", "prospect", "record", "object", "entity", "member", "customer", "subscriber", "recipient", "user") && has(ws, "id", "ids", "key", "url", "uuid")) return "record";
  if (/^ids?$/.test(ws.join(" "))) return "record";
  // What it says, whose mailbox it goes out of, or somebody's name: never where it goes. An address found in one still counts.
  const last = ws.filter((w) => w !== "id").at(-1);
  // A `domain_name` is a company's site.
  if ((last === "name" && ws.at(-2) !== "domain") || (!has(ws, "to", "recipient", "recipients", "cc", "bcc") && (last === "template" || /^(?:email|mail|sending) account(?: id)?$/.test(ws.join(" "))))) return "other";
  if (has(ws, "email", "emails", "mail", "recipient", "recipients", "cc", "bcc") || ws[0] === "to" || ws.at(-1) === "to") return "address";
  if (has(ws, "domain", "domains", "website", "homepage")) return "site";
  return ["contact", "contacts", "lead", "leads", "person", "people", "prospect", "prospects", "record", "records", "member", "members", "user", "users"].includes(ws.join(" ")) ? "record" : "other";
}

/** An input that can only be where something goes: nothing but words for that in its name (`to_email`, `lookupFields|email`). */
const plainly = (key: string) => words(key.split("|").at(-1)!).every((w) => ["to", "cc", "bcc", "email", "emails", "mail", "address", "addresses", "recipient", "recipients", "work", "lead", "contact", "company", "domain", "domains", "website"].includes(w));
/** A field that is called an address. */
const named = (f: Field) => roleOf(keysOf(f).at(-1)!) === "address";
/** Every field a value takes something from, wherever in it. */
function within(v: unknown, node: Raw): Field[] {
  const texts = [...JSON.stringify(v ?? null).matchAll(/\{\{\s*([^{}.[\]]+?)\s*((?:[.[][^{}]*)?)\}\}/g)];
  const own = pins({ v });
  return [...own.map((p) => fieldOf(p)), ...texts.map((m) => fieldOf(own.find((p) => p.name === m[1]) ?? pinOf(m[1]!, inputs(node)[m[1]!]), m[2]!.trim()))].filter((f) => f !== null);
}

/** The inputs an action or a rep task is given, by name; null when they aren't where one single action keeps them. */
function given(n: GraphNode): Array<[string, unknown]> | null {
  if (n.listMode === true) return null;
  if (isRecord(n.repTask)) return Object.entries(inputs(n));
  const [tool, ...more] = Array.isArray(n.tools) ? n.tools.filter(isRecord) : [];
  if (n.nodeType !== "tool" || !tool || more.length || tool.toolType !== "clay_action" || !isRecord(tool.inputMappingConfig)) return null;
  // What a web call sends, and to whom, is in its address and body.
  return /(?:^|-)(?:http|webhook)(?:-|$)/.test(String(tool.actionKey ?? "")) ? null : Object.entries(tool.inputMappingConfig);
}

/** It only writes the text of a message, which another step then sends. */
const onlyWrites = (n: GraphNode) => isRecord(n.message) && !n.repTask && !(Array.isArray(n.tools) && n.tools.length);

/** A field as a person reads it: `$.email of the trigger`. */
export function fieldText(p: Pick<Pin, "from" | "path">, nodes: Nodes): string {
  const n = nodes.get(p.from);
  return `$.${p.path.replace(/^\$\.?/, "")} of ${n && n.nodeType !== "trigger" ? JSON.stringify(String(n.name ?? p.from)) : "the trigger"}`;
}

/**
 * Why a step that reaches somebody may reach another address than the one a list looked up, or null when every address
 * it is given is that one. `mine`: the steps that hold the list; `lists`: those of every list.
 */
export function elsewhere(id: string, nodes: Nodes, mine: readonly ListStep[], lists: readonly ListStep[]): string | null {
  const n = nodes.get(id)!;
  if (onlyWrites(n)) return null;
  const name = JSON.stringify(String(n.name ?? id));
  const pinned = mine.flatMap((x) => {
    const own = lookedUp(nodes.get(x.id) ?? {}, x.fields);
    return own.length === 1 || x.each ? own : []; // hidden code with two of them: nobody can tell which one it looks up
  });
  const checked = pinned.flatMap((p) => { const f = fieldOf(p); return f ? [origin(f, nodes, lists)] : []; });
  const looked = pinned.length ? `the list checked ${[...new Set(pinned.map((p) => fieldText(p, nodes)))].join(" and ")}` : "it can't see which address the list checked";
  const unseen = `Greenware can't find in the inputs of ${name} whom it goes to, and ${looked}`;
  const all = given(n)?.map(([key, v]) => ({ key, role: roleOf(key), value: valueOf(v, n) }))
    // A setting that is on, off or a number is nobody's address.
    .filter((x) => x.value !== "none" && !(typeof x.value === "object" && "fixed" in x.value && ["boolean", "number"].includes(typeof x.value.fixed)));
  if (!all) return unseen;
  const covered = (v: Value) => typeof v === "object" && "field" in v && checked.some((c) => same(c, origin(v.field, nodes, lists)));
  const record = all.find((x) => x.role === "record");
  if (record) return `the input \`${record.key}\` of ${name} can name a record, a profile or a phone number, and ${looked}`;
  // A value taken from a field that is named for an address is one, whatever the input it goes into is called.
  // One typed in, or inside something longer, too.
  const settings = new Map(given(n));
  const hidden = all.filter((x) => x.role === "other" && (typeof x.value !== "object" ? within(settings.get(x.key), n).some((f) => named(f) && !covered({ field: f }))
    : "field" in x.value ? named(x.value.field) : /@/.test(JSON.stringify(x.value.fixed))));
  const to = [...all.filter((x) => x.role === "address"), ...hidden];
  const sites = all.filter((x) => x.role === "site");
  const addressed = to.length ? to : sites;
  if (!addressed.length) return unseen;
  // What surely is a recipient first: of any other input it is only said that nobody can tell.
  const open = addressed.filter((x) => !covered(x.value));
  const other = open.find((x) => plainly(x.key)) ?? open[0];
  if (!other) return null;
  const v = other.value;
  if (!plainly(other.key)) return `Greenware can't tell whether ${name} contacts what is in its input \`${other.key}\`, and ${looked}`;
  if (v === "untraced" || v === "none") return `Greenware can't find where ${name} takes its \`${other.key}\` from, and ${looked}`;
  if ("fixed" in v) return `${name} goes to a fixed \`${other.key}\`, and ${looked}`;
  return `${name} goes to ${fieldText({ from: v.field.from, path: shown(keysOf(v.field)) }, nodes)}, and ${looked}`;
}
