/**
 * `gw idea`: a person types or pastes anything straight after a client call, and the play starts for the right client
 * with exactly their words, or one sentence says what to type instead (ORCHID-757). gw never rewrites the idea and
 * never runs a corrected command by itself.
 */
import { fstatSync } from "node:fs";
import { join, relative } from "node:path";
import { offerSheetOnce } from "../core/client-sheet.ts";
import { clientNames, clientsInWords, type Factory, FactoryError, findClient, listClients, loadClient, nameKey, nearestClients, NotFoundError, resolveClient } from "../core/factory.ts";
import { assertHeld, moveHeld } from "../core/engine.ts";
import { nowIso } from "../core/fsutil.ts";
import { heldPlay, heldStep, refuseWhileMoving, waysOn } from "../core/hold.ts";
import { checkIdea, createPlay, listPlays, loadPlay, playDir, type PlayRef, refString } from "../core/play.ts";
import { listed, printable } from "../core/printable.ts";
import { clientReadiness, readinessWarning } from "../core/readiness.ts";
import { findSecrets, whatAndWhere, NOT_A_SECRET, refuseSecrets, refuseSplitSecret, shownBack } from "../core/secrets.ts";
import type { Asker } from "../herdr/interactive.ts";
import { type Parsed, UsageError } from "./args.ts";
import { carryOn, type Io } from "./drive.ts";
import { dim, green, termWidth, truncate, yellow } from "./format.ts";
import { gwCommand, ideaCommandLine } from "./shell.ts";
import { ttyAsker } from "./tty.ts";
import { playLine } from "./views.ts";

const ASK = '"<raw idea>"';

/** How many words an idea shows as before the confirmation points at the file instead. */
const SHOWN_WIDTHS = 2;

/** The `gw idea` command. `opts.asker` is the person at the keyboard; without a terminal nothing is asked. */
export async function ideaCommand(f: Factory, p: Parsed, io: Io, opts: { noRun?: boolean; detach?: boolean; id?: string; from?: PlayRef; asker?: () => Asker } = {}): Promise<number> {
  if (opts.from) return moveCommand(f, p, io, opts.from, opts);
  const [first] = p.positional;
  const named = first ? findClient(f, first) : null;
  let notASecret = p.bool("not-a-secret");
  const id = p.str("id");
  const flags = [...(id ? ['--id "<the same id>"'] : []), ...(["no-run", "detach", "json"] as const).filter((x) => p.bool(x)).map((x) => `--${x}`)];
  const goOn = `gw idea ${named ?? "<client>"} -${flags.map((x) => ` ${x}`).join("")} ${NOT_A_SECRET}`;
  const atTerminal = !io.json && process.stdin.isTTY === true && process.stdout.isTTY === true;
  // Before anything else: an error below may show the idea back in the command to run.
  if (!named || !atTerminal) refuseSecrets(p.positional.join(" "), "This idea", { notASecret, goOn });
  // "password is" as the idea and the password as its --id, typed in either order.
  if (id) for (const args of [[...p.positional, id], [id, ...p.positional]]) refuseSplitSecret(args, [p.positional.join(" "), id], { notASecret, goOn });

  const piped = stdinIsPiped();
  if (!first) throw new UsageError(`Name the client, then the idea.\nnext: gw idea ${onlyClient(f) ?? "<client>"} ${piped ? "-" : ASK}`);
  if (!named) throw wrongClient(f, p.positional, piped && p.positional.length === 1);
  const typed = p.text();
  // Only a `-` reads stdin. In a loop over a file, an empty idea must not take the lines of the clients after it.
  if (piped && p.positional.length === 1) throw new UsageError(`Something is piped in, but gw reads the idea from there only when a - stands where the idea goes.\nnext: gw idea ${named} -`);
  if (!typed) throw new UsageError(`What should the play do for ${named}? Put the idea in quotes, or run gw idea ${named} - and paste it.\nnext: gw idea ${named} ${ASK}`);
  const fromStdin = typed === "-";
  const idea = fromStdin ? await readStdin(named) : typed;

  // The client the idea names, when it isn't the one the command names: only the person knows which is right.
  let client = named;
  const others = otherClientsNamed(f, named, idea);
  let asked = false;
  if (atTerminal) {
    const secrets = notASecret ? [] : findSecrets(idea);
    const doubt = secrets.length > 0 && !secrets.some((x) => x.certain);
    if (!doubt) checkIdea(idea, named, { notASecret });
    if (doubt || others.length) {
      const asker = (opts.asker ?? ttyAsker)();
      try {
        if (doubt) {
          console.log(`This idea looks like it holds ${whatAndWhere(secrets)}. Everything in an idea reaches the agents, and git if you commit the play.`);
          // "ok" and "k" can be said to the sentence above; only a yes answers this.
          if (!/^\s*y(es)?\s*$/i.test((await asker.question("Is it safe to save as it is? [y/N] › ")) ?? "")) {
            io.print("Nothing was saved. Take it out and send the rest again; connect the tool in Clay instead, because agents never need its login.");
            return 1;
          }
          notASecret = true;
        }
        if (others.length) {
          const picked = await whichClient(asker, named, others);
          if (!picked) {
            io.print("Nothing was started.");
            return 1;
          }
          client = picked;
          asked = true;
        }
      } finally {
        asker.close();
      }
    }
  }
  refuseSecrets(idea, "This idea", { notASecret, goOn });

  const twin = sameIdea(f, client, idea);
  const t0 = nowIso();
  // Nobody was there to say which client it is for, so it waits: the words are safe, and nothing runs for the wrong one.
  const play = createPlay(f, client, idea, { id: opts.id, notASecret, namesClients: asked ? [] : others });
  const ref = refString(play);
  const undo = (why: string) => `gw stop ${ref} --force --comment "${why}"`;
  const notes: string[] = [];
  if (clientNames(f, client).some((n) => nameKey(n) === nameKey(idea))) notes.push(`That is only the client's name, so the play has nothing to build. Undo: ${undo("started without an idea")}`);
  if (twin) notes.push(`${twin} already has this exact idea. Undo: ${undo(`repeat of ${twin}`)}`);
  if (!fromStdin && LOST_DOLLARS.test(idea)) notes.push(`The shell may have dropped part of a dollar amount. If so: ${undo("the shell changed the idea")}, then put the idea in single quotes`);
  const settle = others.length && !asked ? heldPlay(f, play) : null;
  if (settle) notes.unshift(`The idea names ${listed(others.map((o) => o.name), "and")}, ${others.length === 1 ? "another client" : "other clients"} here, so it is saved and not started. ${waysOn(settle)}`);

  const notOnboarded = readinessWarning(f, client);
  const lines = [`${green("✓")} Created ${refString(play)}`, ...savedIdea(f, play, idea), ...notes.map((n) => yellow(`! ${n}`)), ...notOnboardedLines(f, client, notOnboarded)];
  // A client set up before the sheet existed hears about it once, and the play goes on either way.
  if (!io.json && !notOnboarded && offerSheetOnce(f, client)) lines.push(dim(`New: one page of everything Greenware knows about ${client}, to approve once: gw client sheet ${client}`));
  const warnings = [...(notOnboarded ? [notOnboarded] : []), ...notes];
  const extra = { idea, ...(warnings.length ? { warnings } : {}), ...(settle ? { held: { clients: settle.clients, run: settle.run, move: settle.move } } : {}) };
  if (!settle) return carryOn(f, io, { command: "idea", ref: play, created: true, t0, extra }, { noRun: opts.noRun, detach: opts.detach, herdrOpen: true, lines });
  // An agent does what `next` says, so there it asks the person first instead of running the play.
  const asks: Io = { ...io, emit: (o) => io.emit({ ...(o as object), next: heldStep(f, play) }) };
  return carryOn(f, asks, { command: "idea", ref: play, created: true, t0, extra, text: (x) => [playLine(x)] }, { noRun: true, lines });
}

/** `gw idea globex --from acme/p-01`: the words of a held play start for the client a person names, and it stops. */
async function moveCommand(f: Factory, p: Parsed, io: Io, from: PlayRef, opts: { noRun?: boolean; detach?: boolean; id?: string; asker?: () => Asker }): Promise<number> {
  const move = `--from ${refString(from)}`;
  const [first, ...words] = p.positional;
  const typed = first === undefined ? null : findClient(f, first);
  if (words.length) throw new UsageError(`--from takes the play's own words, so leave the idea out.\nnext: gw idea ${typed ? `${typed} ` : ""}${move}`);
  assertHeld(f, loadPlay(f, from));
  const client = first === undefined ? await targetClient(f, from, io, opts.asker ?? ttyAsker) : clientArg(f, first, ["idea", first, "--from", refString(from)]);
  if (!client) {
    io.print("Nothing was started.");
    return 1;
  }
  const t0 = nowIso();
  const play = moveHeld(f, from, client, { id: opts.id });
  const notOnboarded = readinessWarning(f, client);
  const lines = [`${green("✓")} Created ${refString(play)} from ${refString(from)}, which is stopped`, ...savedIdea(f, play, play.idea), ...notOnboardedLines(f, client, notOnboarded)];
  const extra = { idea: play.idea, movedFrom: refString(from), ...(notOnboarded ? { warnings: [notOnboarded] } : {}) };
  return carryOn(f, io, { command: "idea", ref: play, created: true, t0, extra }, { noRun: opts.noRun, detach: opts.detach, herdrOpen: true, lines });
}

/** Which of the clients a held play's idea names it is for. Asked at a terminal; elsewhere refused with one command for each. */
async function targetClient(f: Factory, from: PlayRef, io: Io, asker: () => Asker): Promise<string | null> {
  const play = loadPlay(f, from);
  refuseWhileMoving(f, play);
  const { ref, clients } = heldPlay(f, play);
  const all = clients.length ? clients : listClients(f).filter((id) => id !== from.client);
  if (io.json || process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    const each = all.slice(0, 10).map((id) => `gw idea ${id} --from ${ref}`);
    throw new UsageError(`Name the client the idea is for: ${all.length ? clientsInWords(all) : "there is no other one yet"}.\nnext: ${each.join("\n  or: ") || "gw client add <id> --domain <company.com>"}`);
  }
  const r = asker();
  try {
    for (;;) {
      const answer = (await r.question(`Which client is the play for: ${clientsInWords(all)}? (blank = leave it waiting) › `))?.trim();
      if (!answer) return null;
      const id = findClient(f, answer);
      if (id) return id;
      console.log(`That isn't a client here. Type ${listed(all, "or")}.`);
    }
  } finally {
    r.close();
  }
}

/** The full warning stays in --json; a person gets the gist, what's missing, and where the detail is. */
function notOnboardedLines(f: Factory, client: string, warning: string | null): string[] {
  if (!warning) return [];
  const todo = clientReadiness(f, client).items.filter((i) => i.required && i.state !== "done").map((i) => i.title);
  return [
    yellow(`! ${client} isn't onboarded: its plays won't know who not to contact`),
    dim(`  missing: ${truncate(todo.join(", "), termWidth() - 11)}`),
    dim(`  gw client status ${client} lists what to do`),
  ];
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
function otherClientsNamed(f: Factory, client: string | null, idea: string): NamedClient[] {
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

/** Which client the idea is for: Enter keeps the one typed, an id picks another. Null at the end of input. */
async function whichClient(asker: Asker, named: string, others: NamedClient[]): Promise<string | null> {
  const ids = [named, ...others.map((o) => o.id)];
  console.log(`This idea names ${listed([...new Set(others.map((o) => o.name))], "and")}, ${others.length === 1 ? "another client" : "other clients"} here.`);
  for (;;) {
    const answer = await asker.question(`Which client is the play for: ${ids.join(" or ")}? [${named}] › `);
    if (answer === null) {
      console.log("");
      return null;
    }
    const pick = nameKey(answer);
    if (!pick) return named;
    const hits = ids.filter((id) => nameKey(id) === pick);
    if (!hits.length) hits.push(...others.filter((o) => nameKey(o.name) === pick).map((o) => o.id));
    if (hits.length === 1) return hits[0]!;
    console.log(`Type ${ids.join(" or ")}, or press Enter for ${named}.`);
  }
}

/** The clients the words start with, and the words after: "acme: …", "for acme …", "Globex Corp - …". Several when they share the name. */
function clientInFront(f: Factory, words: string): { clients: string[]; idea: string } | null {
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
  const shown = shownBack(first);
  const rest = others.join(" ").trim();
  const ask = (client: string, idea: string) => (idea === "-" || (!idea && piped) ? `gw idea ${client} -` : idea ? ideaCommandLine(client, idea) : `gw idea ${client} ${ASK}`);
  if (!ids.length) return new NotFoundError(`There are no clients yet, so there is nowhere to start a play.\nnext: gw client add <id> --domain <company.com>`);

  // gw idea "acme: lookalikes off closed won", gw idea for acme lookalikes …: the client is in there, in front.
  const front = clientInFront(f, words.join(" ").trim());
  if (front) {
    const [one, ...more] = front.clients;
    const which = more.length ? ` ${listed(front.clients, "and")} share that name, so use the id.` : "";
    return new NotFoundError(`The client goes first, ${/\s/.test(first.trim()) ? "outside the quotes" : "by itself"}.${which}\nnext: ${ask(more.length ? "<client>" : one!, front.idea)}`);
  }
  const near = nearestClients(f, first);
  if (near.length) return new NotFoundError(`Unknown client "${shown}". Did you mean ${listed(near, "or")}?\nnext: ${ask(near.length === 1 ? near[0]! : "<client>", rest)}`);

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
  const [near, ...more] = nearestClients(f, typed);
  const at = argv.indexOf(typed);
  if (!near || more.length || at < 0) return resolveClient(f, typed);
  throw new NotFoundError(`Unknown client "${shownBack(typed)}". Did you mean ${near}?\nnext: ${gwCommand([...argv.slice(0, at), near, ...argv.slice(at + 1)])}`);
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
