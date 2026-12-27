import { mayHoldKey } from "./http-step.ts";
import { findSecrets, secretKinds } from "./secrets.ts";

/**
 * The web address a step only looks something up at (ORCHID-739), as a person vouches for it: `https://host/path`, with
 * every query field a step sends to it and every header it fixes. `{row}` stands for a value that comes from a record:
 *
 *   https://api.example.com/v1/company?domain={row}&format=json [accept: application/json]
 *
 * One address is written one way, so what the plan says, what the person read and what the draft holds can be compared.
 * Everything that decides what a GET does has to be in it or be refused: a query field or a header nobody saw could be
 * the one that deletes. What can't be written this way is no address, and stays a step Greenware can't judge.
 */

/** A value a record brings. */
const ROW = "{row}";
const LONGEST = 300;
/** Nothing here can end a quote, start a template or a shell command, or hide in a line. */
const WRITTEN = /^https:\/\/[A-Za-z0-9._~:/?@&*,;=%{}-]+$/i;
/** A header as it is written after the address: `[accept: application/json]`. */
const HEADER = /\[([A-Za-z0-9-]+):[ \t]*([A-Za-z0-9._~:/?@&*,;=%+()][A-Za-z0-9._~:/?@&*,;=%+() -]*)\]/;
const HEADERS = new RegExp(`^(\\S+)((?:\\s+${HEADER.source.replace(/\((?!\?)/g, "(?:")})*)$`);
/** A field that asks a server to treat a GET as something else, or another server to answer it. */
const asksOtherwise = (name: string): boolean => /method|override/i.test(name) || /^host$/i.test(name);

/** The words of a field's name: `apiKey`, `api_key` and `api-key` are the same two. */
const wordsOf = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
const SECRET_WORD = /^(?:keys?|auth|authorization|sig|signature|pwd|pass|jwt|bearer|cookie|session|sessionid|sid)$/;
/** A field named like one that holds a key: its value would stand in a record, a command and a message, and the connection is where a key belongs. */
const namesSecret = (name: string): boolean => /token|secret|password|passwd|credential|api-?_?key|access-?_?key/i.test(name) || wordsOf(name).some((w) => SECRET_WORD.test(w));

/** Name endings no public server has. */
const INTERNAL = /(?:^|\.)(?:localhost|localdomain|local|internal|intranet|private|corp|home|lan|home\.arpa)$/;
/** A server only this network or this machine can reach. `new URL` has already written every form of an IPv4 address as four numbers. */
function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/\.$/, "");
  const ip = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!ip) return INTERNAL.test(host);
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
}

/**
 * Whether an address holds a key. A path is made of names and ids (`companyProfiles2024`, a sheet's id), so each part of
 * it is judged by itself and only a key's own shape (`sk_live_…`) counts, whatever word stands beside it. In a query
 * value or a header, what stands beside it counts too.
 */
function holdsKey(path: string, rest: string): boolean {
  const shaped = (text: string) => findSecrets(text).some((x) => x.certain);
  return shaped(path) || new URL(path).pathname.split("/").some((part) => shaped(decodeURIComponent(part))) || secretKinds(rest).length > 0;
}

/**
 * An address as it is compared and shown, with these query fields added (null for a record's value) and these headers.
 * Null when it can't be vouched for.
 */
export function lookupAddress(given: string, more: readonly (readonly [string, string | null])[] = [], headers: readonly (readonly [string, string])[] = []): string | null {
  const parts = HEADERS.exec(given.trim());
  if (!parts) return null;
  const text = parts[1]!;
  const [base = "", query, ...rest] = text.split("?");
  if (!WRITTEN.test(text) || rest.length || /[{}]/.test(base)) return null;
  try {
    const url = new URL(base);
    if (url.username || url.password || !/^[^.]+(?:\.[^.]+)+$/.test(url.hostname) || isPrivateHost(url.hostname)) return null;
    const own = (query ? query.split("&") : []).map((pair): [string, string | null] => {
      const at = pair.indexOf("=");
      const [name, value] = at < 0 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1)];
      return [decodeURIComponent(name), value === ROW ? null : decodeURIComponent(value)];
    });
    const byName = ([a]: readonly [string, unknown], [b]: readonly [string, unknown]) => (a < b ? -1 : a > b ? 1 : 0);
    const fields = [...own, ...more].sort(byName);
    // Two of one name: which of them a server takes is its own business.
    if (fields.some(([name, value], i) => !name || asksOtherwise(name) || namesSecret(name) || /[{}]/.test(name + (value ?? "")) || fields[i + 1]?.[0] === name)) return null;
    const written = [...parts[2]!.matchAll(new RegExp(HEADER, "g"))].map((m) => [m[1]!, m[2]!] as const);
    const sent = [...written, ...headers].map(([name, value]) => [name.toLowerCase(), value.trim()] as const).sort(byName);
    const head = sent.map(([name, value]) => ` [${name}: ${value}]`);
    // Written out again and read back, so nothing in one can end its brackets.
    if (sent.some(([name], i) => asksOtherwise(name) || namesSecret(name) || sent[i + 1]?.[0] === name) || head.some((x) => new RegExp(`^ ${HEADER.source}$`).exec(x) === null)) return null;
    const address = `${url.origin}${url.pathname}${fields.length ? `?${fields.map(([name, value]) => `${encodeURIComponent(name)}=${value === null ? ROW : encodeURIComponent(value)}`).join("&")}` : ""}${head.join("")}`;
    // One that holds a key would put it in a record, a command and a message.
    const path = `${url.origin}${url.pathname}`;
    return address.length <= LONGEST && !holdsKey(path, address.slice(path.length)) && !mayHoldKey(url.hostname, url.pathname, fields) ? address : null;
  } catch {
    return null; // not an address, or not written as one
  }
}

/** Whether an id names a web address rather than a function or an agent. */
export const isAddress = (id: string): boolean => /^https:\/\//i.test(id);

/** What a person vouches for about an address, to go after "that": what it may do, what leaves the client's records, what else is sent and where it may go on to. */
export function vouchForAddress(id: string): string {
  const [address = "", ...rest] = id.split(" [");
  const [base = "", query = ""] = address.split("?");
  const host = new URL(base).host;
  const rows = query.split("&").flatMap((x) => (x.endsWith(`=${ROW}`) ? [`\`${decodeURIComponent(x.slice(0, -ROW.length - 1))}\``] : []));
  const headers = rest.map((x) => `\`${x.replace(/\]$/, "")}\``);
  return [
    `asking for ${address} only looks something up and changes nothing there`,
    rows.length ? `Each record's ${rows.join(" and ")} ${rows.length === 1 ? "is" : "are"} sent to ${host}` : `No value from a record is sent to ${host}`,
    headers.length ? `The same ${headers.length === 1 ? "header goes" : "headers go"} with every request: ${headers.join(", ")}` : "No header is set on the request",
    "If the address answers with a redirect, the step may follow it to another one",
  ].join(". ");
}

/** The addresses a plan says it only looks something up at: `GET https://… [header: value]`. */
export const plannedLookups = (plan: string): string[] =>
  [...new Set([...plan.matchAll(/(?<![A-Za-z])GET\s+`?(https:\/\/[^\s`|)"'<>]+)((?:[ \t]+\[[A-Za-z0-9-]+:[ \t]*[^\][`|\n]+\](?!\())*)/g)].flatMap((m) => lookupAddress(m[1]!.replace(/[.,;:]+$/, "") + m[2]!) ?? []))];
