/**
 * What an HTTP step calls (ORCHID-752): whether every place that says so fixes a method that only reads, and the call as
 * a person may see it. A webhook is called with the same step as a lookup, so Gate B and every refusal show the method
 * and the address, without what could be a secret in them.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);

const METHOD = /^(?:http|request|api)?[\s_-]*(?:method|verb)$/i;
const ADDRESS = /^(?:http|request|api|endpoint|base|full)?[\s_-]*(?:url|uri|endpoint)$/i;
/** A header or a parameter some servers take for the method, whatever the request itself says. */
const OVERRIDE = /x[-_](?:http[-_])?method|method[-_]?override|(?:^|[?&"'\s{,])_method\b/i;
const READS = /^(?:get|head)$/i;
const LATER = "set while it runs";

export interface HttpCall {
  /** Every place that names a method fixes one that only reads, and nothing can turn it into another. */
  reads: boolean;
  /** Something beside the method can change it. */
  overridden: boolean;
  /** `POST https://hooks.example.com/…`. */
  shown: string;
}

/** The call an HTTP action makes, from the whole step: Clay may keep a setting on the tool entry, on the step or under `nodeConfig`. */
export function httpCall(step: unknown, action: string): HttpCall {
  const methods = new Set<string>();
  const addresses = new Set<string>();
  let reads = true;
  let overridden = false;
  const method = (v: unknown, described: boolean): void => {
    if (v === undefined || v === null || v === "") return;
    // An input's description says nothing of its value, unless it pins where that comes from.
    if (described && isRecord(v) && v.sourceNodeId === undefined && v.sourcePath === undefined) return [v.const, v.default].forEach((x) => method(x, false));
    const fixed = typeof v === "string" ? v : isRecord(v) && v.type === "static" && typeof v.value === "string" ? v.value : undefined;
    const name = fixed?.trim() ?? "";
    methods.add(/^[a-z]{1,10}$/i.test(name) ? name.toUpperCase() : `a method ${LATER}:`);
    if (!READS.test(name)) reads = false;
  };
  const walk = (v: unknown, under: string): void => {
    if (typeof v === "string") overridden ||= OVERRIDE.test(v);
    if (Array.isArray(v)) return v.forEach((x) => walk(x, under));
    // What another action of the same step holds isn't this one's.
    if (!isRecord(v) || (typeof v.actionKey === "string" && v.actionKey !== action)) return;
    // Every entry of this action says its own method.
    if (v.actionKey === action && !(isRecord(v.inputMappingConfig) && isRecord(v.inputMappingConfig.method))) reads = false;
    for (const [k, x] of Object.entries(v)) {
      overridden ||= OVERRIDE.test(k);
      if (METHOD.test(k)) method(x, under === "properties");
      else {
        const address = ADDRESS.test(k) && under !== "properties" ? addressOf(x) : null;
        if (address) addresses.add(address);
        walk(x, k);
      }
    }
  };
  walk(step, "");
  return { reads: reads && !overridden, overridden, shown: `${[...methods].join(" or ") || "no method given:"} ${[...addresses].join(" or ") || "an address the draft doesn't show"}` };
}

/** A key, a token or an id rather than a word. */
const looksSecret = (s: string) => !/^(?:v\d+(?:\.\d+)*|[A-Za-z][a-z]{0,15}(?:[-_.][a-z]{1,16})*)$/.test(s) || s.length > 24 || /^(?:sk|pk|rk|pat|ghp|key|tok|token|secret|xox[a-z]?)[-_]/i.test(s);

/** An address with the parts that could be a secret left out: a login, a query, whatever a webhook has after its host, and any part that isn't a plain word. Null when there is none. */
export function addressOf(v: unknown): string | null {
  const text = typeof v === "string" ? v : isRecord(v) ? [v.value, v.expression].find((x): x is string => typeof x === "string") : undefined;
  if (!text?.trim()) return isRecord(v) ? `an address ${LATER}` : null;
  const [, scheme, authority, path = "", query] = /^\s*([a-z][a-z0-9+.-]*):\/\/([^/?#\s]+)([^?#]*)(\?[^#]*)?/i.exec(text) ?? [];
  if (!scheme || !authority || /^\{\{/.test(authority)) return `an address ${LATER}`;
  const host = authority.slice(authority.lastIndexOf("@") + 1).replace(/\{\{.*?\}\}/g, "…").split(".").map((x) => ((/\d/.test(x) && x.length > 9 && !/^[\d:]+$/.test(x)) || x.length > 30 ? "…" : x)).join(".");
  let hook = /hook/i.test(host);
  const parts = path.split("/").filter(Boolean).map((p) => {
    if (hook) return "…";
    hook = /hook|^(?:catch|trigger|services)$/i.test(p);
    return looksSecret(p) ? "…" : p;
  });
  const shown = parts.filter((p, i) => p !== "…" || parts[i - 1] !== "…");
  return `${scheme.toLowerCase()}://${[host, ...shown].join("/")}${query && shown.at(-1) !== "…" ? "?…" : ""}`.replace(/[\s\p{C}"]+/gu, " ").slice(0, 120);
}
