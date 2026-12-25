import { mayHoldKey } from "./http-step.ts";
import { secretKinds } from "./secrets.ts";

/**
 * The web address a step only looks something up at (ORCHID-739), as a person vouches for it: `https://host/path`, with
 * every query field a step sends to it. `{row}` stands for a value that comes from a record:
 *
 *   https://api.example.com/v1/company?domain={row}&format=json
 *
 * One address is written one way, so what the plan says, what the person read and what the draft holds can be compared.
 * Everything that decides what a GET does has to be in it or be refused: a query field nobody saw could be the one that
 * deletes. What can't be written this way is no address, and stays a step Greenware can't judge.
 */

/** A value a record brings. */
const ROW = "{row}";
const LONGEST = 300;
/** Nothing here can end a quote, start a template or a shell command, or hide in a line. */
const WRITTEN = /^https:\/\/[A-Za-z0-9._~:/?@&*,;=%{}-]+$/i;
/** A field that asks a server to treat a GET as something else. */
export const asksOtherwise = (name: string): boolean => /method|override/i.test(name);

/** An address as it is compared and shown, with these query fields added (null for a record's value); null when it can't be vouched for. */
export function lookupAddress(given: string, more: readonly (readonly [string, string | null])[] = []): string | null {
  const text = given.trim();
  const [base = "", query, ...rest] = text.split("?");
  if (!WRITTEN.test(text) || rest.length || /[{}]/.test(base)) return null;
  try {
    const url = new URL(base);
    if (url.username || url.password || !/^[^.]+(?:\.[^.]+)+$/.test(url.hostname)) return null;
    const own = (query ? query.split("&") : []).map((pair): [string, string | null] => {
      const at = pair.indexOf("=");
      const [name, value] = at < 0 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1)];
      return [decodeURIComponent(name), value === ROW ? null : decodeURIComponent(value)];
    });
    const fields = [...own, ...more].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    // Two of one name: which of them a server takes is its own business.
    if (fields.some(([name, value], i) => !name || asksOtherwise(name) || /[{}]/.test(name + (value ?? "")) || fields[i + 1]?.[0] === name)) return null;
    const address = `${url.origin}${url.pathname}${fields.length ? `?${fields.map(([name, value]) => `${encodeURIComponent(name)}=${value === null ? ROW : encodeURIComponent(value)}`).join("&")}` : ""}`;
    // One that holds a key would put it in a record, a command and a message.
    return address.length <= LONGEST && !secretKinds(address).length && !mayHoldKey(url.hostname, url.pathname, fields) ? address : null;
  } catch {
    return null; // not an address, or not written as one
  }
}

/** Whether an id names a web address rather than a function or an agent. */
export const isAddress = (id: string): boolean => /^https:\/\//i.test(id);

/** The addresses a plan says it only looks something up at: `GET https://…`. */
export const plannedLookups = (plan: string): string[] =>
  [...new Set([...plan.matchAll(/(?<![A-Za-z])GET\s+`?(https:\/\/[^\s`|)"'<>]+)/g)].flatMap((m) => lookupAddress(m[1]!.replace(/[.,;:]+$/, "")) ?? []))];
