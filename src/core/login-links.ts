import { builtNodes, SETTINGS_NODE } from "./open-settings.ts";
import { nodeKind } from "./plan-graph.ts";

/**
 * Links a built workflow makes on Salesforce's sign-in page (ORCHID-782). login.salesforce.com and test.salesforce.com
 * belong to no org, so `x or "https://login.salesforce.com"` in front of a record's path opens a sign-in page, never the
 * record. Only a link that is plainly built is reported: signing in through /services, comparing with the address and
 * naming it in a sentence are all fine.
 */

const HOST = "https?:\\/\\/(?:login|test)\\.salesforce\\.com";
const MENTION = /(?:login|test)\.salesforce\.com/i;
/** Only the address, as a base that a path is added to. */
const BASE = new RegExp(`^\\s*${HOST}\\/?\\s*$`, "i");
/** Paths the sign-in host does answer: tokens, identity and sign-in itself. */
const ANSWERS = "(?:services|id|secur|setup|saml|packaging|\\?|\\.well-known|login)";
const RECORD_PATH = new RegExp(`^\\/(?!${ANSWERS})`, "i");
/** The address with a record's path already on it: what follows is a value, or Lightning's own path. */
const TEMPLATE_LINK = new RegExp(`${HOST}\\/(?!${ANSWERS})(?:lightning\\/|[^\\s"'<>|)]*\\{\\{)`, "i");

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface Token { kind: "string" | "name" | "op" | "end"; text: string; format?: true }

/** Python in tokens, a line that goes on inside brackets as one. Null when a string never ends: code this can't read. */
function tokens(code: string): Token[] | null {
  const out: Token[] = [];
  let depth = 0;
  for (let i = 0; i < code.length;) {
    const c = code[i]!;
    if (c === "#") { while (i < code.length && code[i] !== "\n") i++; continue; }
    if (c === "\n") { if (!depth) out.push({ kind: "end", text: "" }); i++; continue; }
    if (c === "\\" && code[i + 1] === "\n") { i += 2; continue; }
    const s = /^([rbfu]{0,2})("""|'''|"|')/i.exec(code.slice(i, i + 5));
    if (s) {
      const from = i + s[0].length;
      let at = from;
      while (at < code.length && !code.startsWith(s[2]!, at)) {
        if (code[at] === "\n" && s[2]!.length === 1) return null;
        at += code[at] === "\\" ? 2 : 1;
      }
      if (at >= code.length) return null;
      out.push({ kind: "string", text: code.slice(from, at), ...(/f/i.test(s[1]!) ? { format: true as const } : {}) });
      i = at + s[2]!.length;
      continue;
    }
    const name = /^[\p{L}\p{N}_]+/u.exec(code.slice(i, i + 200));
    if (name) { out.push({ kind: "name", text: name[0] }); i += name[0].length; continue; }
    if (/\s/.test(c)) { i++; continue; }
    const op = /^(?:==|!=|<=|>=|\+=|:=|->)/.exec(code.slice(i, i + 2))?.[0] ?? c;
    if ("([{".includes(op)) depth++;
    if (")]}".includes(op)) depth = Math.max(0, depth - 1);
    out.push({ kind: "op", text: op });
    i += op.length;
  }
  out.push({ kind: "end", text: "" });
  return out;
}

const statements = (all: readonly Token[]): Token[][] => {
  const out: Token[][] = [[]];
  for (const t of all) if (t.kind === "end") out.push([]); else out.at(-1)!.push(t);
  return out.filter((s) => s.length);
};
const is = (t: Token | undefined, ...texts: string[]) => !!t && t.kind !== "string" && texts.includes(t.text);
/** Where the bracket that opens at `at` closes. */
const closes = (s: readonly Token[], at: number): number => {
  let depth = 0;
  for (let i = at; i < s.length; i++) {
    if (is(s[i], "(", "[", "{")) depth++;
    if (is(s[i], ")", "]", "}") && !--depth) return i;
  }
  return s.length;
};

/** What the code knows to be the sign-in address: its own names, and its inputs. */
interface Known { names: ReadonlySet<string>; inputs: ReadonlySet<string> }

/** The value that starts at `at` when it is the sign-in address: the place after it. */
function addressAt(s: readonly Token[], at: number, known: Known): number | null {
  const t = s[at]!;
  if (t.kind === "string") {
    // context.get_input("base"), context["base"]
    const read = is(s[at - 1], "(") ? is(s[at - 2], "get_input", "get") : is(s[at - 1], "[") && s[at - 2]?.kind === "name";
    if (read && known.inputs.has(t.text)) return closes(s, at - 1) + 1;
    return BASE.test(t.text) ? at + 1 : null;
  }
  return t.kind === "name" && known.names.has(t.text) && !is(s[at - 1], ".") && !is(s[at + 1], "(", "[", "=") ? at + 1 : null;
}

const READS = ["startswith", "endswith", "find", "index", "count", "replace", "split", "print"];
/** Whether the address there is only looked at, never passed on. */
const lookedAt = (s: readonly Token[], at: number, end: number): boolean =>
  is(s[at - 1], "==", "!=", "in", "is", "not", "if", "elif", "while", "assert") || is(s[end], "==", "!=", "in", "is", "not") ||
  (is(s[at - 1], "(") && is(s[at - 2], ...READS)) || (is(s[end], ".") && is(s[end + 1], ...READS));
/** Whether the code compares something with the sign-in address, or names the host with no https:// to match against. */
const asksForIt = (s: readonly Token[]): boolean => s.some((t, i) => {
  if (t.kind !== "string" || !MENTION.test(t.text)) return false;
  let open = i;
  while (open > 0 && (s[open - 1]!.kind === "string" || is(s[open - 1], ","))) open--;
  return lookedAt(s, i, i + 1) || !new RegExp(HOST, "i").test(t.text) || (is(s[open - 1], "(", "[", "{") && is(s[open - 2], "in"));
});

/** Past the brackets and trims after a value: `x or "…").rstrip("/")`. */
function past(s: readonly Token[], end: number): number {
  let i = end;
  for (;;) {
    if (is(s[i], ")")) i++;
    else if (is(s[i], ".") && is(s[i + 1], "rstrip", "strip", "lower") && is(s[i + 2], "(")) i = closes(s, i + 2) + 1;
    else return i;
  }
}

/** Whether an expression inside an f-string can come to the sign-in address. */
function givesAddress(expr: string, known: Known): boolean {
  const s = tokens(expr)?.filter((t) => t.kind !== "end") ?? [];
  return s.some((_, i) => { const end = addressAt(s, i, known); return end !== null && !lookedAt(s, i, end); });
}

/** Whether an f-string puts a record's path after the address. */
function formatsLink(text: string, known: Known): boolean {
  if (new RegExp(`${HOST}\\/(?!${ANSWERS})(?:lightning\\/|[^\\s"'<>|)]*\\{)`, "i").test(text)) return true;
  for (const m of text.matchAll(/\{([^{}]+)\}/g)) if (RECORD_PATH.test(text.slice(m.index + m[0].length)) && givesAddress(m[1]!, known)) return true;
  return false;
}

/** Whether this statement puts a record's path after the address. */
function makesLink(s: readonly Token[], known: Known): boolean {
  for (let i = 0; i < s.length; i++) {
    const t = s[i]!;
    if (t.format && formatsLink(t.text, known)) return true;
    // "{}/{}".format(base, id), "%s/%s" % (base, id)
    if (t.kind === "string" && /^(?:\{0?\}|%s)\/(?:\{|%|lightning\/)/.test(t.text)) {
      const first = is(s[i + 1], ".") && is(s[i + 2], "format") ? i + 4 : is(s[i + 1], "%") && is(s[i + 2], "(") ? i + 3 : -1;
      if (first > 0 && s[first] && addressAt(s, first, known) !== null) return true;
    }
    const end = addressAt(s, i, known);
    if (end === null || lookedAt(s, i, end)) continue;
    // "/".join([base, id])
    let open = i;
    while (open > 0 && !is(s[open - 1], "[", "(", ",", "=")) open--;
    if (is(s[open - 1], "[", "(") && s.slice(Math.max(0, open - 6), open).some((x, j, part) => x.kind === "string" && x.text === "/" && is(part[j + 1], ".") && is(part[j + 2], "join"))) {
      const next = s[end + 1];
      if (is(s[end], ",") && next && !(next.kind === "string" && !RECORD_PATH.test(`/${next.text.replace(/^\//, "")}`))) return true;
    }
    const after = past(s, end);
    const next = s[after + 1];
    if (!is(s[after], "+") || !next) continue;
    if (next.kind === "string" ? RECORD_PATH.test(next.text) && !(next.text === "/" && servicesNext(s, after + 2)) : t.kind === "string" && t.text.trim().endsWith("/")) return true;
  }
  return false;
}
const servicesNext = (s: readonly Token[], at: number) => is(s[at], "+") && s[at + 1]?.kind === "string" && !RECORD_PATH.test(`/${s[at + 1]!.text}`);

/** Whether a statement gives this name a value read out of something else, like a sign-in's answer: `base = r["instance_url"]`. */
function takesAnother(s: readonly Token[], name: string, known: Known): boolean {
  const at = s.findIndex((t, i) => t.kind === "name" && t.text === name && is(s[i + 1], "=") && !is(s[i - 1], ".", "(", ","));
  if (at < 0) return false;
  const value = s.slice(at + 2);
  return !value.some((_, i) => addressAt(value, i, known) !== null) && value.some((t, i) => t.kind === "string" &&
    ((is(value[i - 1], "[") && i > 1 && !is(value[i - 2], "context")) || (is(value[i - 1], "(") && is(value[i - 2], "get") && !is(value[i - 4], "context"))));
}

/** Whether a statement puts a path the sign-in host answers after the address: `base + "/services/oauth2/token"`. */
function signsIn(s: readonly Token[], known: Known): boolean {
  const answers = new RegExp(`^\\/?${ANSWERS}`, "i");
  return s.some((t, i) => {
    if (t.format) for (const m of t.text.matchAll(/\{([^{}]+)\}/g)) if (answers.test(t.text.slice(m.index + m[0].length)) && givesAddress(m[1]!, known)) return true;
    const end = addressAt(s, i, known);
    if (end === null) return false;
    const at = past(s, end);
    const path = s[at + 1];
    return is(s[at], "+", ",") && path?.kind === "string" && (path.text === "/" ? servicesNext(s, at + 2) : answers.test(path.text));
  });
}

/**
 * Whether the address in `name`, given on `line`, only signs in: it is used for that, no record's link is made of it, and
 * then the name takes the answer's own address. Given another value with no sign-in between, a link can still get this one.
 */
function onlySignsIn(list: readonly Token[][], line: number, name: string, known: Known): boolean {
  const later = list.slice(line + 1);
  const next = later.findIndex((s) => takesAnother(s, name, known));
  const own = { names: new Set([name]), inputs: new Set<string>() };
  return next >= 0 && later.slice(0, next + 1).some((s) => signsIn(s, own)) && !later.slice(0, next + 1).some((s) => makesLink(s, own));
}

interface Read { link: boolean; outputs: Set<string> }

/** What a code step does with the sign-in address: whether it makes a record's link of it, and which outputs pass it on. */
function readCode(code: string, inputs: ReadonlySet<string>): Read {
  const nothing = { link: false, outputs: new Set<string>() };
  const all = tokens(code);
  if (!all) return nothing;
  const list = statements(all);
  // Code that compares with the sign-in address treats it on purpose, so nothing is certain about what it lets through.
  if (list.some(asksForIt)) return nothing;
  const names = new Set<string>();
  const known = { names, inputs };
  const outputs = new Set<string>();
  for (let grew = true; grew;) {
    const before = names.size + outputs.size;
    for (const [line, s] of list.entries()) {
      for (let i = 0; i < s.length; i++) {
        const end = addressAt(s, i, known);
        if (end === null || lookedAt(s, i, end)) continue;
        // The whole value is the address: nothing is added before or after it.
        const after = past(s, end);
        if (s[after] && !is(s[after], ",", "}", "]", "or", "else", "if")) continue;
        let from = i;
        while (from > 0 && !is(s[from - 1], "=", ":", ",", "{", "[", "return", "+", ":=")) from--;
        if (is(s[from - 1], "+", "[")) continue;
        // x.get("base", "https://…") is a fallback too: the name is in front of the call.
        if (is(s[from - 1], ",")) {
          let depth = 0;
          for (from--; from > 0; from--) {
            if (is(s[from], ")", "]", "}")) depth++;
            if (is(s[from], "(", "[", "{") && depth-- === 0) break;
          }
          if (!is(s[from], "(") || !is(s[from - 1], "get", "get_input", "getenv")) continue;
          while (from > 0 && !is(s[from - 1], "=", ":", ",", "{", "[", "return", "+", ":=")) from--;
        }
        const mark = s[from - 1];
        const target = s[from - 2];
        if (is(mark, "=", ":=") && target?.kind === "name") {
          if (!onlySignsIn(list, line, target.text, known)) names.add(target.text);
        }
        else if (is(mark, "=") && is(target, "]") && s[from - 3]?.kind === "string") outputs.add(s[from - 3]!.text);
        else if (is(mark, ":") && target?.kind === "string") outputs.add(target.text);
      }
    }
    grew = names.size + outputs.size > before;
  }
  // `if base == LOGIN:` asks for it by a name of its own.
  if (list.some((s) => s.some((t, i) => t.kind === "name" && names.has(t.text) && [s[i - 1], s[i + 1]].some((x) => is(x, "==", "!=")) && [s[i - 2], s[i + 2]].some((x) => x?.kind === "name" && x.text !== "None" && !is(x, "if"))))) return nothing;
  return { link: list.some((s) => makesLink(s, known)), outputs };
}

/** The top-level output a pin reads, by the input it fills: `{"base": {"sourceNodeId": "nd_1", "sourcePath": "$.crm"}}`. */
function pins(v: unknown, input = ""): { from: string; output: string; input: string }[] {
  if (Array.isArray(v)) return v.flatMap((x) => pins(x, input));
  if (!isRecord(v)) return [];
  const [from, path] = [v.sourceNodeId ?? v.sourceNode, v.sourcePath ?? v.path];
  const output = typeof path === "string" ? /^\$?\.?(\w+)$/.exec(path)?.[1] : undefined;
  return [...(typeof from === "string" && output ? [{ from, output, input }] : []), ...Object.entries(v).flatMap(([k, x]) => pins(x, k))];
}

function texts(v: unknown): string[] {
  if (typeof v === "string") return [v];
  return Array.isArray(v) ? v.flatMap(texts) : isRecord(v) ? Object.values(v).flatMap(texts) : [];
}

/** The settings whose value is the sign-in address, as the settings step's generated code holds them. */
const settingsOnLogin = (code: string) => [...code.matchAll(/^\s*\("(\w+)", "([^"]*)",/gm)].flatMap((m) => (BASE.test(m[2]!) ? [m[1]!] : []));

/** Each step of a built workflow (`workflows graph get --mode full`) that makes a record's link on Salesforce's sign-in page. */
export function loginLinkErrors(graph: unknown): string[] {
  const nodes = builtNodes(graph);
  if (!nodes.some((n) => MENTION.test(JSON.stringify(n.raw)))) return [];
  // A branch that asks for the address holds it on purpose, so only a link made of the address where it stands is certain.
  const asks = nodes.some((n) => nodeKind(n.type) === "conditional" && MENTION.test(JSON.stringify(n.raw)));
  /** Outputs that can be the sign-in address, as "node id, output": the step it comes from. */
  const given = new Map<string, string>();
  const links = new Map<string, string>();
  for (let grew = true; grew;) {
    const before = given.size;
    for (const n of nodes) {
      const code = nodeKind(n.type) === "code" && typeof n.raw.code === "string" ? n.raw.code : "";
      const { code: _code, ...rest } = n.raw;
      const from = new Map(asks ? [] : pins(rest).flatMap((p) => { const at = given.get(`${p.from} ${p.output}`); return at ? [[p.input, at] as const] : []; }));
      const source = [...from.values()].find((name) => name !== n.name);
      if (code) {
        const read = readCode(code, new Set(from.keys()));
        if (read.link) links.set(n.name, MENTION.test(code) ? "" : source ?? "");
        for (const o of [...read.outputs, ...(n.name === SETTINGS_NODE ? settingsOnLogin(code) : [])]) if (!given.has(`${n.id} ${o}`)) given.set(`${n.id} ${o}`, MENTION.test(code) ? n.name : source ?? n.name);
        continue;
      }
      if (nodeKind(n.type) === "conditional") continue;
      for (const text of texts(rest)) {
        if (TEMPLATE_LINK.test(text)) links.set(n.name, "");
        for (const [input, at] of from) if (new RegExp(`\\{\\{\\s*${escape(input)}\\s*\\}\\}\\/(?!${ANSWERS})(?:lightning\\/|[^\\s"'<>|)]*\\{\\{)`, "i").test(text)) links.set(n.name, at);
      }
    }
    grew = given.size > before;
  }
  return [...links].map(([name, at]) => `"${name}" makes a record's link on Salesforce's sign-in address (login.salesforce.com or test.salesforce.com)${at ? `, which "${at}" gives it` : ""}. That opens a sign-in page, never the record. Use the client's own Salesforce address, https://<company>.my.salesforce.com (Salesforce > Setup > My Domain), from a setting the person fills in. While it is empty, send the record's ID with no link, and type no address in its place`);
}
