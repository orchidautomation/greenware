/**
 * Which clients an idea names, and which one a person says it is for (ORCHID-757). The command line, the Herdr popup and
 * the board all ask here, so the same words start a play for the same client everywhere.
 */
import { clientNames, type Factory, listClients, nameKey } from "./factory.ts";
import { listed, printable } from "./printable.ts";

const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface NamedClient {
  id: string;
  /** The name as the idea writes it. */
  name: string;
}

/** Every name of every client, the longest first, so "Initech EU" is found before the "Initech" inside it. */
const everyName = (f: Factory) =>
  listClients(f)
    .flatMap((id) => clientNames(f, id).map((name) => ({ id, name })))
    .sort((a, b) => nameKey(b.name).length - nameKey(a.name).length);

/** `name` as a pattern: a space, a dash and an underscore match one another. */
const spelled = (name: string) => name.normalize("NFKC").split(/[\s_\p{Pd}]+/u).filter(Boolean).map(escaped).join("[\\s_\\p{Pd}]{1,3}");

/**
 * The factory's other clients that `idea` mentions by name, id or domain, as whole words. The longest name is taken out
 * first, whoever has it, so an idea about "Acme EU" doesn't also name acme. Clients that share a name are all named by
 * it, except that the one the command names has the first claim. A name of three letters or fewer must match its case:
 * a client called AE isn't in "routed to aes". With no client, every one the idea names.
 */
export function otherClientsNamed(f: Factory, client: string | null, idea: string): NamedClient[] {
  let text = printable(idea.normalize("NFKC"));
  const names = everyName(f);
  const found = new Map<string, NamedClient>();
  for (const { name } of names) {
    const pattern = spelled(name);
    if (!pattern) continue;
    const word = new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, name.length > 3 ? "giu" : "gu");
    const written = text.match(word)?.[0];
    if (!written) continue;
    text = text.replace(word, " · ");
    const theirs = names.filter((n) => nameKey(n.name) === nameKey(name)).map((n) => n.id);
    if (client && theirs.includes(client)) continue;
    for (const id of theirs) if (!found.has(id)) found.set(id, { id, name: written });
  }
  return [...found.values()];
}

/** "This idea names Globex, another client here." */
export const namesOthers = (others: readonly NamedClient[]): string =>
  `This idea names ${listed([...new Set(others.map((o) => o.name))], "and")}, ${others.length === 1 ? "another client" : "other clients"} here.`;

export const askWhich = (named: string, others: readonly NamedClient[]): string => `Which client is the play for: ${[named, ...others.map((o) => o.id)].join(" or ")}?`;

/** The client a person's reply picks: nothing typed keeps `named`, an id or a name picks another. Null when it is neither. */
export function pickedClient(reply: string, named: string, others: readonly NamedClient[]): string | null {
  const ids = [named, ...others.map((o) => o.id)];
  const pick = nameKey(reply);
  if (!pick) return named;
  const hits = ids.filter((id) => nameKey(id) === pick);
  if (!hits.length) hits.push(...others.filter((o) => nameKey(o.name) === pick).map((o) => o.id));
  return hits.length === 1 ? hits[0]! : null;
}

/** What to type when a reply picked none of them. */
export const pickOne = (named: string, others: readonly NamedClient[]): string => `Type ${[named, ...others.map((o) => o.id)].join(" or ")}, or press Enter for ${named}.`;

/** Asks which client the idea is for, until the reply names one. Null at the end of input. */
export async function whichClient(ask: (question: string) => Promise<string | null>, say: (line: string) => void, named: string, others: readonly NamedClient[]): Promise<string | null> {
  say(namesOthers(others));
  for (;;) {
    const answer = await ask(`${askWhich(named, others)} [${named}] › `);
    if (answer === null) {
      say("");
      return null;
    }
    const id = pickedClient(answer, named, others);
    if (id) return id;
    say(pickOne(named, others));
  }
}

/** The clients the words start with, and the words after: "acme: …", "for acme …", "Globex Corp - …". Several when they share the name. */
export function clientInFront(f: Factory, words: string): { clients: string[]; idea: string } | null {
  const names = everyName(f);
  for (const { name } of names) {
    const pattern = spelled(name);
    const front = pattern && words.match(new RegExp(`^(?:for\\s+)?${pattern}(?:\\s*[:,;]\\s*|\\s+\\p{Pd}\\s+|\\s+|$)`, "iu"))?.[0];
    if (!front) continue;
    const idea = words.slice(front.length);
    // "Initech EU: …" with only initech here is about a client that isn't, not an idea that starts with "EU:".
    if (/[^:,;]\s+$/.test(front) && !/\p{Pd}\s+$/u.test(front) && /^[\p{L}\p{N}]+(?:\s[\p{L}\p{N}]+)?\s*:/u.test(idea)) return null;
    return { clients: [...new Set(names.filter((n) => nameKey(n.name) === nameKey(name)).map((n) => n.id))], idea };
  }
  return null;
}
