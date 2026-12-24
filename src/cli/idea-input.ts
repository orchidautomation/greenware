/**
 * `gw idea`: a person types or pastes anything straight after a client call, and the play starts for the right client
 * with exactly their words, or one sentence says what to type instead (ORCHID-757). gw never rewrites the idea and
 * never runs a corrected command by itself.
 */
import { fstatSync } from "node:fs";
import { join, relative } from "node:path";
import { clientNames, clientsInWords, type Factory, FactoryError, findClient, listClients, loadClient, nearestClient, NotFoundError, resolveClient } from "../core/factory.ts";
import { nowIso } from "../core/fsutil.ts";
import { checkIdea, createPlay, listPlays, playDir, type PlayRef, refString } from "../core/play.ts";
import { printable } from "../core/printable.ts";
import { clientReadiness, readinessWarning } from "../core/readiness.ts";
import { refuseSecrets } from "../core/secrets.ts";
import type { Asker } from "../herdr/interactive.ts";
import { type Parsed, UsageError } from "./args.ts";
import { carryOn, type Io } from "./drive.ts";
import { dim, green, termWidth, truncate, yellow } from "./format.ts";
import { gwCommand, ideaCommandLine } from "./shell.ts";
import { ttyAsker } from "./tty.ts";

const ASK = '"<raw idea>"';

/** How many words an idea shows as before the confirmation points at the file instead. */
const SHOWN_WIDTHS = 2;

/** The `gw idea` command. `opts.asker` is the person at the keyboard; without a terminal nothing is asked. */
export async function ideaCommand(f: Factory, p: Parsed, io: Io, opts: { noRun?: boolean; detach?: boolean; id?: string; asker?: () => Asker } = {}): Promise<number> {
  const [first] = p.positional;
  const typed = p.text();
  // Before anything else: an error below may show the idea back in the command to run.
  refuseSecrets(p.positional.join(" "), "This idea");
  const piped = stdinIsPiped();
  if (!first) throw new UsageError(`Name the client, then the idea.\nnext: gw idea ${onlyClient(f) ?? "<client>"} ${piped ? "-" : ASK}`);
  const named = findClient(f, first);
  if (!named) throw wrongClient(f, p.positional, piped);
  const fromStdin = typed === "-" || (!typed && piped);
  if (!typed && !fromStdin) throw new UsageError(`What should the play do for ${named}? Put the idea in quotes, or run gw idea ${named} - and paste it.\nnext: gw idea ${named} ${ASK}`);
  const idea = fromStdin ? await readStdin(named) : typed;
  checkIdea(idea, named);

  // The client the idea names, when it isn't the one the command names: only the person knows which is right.
  let client = named;
  const others = otherClientsNamed(f, named, idea);
  let asked = false;
  if (others.length && !io.json && !fromStdin && process.stdin.isTTY && process.stdout.isTTY) {
    const asker = (opts.asker ?? ttyAsker)();
    try {
      const picked = await whichClient(asker, named, others);
      if (!picked) {
        io.print("Nothing was started.");
        return 1;
      }
      client = picked;
      asked = true;
    } finally {
      asker.close();
    }
  }

  const twin = sameIdea(f, client, idea);
  const t0 = nowIso();
  const play = createPlay(f, client, idea, { id: opts.id });
  const undo = (why: string) => `gw stop ${refString(play)} --force --comment "${why}"`;
  const notes: string[] = [];
  if (clientNames(f, client).some((n) => same(n, idea))) notes.push(`That is only the client's name, so the play has nothing to build. Undo: ${undo("started without an idea")}`);
  if (twin) notes.push(`${twin} already has this exact idea. Undo: ${undo(`repeat of ${twin}`)}`);
  if (others.length && !asked) {
    const [other] = others;
    notes.push(`The idea names ${other!.name}, another client here. If it is for ${other!.id}, undo this one: ${undo(`meant for ${other!.id}`)}`);
  }
  if (!fromStdin && LOST_DOLLARS.test(idea)) notes.push(`The shell may have dropped part of a dollar amount. If so: ${undo("the shell changed the idea")}, then put the idea in single quotes`);

  const notOnboarded = readinessWarning(f, client);
  const lines = [`${green("✓")} Created ${refString(play)}`, ...savedIdea(f, play, idea), ...notes.map((n) => yellow(`! ${n}`))];
  if (notOnboarded) {
    // The full warning stays in --json; a person gets the gist, what's missing, and where the detail is.
    const todo = clientReadiness(f, client).items.filter((i) => i.required && i.state !== "done").map((i) => i.title);
    lines.push(
      yellow(`! ${client} isn't onboarded: its plays won't know who not to contact`),
      dim(`  missing: ${truncate(todo.join(", "), termWidth() - 11)}`),
      dim(`  gw client status ${client} lists what to do`),
    );
  }
  const warnings = [...(notOnboarded ? [notOnboarded] : []), ...notes];
  return carryOn(f, io, { command: "idea", ref: play, created: true, t0, extra: { idea, ...(warnings.length ? { warnings } : {}) } }, { noRun: opts.noRun, detach: opts.detach, herdrOpen: true, lines });
}

/** The saved idea, read back: whole when it is short, else its start and the file that has every word. */
function savedIdea(f: Factory, ref: PlayRef, idea: string): string[] {
  const flat = printable(idea);
  const room = termWidth() * SHOWN_WIDTHS - 8;
  const shown = truncate(flat, room);
  if (shown === idea.trim()) return [dim("  idea: ") + shown];
  const path = join(playDir(f, ref), "idea.md");
  const near = relative(process.cwd(), path);
  return [dim("  idea: ") + shown, dim(`  all of it: ${near.startsWith("..") ? path : near}`)];
}

/** What is left of "$50M", "$100k" or "$5,000" once a shell has read $5 or $1 as an empty argument. */
const LOST_DOLLARS = /(?:^|[\s(>~-])0+(?:,\d{3}|[kmb]\b|\s?(?:million|billion|thousand)\b)/i;

const same = (a: string, b: string) => printable(a).toLowerCase() === printable(b).toLowerCase();

/** A play of this client that was started from the same words and is still on the board, or null. */
function sameIdea(f: Factory, client: string, idea: string): string | null {
  const twin = listPlays(f, client).find((x) => x.status !== "stopped" && x.status !== "retired" && same(x.idea, idea));
  return twin ? refString(twin) : null;
}

interface NamedClient {
  id: string;
  /** The name as the idea writes it. */
  name: string;
}

/**
 * The factory's other clients that `idea` mentions by name, id or domain, as whole words. The client's own names are
 * taken out first, so acme-eu's idea about "Acme EU" doesn't also name acme. A name of three letters or fewer must
 * match its case: a client called AE isn't in "routed to aes". With no client, every one the idea names.
 */
function otherClientsNamed(f: Factory, client: string | null, idea: string): NamedClient[] {
  let text = printable(idea);
  const take = (name: string): string | undefined => {
    const word = new RegExp(`(?<![\\p{L}\\p{N}])${escaped(name)}(?![\\p{L}\\p{N}])`, name.length > 3 ? "giu" : "gu");
    const written = text.match(word)?.[0];
    text = text.replace(word, " · ");
    return written;
  };
  if (client) for (const name of clientNames(f, client)) take(name);
  const rest = listClients(f)
    .filter((id) => id !== client)
    .flatMap((id) => clientNames(f, id).map((name) => ({ id, name })))
    .sort((a, b) => b.name.length - a.name.length);
  const found = new Map<string, NamedClient>();
  for (const { id, name } of rest) {
    const written = take(name);
    if (written && !found.has(id)) found.set(id, { id, name: written });
  }
  return [...found.values()];
}

/** Which client the idea is for: Enter keeps the one typed, an id picks another. Null at the end of input. */
async function whichClient(asker: Asker, named: string, others: NamedClient[]): Promise<string | null> {
  const ids = [named, ...others.map((o) => o.id)];
  console.log(`This idea names ${others.map((o) => o.name).join(" and ")}, ${others.length === 1 ? "another client" : "other clients"} here.`);
  for (;;) {
    const answer = await asker.question(`Which client is the play for: ${ids.join(" or ")}? [${named}] › `);
    if (answer === null) {
      console.log("");
      return null;
    }
    const pick = answer.trim().toLowerCase();
    if (!pick) return named;
    const hit = ids.find((id) => id === pick) ?? others.find((o) => o.name.toLowerCase() === pick)?.id;
    if (hit) return hit;
    console.log(`Type ${ids.join(" or ")}, or press Enter for ${named}.`);
  }
}

/** The client the words start with, and the words after it: "acme: …", "for acme …", "Globex Corp - …". */
function clientInFront(f: Factory, words: string): { client: string; idea: string } | null {
  const names = listClients(f)
    .flatMap((id) => clientNames(f, id).map((name) => ({ id, name })))
    .sort((a, b) => b.name.length - a.name.length);
  for (const { id, name } of names) {
    const front = words.match(new RegExp(`^(?:for\\s+)?${escaped(name)}(?:\\s*[:,;]\\s*|\\s+[–—-]\\s+|\\s+|$)`, "iu"))?.[0];
    if (front) return { client: id, idea: words.slice(front.length) };
  }
  return null;
}

const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function onlyClient(f: Factory): string | null {
  const ids = listClients(f);
  return ids.length === 1 ? ids[0]! : null;
}

/**
 * The first word names no client: a typo, a client that isn't here yet, or the idea itself with the client left out.
 * Says which, with the whole corrected command; creating a client comes last, because it is seldom what was meant.
 */
function wrongClient(f: Factory, words: string[], piped: boolean): FactoryError {
  const ids = listClients(f);
  const [first = "", ...others] = words;
  const shown = printable(first);
  const rest = others.join(" ").trim();
  const ask = (client: string, idea: string) => (idea === "-" || (!idea && piped) ? `gw idea ${client} -` : idea ? ideaCommandLine(client, idea) : `gw idea ${client} ${ASK}`);
  if (!ids.length) return new NotFoundError(`There are no clients yet, so there is nowhere to start a play.\nnext: gw client add <id> --domain <company.com>`);

  // gw idea "acme: lookalikes off closed won", gw idea for acme lookalikes …: the client is in there, in front.
  const front = clientInFront(f, words.join(" ").trim());
  if (front) return new NotFoundError(`The client goes first, ${/\s/.test(first.trim()) ? "outside the quotes" : "by itself"}.\nnext: ${ask(front.client, front.idea)}`);
  const near = nearestClient(f, first);
  if (near) return new NotFoundError(`Unknown client "${shown}". Did you mean ${near}?\nnext: ${ask(near, rest)}`);

  const only = ids.length === 1 ? ids[0]! : null;
  const clients = only ? `Your client is ${only}.` : `Your clients: ${clientsInWords(ids)}.`;
  // One word, then the idea in its own quotes (or from stdin): the word was meant as a client.
  const meantClient = !/\s/.test(first.trim()) && (rest === "-" || (!rest && piped) || (others.length === 1 && /\s/.test(rest)));
  const idea = meantClient ? rest : words.join(" ").trim();
  // Named further in, the words stay whole: only the person knows whether the name belongs to the idea.
  const inside = meantClient ? [] : otherClientsNamed(f, null, idea);
  const meant = only ?? (inside.length === 1 ? inside[0]!.id : "<client>");
  const add = meantClient && /^[a-z0-9-]+$/i.test(first) ? first.toLowerCase() : "<id>";
  return new NotFoundError(
    `${meantClient ? `Unknown client "${shown}".` : `Name the client before the idea; "${truncate(shown, 40)}" isn't one.`} ${clients}\nnext: ${ask(meant, idea)}\n  or, for a new client: gw client add ${add} --domain <company.com>`,
  );
}

/** The client a command names, in any letter case; else an error with the same command and the id it most likely meant. */
export function clientArg(f: Factory, typed: string, argv: readonly string[]): string;
export function clientArg(f: Factory, typed: string | undefined, argv: readonly string[]): string | undefined;
export function clientArg(f: Factory, typed: string | undefined, argv: readonly string[]): string | undefined {
  if (typed === undefined) return undefined;
  const id = findClient(f, typed);
  if (id) return loadClient(f, id).id;
  const near = nearestClient(f, typed);
  const at = argv.indexOf(typed);
  if (!near || at < 0) return resolveClient(f, typed);
  const end = argv.indexOf("#");
  throw new NotFoundError(`Unknown client "${printable(typed)}". Did you mean ${near}?\nnext: ${gwCommand([...argv.slice(0, at), near, ...argv.slice(at + 1, end < 0 ? undefined : end)])}`);
}

/** Something was piped or redirected in. A socket or an inherited terminal isn't: waiting on one could wait forever. */
function stdinIsPiped(): boolean {
  try {
    const s = fstatSync(0);
    return s.isFIFO() || s.isFile();
  } catch {
    return false;
  }
}

/** A terminal hands over at most this much of one line (macOS 1024 bytes, Linux 4096) and drops the rest without a word. */
const TTY_LINE = process.platform === "darwin" ? 1023 : 4095;

/** The idea from stdin, exactly: every byte of it, less the one line end that a heredoc or echo adds. */
async function readStdin(client: string): Promise<string> {
  const tty = process.stdin.isTTY === true;
  const hint = "Paste the idea, then press Enter and Ctrl-D.";
  if (tty) console.error(hint);
  const waiting = tty ? undefined : setTimeout(() => console.error("Reading the idea from stdin; it ends when the input does (Ctrl-C stops)."), 2_000);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await Bun.stdin.arrayBuffer());
  } finally {
    clearTimeout(waiting);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new FactoryError(`That input isn't plain text (UTF-8), so nothing was started. Copy the words themselves and paste them.\nnext: gw idea ${client} -`);
  }
  if (tty && text.split("\n").some((l) => Buffer.byteLength(l) >= TTY_LINE)) {
    throw new FactoryError(`The terminal cuts a line that long, so words may be missing and nothing was started. Save the idea in a file and read it from there.\nnext: gw idea ${client} - < idea.txt`);
  }
  return text.replace(/\r?\n$/, "");
}
