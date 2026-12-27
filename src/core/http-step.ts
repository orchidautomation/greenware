/**
 * What an HTTP step calls (ORCHID-752): whether it is a plain GET, a call that can send, or one whose settings
 * Greenware doesn't fully recognise, and the call as a person may see it. A webhook is called with the same step as a
 * lookup, so Gate B and every refusal show the method and the address, without what could be a secret in them.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

const METHOD = /^(?:http|request|api)?[\s_-]*(?:method|verb)$/i;
const ADDRESS = /^(?:http|request|api|endpoint|base|full)?[\s_-]*(?:url|uri|endpoint)$/i;
/** A header or a parameter some servers take for the method, whatever the request itself says. */
const OVERRIDE = /x[-_](?:http[-_])?method(?:[-_]?override)?$|method[-_]?override|^_method$|[?&;"'\s{,]_method\b/i;
const MENTIONS = /method|verb\b/i;
/** A call written out as a command: `curl -X POST …`. */
const COMMAND = /\bcurl\b|(?:^|\s)(?:-X|--request)[\s=]*[A-Za-z]/;
/** What an input's description holds that fixes no value. */
const DESCRIBES: ReadonlySet<string> = new Set(["type", "description", "title", "name", "format", "examples", "required", "nullable", "const", "default"]);
/** Settings that go out with the call, beside its address. */
const SENT = /header|query|param|body|payload/i;
/** Says something of a step or an input, and nothing of the call. */
const PROSE: ReadonlySet<string> = new Set(["name", "description", "title", "label", "id", "nodeId", "actionKey", "actionPackageId"]);
const READS = /^(?:get|head)$/i;
const LATER = "set while it runs";

export interface HttpCall {
  /**
   * `reads`: every place that says a method fixes GET or HEAD, and nothing else in the step is unclear. `sends`: another
   * method, one the draft doesn't fix, none at all, or something that overrides it. `unclear`: GET where it is said, and
   * a setting beside it that Greenware doesn't recognise, so nobody may take it for a plain GET.
   */
  does: "reads" | "sends" | "unclear";
  /** Something beside the method can change it. */
  overridden: boolean;
  /** `POST https://hooks.example.com/…`. */
  shown: string;
}

/** A value the draft fixes, held in one plain way; undefined for any other shape. */
function fixed(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  return isRecord(v) && v.type === "static" && typeof v.value === "string" && Object.keys(v).every((k) => k === "type" || k === "value") ? v.value : undefined;
}
/** Text as a server reads it: `%5Fmethod` is `_method`. */
function decoded(s: string): string {
  for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(s); i++) s = s.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
  return s;
}
const fromRow = (v: unknown): boolean => (typeof v === "string" ? v.includes("{{") : Array.isArray(v) ? v.some(fromRow) : isRecord(v) && ((typeof v.type === "string" && v.type !== "static" && ("expression" in v || "candidates" in v)) || typeof v.sourceNodeId === "string" || Object.values(v).some(fromRow)));

/** Whether an entry is this action, or has it anywhere inside. */
const holds = (v: unknown, action: string): boolean => (Array.isArray(v) ? v.some((x) => holds(x, action)) : isRecord(v) && (v.actionKey === action || Object.values(v).some((x) => holds(x, action))));

/** The call an HTTP action makes, from the whole step: Clay may keep a setting on the tool entry, on the step or under `nodeConfig`. */
export function httpCall(step: unknown, action: string): HttpCall {
  const methods = new Set<string>();
  const addresses = new Set<string>();
  // Nothing is known to read until an entry of this action says so.
  let [entries, gets, other, unclear, overridden] = [0, 0, false, false, false];
  const method = (v: unknown, described = false): void => {
    if (v === undefined || v === null || v === "") return;
    // An input's description says nothing of its value, unless it pins where that comes from.
    if (described && isRecord(v) && v.sourceNodeId === undefined && v.sourcePath === undefined) {
      [v.const, v.default].forEach((x) => method(x));
      // A value, a list of choices, an expression: whether Clay sends it isn't known, unless it is GET all the same.
      const get = (x: unknown): boolean => (Array.isArray(x) ? x.length > 0 && x.every(get) : READS.test((fixed(x) ?? "").trim()));
      if (Object.entries(v).some(([k, x]) => !DESCRIBES.has(k) && x !== null && x !== undefined && !get(x))) unclear = true;
      return;
    }
    // GET, and something else beside it: which of the two counts isn't known.
    if (fixed(v) === undefined && isRecord(v) && v.type === "static" && READS.test(text(v.value).trim())) return void (unclear = true);
    const name = decoded(fixed(v) ?? "").trim();
    methods.add(/^[a-z]{1,10}$/i.test(name) ? name.toUpperCase() : `a method ${LATER}:`);
    if (!READS.test(name)) other = true;
  };
  const setting = (key: string, x: unknown, under: string): void => {
    const name = decoded(key);
    // `request|method` and `options.method` are a method too.
    const last = name.split(/[|.:/[\]]+/).filter(Boolean).at(-1) ?? "";
    if (OVERRIDE.test(name) || OVERRIDE.test(last)) return void (overridden = true);
    if (METHOD.test(last)) return method(x, under === "properties");
    if (MENTIONS.test(name)) unclear = true;
    if (SENT.test(name) && fromRow(x)) unclear = true;
    if (ADDRESS.test(last) && under !== "properties") {
      const at = addressOf(x);
      if (at) addresses.add(at);
      const url = fixed(x) ?? (isRecord(x) ? text(x.expression) || text(x.value) : "");
      // Another host, or a parameter the row brings, can be anything.
      if (!url || /^\s*\{\{/.test(url) || /\?[\s\S]*\{\{/.test(url)) unclear = true;
    }
    walk(x, key);
  };
  const walk = (v: unknown, under: string): void => {
    if (typeof v === "string") {
      const s = decoded(v);
      if (OVERRIDE.test(s)) overridden = true;
      else if (/^\s*[[{]/.test(s) && MENTIONS.test(s)) {
        // Settings kept as JSON text say what they say in the open.
        try {
          walk(JSON.parse(v), under);
        } catch {
          unclear = true;
        }
      } else if ((MENTIONS.test(s) || COMMAND.test(s)) && !PROSE.has(under)) unclear = true;
      return;
    }
    if (Array.isArray(v)) return v.forEach((x) => walk(x, under));
    if (!isRecord(v)) return;
    if (v.actionKey === action) {
      entries++;
      const own = isRecord(v.inputMappingConfig) ? v.inputMappingConfig.method : undefined;
      if (isRecord(own) && own.type === "static" && READS.test(text(own.value).trim())) gets++;
    }
    // A name and its value as a pair, as a list of headers holds them.
    const named = [v.name, v.key, v.field, v.header].find((x): x is string => typeof x === "string");
    const held = [v.value, v.val, v.formulaText].find((x) => x !== undefined);
    if (named !== undefined && held !== undefined) setting(named, held, under);
    for (const [k, x] of Object.entries(v)) if (!(PROSE.has(k) && typeof x === "string")) setting(k, x, under);
  };
  // What another action of the same step holds isn't this one's: it is judged for itself, unless this one is inside it.
  walk(isRecord(step) && Array.isArray(step.tools) ? { ...step, tools: step.tools.filter((x) => !isRecord(x) || typeof x.actionKey !== "string" || holds(x, action)) } : step, "");
  const does = !entries || gets < entries || other || overridden ? "sends" : unclear ? "unclear" : "reads";
  const said = [...methods].join(" or ");
  const how = does === "reads" ? said : overridden ? `${said ? `${said}, or another method` : "a method"} its settings bring:` : does === "unclear" ? "a method Greenware can't tell for sure:" : said && (other || !entries) ? said : "no method given:";
  return { does, overridden, shown: `${how} ${[...addresses].join(" or ") || "an address the draft doesn't show"}` };
}

/** The call an HTTP column of a table makes, as a person may see it. How Clay keeps a column's settings isn't documented, so this only shows what is there and settles nothing. */
export function columnCall(settings: Raw): string {
  const bound = [settings.inputsBinding, settings.inputs].flatMap((x) => (Array.isArray(x) ? x.filter(isRecord) : [])).map((x) => [text(x.name), text(x.formulaText) || x.value] as const);
  const all = [...bound, ...Object.entries(isRecord(settings.inputMappingConfig) ? settings.inputMappingConfig : {}), ...Object.entries(settings)];
  const plain = (v: unknown) => (typeof v === "string" ? /^\s*"([^"]*)"\s*$/.exec(v)?.[1] ?? v : v);
  const of = (what: RegExp) => all.filter(([k]) => what.test(k)).map(([, v]) => plain(v));
  const method = [...new Set(of(METHOD).map((v) => (/^[a-z]{1,10}$/i.test(fixed(v) ?? "") ? fixed(v)!.toUpperCase() : "")))];
  return `${method.length === 1 && method[0] ? `method ${method[0]}` : "a method Greenware can't tell for sure"}, ${[...new Set(of(ADDRESS).map(addressOf).filter(Boolean))].join(" or ") || "an address Clay doesn't show"}`;
}

/** A key, a token or an id rather than a word. */
const looksSecret = (s: string) => !/^(?:v\d+(?:\.\d+)*|[A-Za-z][a-z]{0,15}(?:[-_.][a-z]{1,16})*)$/.test(s) || s.length > 24 || /key|tok|secret|pass|auth|hook|sig|cred|^(?:sk|pk|rk|pat|ghp|xox[a-z]?)[-_]|^(?:catch|trigger|services)$/i.test(s);

/** A name that says a key is here: a whole word of it, or the end of a longer one ("apikey", "mytoken"). "monkey", "design" and "author" are none. */
const NAMES_KEY = /^(?:(?:api|auth|access|private|client|app|my)?keys?|sigs?|creds?|pat|pass)$|(?:tokens?|secrets?|auth|passw(?:or)?ds?|passcodes?|hooks?|signatures?|credentials?)$/i;
/** `getCompanyByDomain` is words, `XkQzRvTmWp` isn't: in a random mix of cases the pieces are only a letter or two long. */
const isWords = (letters: string): boolean => {
  const words = letters.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? [];
  return letters.length <= 40 && words.every((w) => w.length <= 24) && (words.length === 1 || letters.length / words.length >= 2.5);
};
/**
 * Whether one part of a path has a key's own shape, judged by itself: letters and digits that take turns (`T0ABC123`,
 * `a1b2c3`), a long run of hex, a UUID, a random mix of cases, or a name that says so. Words, file names, camelCase,
 * versions, years and numbered IDs are none.
 */
export function keyShaped(part: string): boolean {
  if (part.length > 64 || !/^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*$/.test(part)) return true;
  if (/^(?:sk|pk|rk|pat|ghp|xox[a-z]?)[-_]|^(?:catch|trigger)$/i.test(part) || /[0-9a-f]{16,}/i.test(part.replace(/-/g, "")) && /[a-f]/i.test(part) && /\d/.test(part)) return true;
  const pieces = part.split(/[-_.]/);
  const mixed = pieces.filter((x) => /\d/.test(x) && /[A-Za-z]/.test(x));
  if (mixed.length > 2) return true;
  return pieces.some((x) => {
    if (/^\d+$/.test(x)) return x.length > 20;
    if (/^v\d+(?:(?:alpha|beta|rc)\d*)?$/i.test(x)) return false;
    const runs = x.match(/[A-Za-z]+|\d+/g)!;
    if (runs.length > 3 || (runs.length > 1 && x.length > (runs.length === 2 ? 24 : 12)) || !runs.every((r) => /\d/.test(r) || isWords(r))) return true;
    return runs.some((r) => (r.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? []).some((w) => NAMES_KEY.test(w)));
  });
}

/** Whether an address may hold a key: a webhook's host, a part of the path with a key's own shape, or a query field that names one or holds a long one. It is never shown whole, so nobody is asked to vouch for it. */
export const mayHoldKey = (host: string, path: string, fields: readonly (readonly [string, string | null])[]): boolean =>
  /hook/i.test(host) || path.split("/").some((x) => x !== "" && keyShaped(decoded(x))) || fields.some(([name, value]) => /key|token|secret|pass|auth|sig|cred/i.test(name) || (value !== null && value.length > 15 && looksSecret(value)));

/**
 * An address as a person may see it: the host and the first part of the path, and `…` for whatever else there is. Never
 * a login, a query or anything that looks like a key. Null when there is none. One that isn't written in the usual way
 * isn't shown at all: where its login ends is a guess.
 */
export function addressOf(v: unknown): string | null {
  const url = typeof v === "string" ? v : isRecord(v) ? [v.value, v.expression].find((x): x is string => typeof x === "string") : undefined;
  if (!url?.trim()) return isRecord(v) ? `an address ${LATER}` : null;
  if (/^\s*\{\{/.test(url) || /^\s*[a-z][a-z0-9+.-]*:\/\/\s*\{\{/i.test(url)) return `an address ${LATER}`;
  const [, scheme = "", authority = "", rest = ""] = /^\s*([a-z][a-z0-9+.-]*):\/\/([^/?#\s]+)(.*)$/is.exec(url) ?? [];
  const host = authority.slice(authority.lastIndexOf("@") + 1).replace(/\{\{.*?\}\}/g, "…");
  if (!/^[a-z0-9…](?:[a-z0-9….-]*[a-z0-9…])?(?::\d{1,5})?$/i.test(host) || rest.includes("@") || /%40/i.test(url)) return "an address Greenware can't show safely";
  const label = (x: string) => ((/\d/.test(x) && x.length > 9 && !/^[\d:]+$/.test(x)) || x.length > 30 ? "…" : x);
  const [first, ...more] = (/^[^?#]*/.exec(rest)?.[0] ?? "").split("/").filter(Boolean);
  const start = first && !/hook/i.test(host) && !looksSecret(first) ? `/${first}` : first ? "/…" : "";
  return `${scheme.toLowerCase()}://${host.split(".").map(label).join(".")}${start}${(more.length || /\?./.test(rest)) && start !== "/…" ? "/…" : ""}`.slice(0, 120);
}
