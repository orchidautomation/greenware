/**
 * Values nobody could take for a real person, company or record (ORCHID-739). A made-up signal event keeps the shape of
 * a real one, so routing can be tested, and holds nothing that names anyone: a plan's test case is written by an agent
 * and can carry a CRM id, a phone number or a real company's name. Every such value is swapped for an invented one of
 * the same kind; the same value is always swapped for the same one, so a "move" to the same company still is one.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);

/** Far above any id Clay or a CRM gives, so nothing is ever found under one. */
const INVENTED_NUMBER = 9_999_999_000_000;
const RESERVED_HOST = /(^|\.)(example\.(com|org|net)|example|test|invalid)$/i;
const SAYS_SO = /(^|[^a-z])(example|sample|fictional|invented|placeholder|made[ -]?up|greenware)([^a-z]|$)/i;
/** Words a workflow routes on, not ones that name somebody. */
const PLAIN = /(^|_)(type|topic|category|title|role|position|seniority|level|department|function|industry|sector|country|region|state|city|status|stage|tier|segment|mode|source|reason|outcome|route|priority|currency|language|size|range)$/;
const AMOUNT = /(^|_)(revenue|arr|mrr|amount|employees|headcount|size|count|score|confidence|funding|value|total|year)$/;
const snake = (k: string) => k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/g, "_");

type Kind = "id" | "email" | "profile" | "url" | "domain" | "phone" | "person" | "company" | "date";
/** What a field holds, from its name; null when the name doesn't say. */
function kindOf(key: string): Kind | null {
  const k = snake(key);
  if (/(^|_)(ids?|guid|uuid)$/.test(k)) return "id";
  if (/email/.test(k)) return "email";
  if (/linked_?in/.test(k)) return "profile";
  if (/(^|_)(url|website|link)$/.test(k)) return "url";
  if (/domain$/.test(k)) return "domain";
  if (/(^|_)(phone|mobile|cell|telephone|fax)(_number)?$/.test(k)) return "phone";
  if (/(^|_)(date|time|at|on|timestamp)$/.test(k)) return "date";
  if (/(^|_)(company|employer|organi[sz]ation|org|account|customer|business|brand)(_name)?$/.test(k)) return "company";
  if (/(^|_)(name|person|contact|owner|lead|manager|champion|buyer|assignee)$/.test(k)) return "person";
  return null;
}

const make: Record<Exclude<Kind, "date">, (n: number) => string> = {
  id: (n) => `sample-id-${n}`,
  email: (n) => `test.contact.${n}@sample.example`,
  profile: (n) => `https://linkedin.example/in/test-contact-${n}`,
  url: (n) => `https://sample-${n}.example`,
  domain: (n) => `sample-${n}.example`,
  phone: (n) => `+1 202-555-01${String(n % 100).padStart(2, "0")}`,
  person: (n) => `Test Contact ${n}`,
  company: (n) => `Sample Company ${n}`,
};

/** One field of a made-up record, for a workflow that reads it; undefined when its name says nothing we could fill. */
export function inventedField(key: string): string | undefined {
  const kind = kindOf(key);
  const k = snake(key);
  if (/(^|_)first_name$/.test(k)) return "Test";
  if (/(^|_)last_name$/.test(k)) return "Contact";
  return kind === null || kind === "date" ? undefined : make[kind](1);
}

/** Swaps what could be real in a value. One swapper per event, so equal values stay equal and different ones differ. */
export function inventor(): <T>(value: T, key?: string) => T {
  const swapped = new Map<string, string | number>();
  const counts = new Map<string, number>();
  const instead = (kind: Exclude<Kind, "date">, v: string | number): string | number => {
    const at = `${kind}:${String(v).trim().toLowerCase()}`;
    if (!swapped.has(at)) {
      const n = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, n);
      swapped.set(at, typeof v === "number" ? INVENTED_NUMBER + n : make[kind](n));
    }
    return swapped.get(at)!;
  };
  const host = (v: string) => v.replace(/^[a-z]+:\/\//i, "").split(/[/?#:]/)[0]!;
  const words = (v: string, key: string): string | number => {
    const t = v.trim();
    const kind = kindOf(key);
    if (!t) return v;
    if (kind === "id") return instead("id", v);
    if (/^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(t)) return v;
    if (/@/.test(t)) return /^[^\s@]+@[^\s@]+$/.test(t) && RESERVED_HOST.test(t.split("@")[1]!) ? v : instead("email", v);
    if (kind === "profile" || /linkedin\.com/i.test(t)) return RESERVED_HOST.test(host(t)) ? v : instead("profile", v);
    if (kind === "url" || /^([a-z]+:\/\/|www\.)/i.test(t)) return RESERVED_HOST.test(host(t)) ? v : instead("url", v);
    if (kind === "domain" || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(t)) return RESERVED_HOST.test(t) ? v : instead("domain", v);
    const digits = t.replace(/\D/g, "").length;
    if (kind === "phone" || (digits >= 7 && /^[\d\s().+/-]+$/.test(t))) return /555-01\d\d$/.test(t) ? v : instead("phone", v);
    if (kind === "company" || kind === "person") return SAYS_SO.test(t) ? v : instead(kind, v);
    // An opaque code: a CRM id under a name that doesn't say so.
    if (/\d{5,}/.test(t) || (!/\s/.test(t) && /\d/.test(t) && /[A-Za-z]/.test(t) && t.length >= 12)) return instead("id", v);
    if (PLAIN.test(snake(key)) && t.length <= 60) return v.replace(/\s+(?:at|for|@)\s+[A-Z].*$/, "");
    // A value to route on, like `opted_out`. Anything longer or in capitals could name somebody.
    return SAYS_SO.test(t) || /^[a-z][a-z0-9_ -]{0,30}$/.test(t) ? v : `Sample ${snake(key).replaceAll("_", " ").trim() || "text"}`;
  };
  const swap = (v: unknown, key: string): unknown => {
    if (Array.isArray(v)) return v.map((x) => swap(x, key));
    if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x, k)]));
    if (typeof v === "string") return words(v, key);
    if (typeof v !== "number") return v;
    return kindOf(key) === "id" || kindOf(key) === "phone" || (Math.abs(v) >= 1_000_000 && !AMOUNT.test(snake(key))) ? instead("id", v) : v;
  };
  return <T>(value: T, key = "") => swap(value, key) as T;
}

/** The record a made-up event stands on: the usual fields of a person's record, and the ones the workflow reads. */
export function inventedRecord(reads: readonly string[] = []): Raw {
  const usual = { first_name: "Test", last_name: "Contact", email: "test.contact@sample.example", company_name: "Sample Company", domain: "sample.example", job_title: "VP Finance", account_id: "sample-account-id", owner_id: "sample-owner-id" };
  const read = reads.filter((k) => !Object.hasOwn(usual, k)).flatMap((k) => { const v = inventedField(k); return v === undefined ? [] : [[k, v] as const]; });
  return { recordId: INVENTED_NUMBER, ...usual, ...Object.fromEntries(read) };
}
