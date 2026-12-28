/** `gw client audience map`: what each audience a play needs is, for one client, and a person's yes to it (ORCHID-746). */
import { NONE, quoted } from "../core/audience-exclusions.ts";
import { acceptCommand, type AudienceMapInputs, audienceMapPart, fieldValues, INPUTS, loadAudienceMap, mapElsewhere, mapLost, OPT_OUTS_UNREAD } from "../core/audience-map.ts";
import { settledSays, unshownFields } from "../core/audience-opt-outs.ts";
import type { SheetFact } from "../core/client-facts.ts";
import { shellArg } from "../core/printable.ts";
import { type Factory, loadClient } from "../core/factory.ts";
import { UsageError } from "../core/fsutil.ts";
import type { AudienceMapExample } from "../core/schemas.ts";
import { behindSays, playsWithoutOptOuts } from "../core/review.ts";
import { loadStandards } from "../core/standards.ts";
import { SPECS } from "./args.ts";
import { showReading } from "./progress.ts";
import { bold, dim, green, nextCommand, termWidth, wrapHanging, yellow } from "./format.ts";

export interface AudienceMapArgs {
  accept: boolean;
  /** The code of the map that was read: `--accept` needs it. */
  expect?: string;
  /** A field to list every value of, instead of the map. */
  values?: string;
  refresh: boolean;
  json: boolean;
  /** Also the ids, dates and evidence, and each company on its own line. */
  details: boolean;
  /** `<entry>=<answer>`, as typed. */
  set: string[];
}

/** Whether this Greenware has `gw pause` (ORCHID-762). */
const PAUSES = Object.hasOwn(SPECS, "pause");

function corrections(set: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of set) {
    const m = /^\s*([^=\s]+)\s*=\s*(.+)$/s.exec(s);
    if (!m) throw new UsageError(`--set ${JSON.stringify(s)} must look like customers=audseg_abc, never_contact="none: <why>" or example.123="leave out: <why>"`);
    if (Object.hasOwn(out, m[1]!)) throw new UsageError(`--set names ${m[1]} twice: give it one answer`);
    out[m[1]!] = m[2]!.trim();
  }
  if (Object.hasOwn(out, "expect")) throw new UsageError("--expect is a flag of its own: --accept --expect <code>");
  return out;
}

const mark = (x: SheetFact) => (x.ask ? yellow("?") : x.state === "gap" ? yellow("!") : x.state === "confirmed" ? green("✓") : "•");

/** `lists`: for a line that says why values aren't shown, by how it starts, the command that lists them. */
function factLines(x: SheetFact, width: number, details: boolean, lists: Array<[line: string, command: string]> = []): string[] {
  const [first, ...lines] = x.says.split("\n");
  // A line of a block, by how deep it stands: a heading, then a field under it.
  const under = (l: string) => {
    const deep = l.startsWith("  ") ? 6 : 4;
    return [...wrapHanging(l.replace(/;$|^( {2}.*)\.$/, "$1"), width - deep, "  ").map((y) => `${" ".repeat(deep)}${y}`), ...lists.filter(([line]) => l.startsWith(line)).map(([, command]) => `      ${dim(command)}`)];
  };
  const hang = (text: string, paint: (s: string) => string = (s) => s) => wrapHanging(text, width - 4).map((l) => `    ${paint(l)}`);
  return [
    ...wrapHanging(first!, width - 2).map((l, i) => (i ? `  ${l}` : `${mark(x)} ${l}`)),
    ...lines.flatMap(under),
    ...(x.ask ? [...hang(x.ask.question, bold), ...hang(`${x.key}: ${x.ask.options.map((o) => (o === x.ask!.recommended ? `${o} (recommended)` : o)).join(" · ")}`)] : []),
    ...(details ? hang(`${x.key}: ${x.evidence}`, dim) : []),
  ];
}

/** The real companies as one line per side; `--details` has one line each. */
function companies(examples: readonly AudienceMapExample[]): SheetFact[] {
  return (["target", "leave_out"] as const).flatMap((side) => {
    const on = examples.filter((x) => (x.correction?.side ?? x.side) === side);
    if (!on.length) return [];
    const named = on.map((x) => (x.correction ? `${x.name} (you said: ${x.correction.reason})` : side === "target" ? x.name : `${x.name} (${x.why.split(", though")[0]})`));
    return [{ key: side, says: `Greenware would ${side === "target" ? "target" : "leave out"} ${named.join(", ")}.`, evidence: "", state: on.every((x) => x.confirmed) ? ("confirmed" as const) : ("proposed" as const), asOf: "" }];
  });
}

/**
 * The map in the order a terminal shows it. While every list and field is on it by name, those come first and the questions
 * last, right above the command that answers them: the end of a long page is what stays on the screen. A short one starts
 * with who opted out.
 */
function inOrder(facts: readonly SheetFact[]): SheetFact[] {
  const names = facts.filter((x) => /^never_contact\.(?:people|companies)$/.test(x.key));
  if (!names.length) return [...facts];
  // Who opted out is one question with the lines under it, and what nobody knows needs an answer too.
  const asks = (x: SheetFact) => /^never_contact(?:\.|$)/.test(x.key) || Boolean(x.ask) || x.state === "gap";
  const rest = facts.filter((x) => !names.includes(x));
  return [...names, ...rest.filter((x) => !asks(x)), ...rest.filter(asks)];
}

export async function audienceMapCommand(f: Factory, clientId: string, a: AudienceMapArgs, emit: (value: unknown) => void, inputs: AudienceMapInputs = INPUTS): Promise<number> {
  const client = loadClient(f, clientId);
  // On stderr: a real workspace takes a while, and --json stays one value.
  const part = audienceMapPart(inputs, { again: a.refresh, note: (line) => void process.stderr.write(`${process.stderr.isTTY ? "\r\x1b[2K" : ""}${line}\n`) });
  const said = corrections(a.set);
  if (a.set.length && !a.accept) throw new UsageError("--set corrects the map as you accept it: add --accept");
  if (a.expect !== undefined && !a.accept) throw new UsageError("--expect names the map you say yes to: add --accept");
  if (a.accept && a.refresh) throw new UsageError("--refresh reads a new map to look at first: run it without --accept, then accept what it shows");
  if (a.values !== undefined) {
    if (a.accept || a.refresh || a.set.length) throw new UsageError("--values only lists what one field holds: use it by itself");
    const x = fieldValues(f, clientId, a.values);
    if (a.json) emit({ client: clientId, ...x });
    else {
      const of = x.entityType === "people" ? "people" : "companies";
      console.log(bold(`"${x.name}": ${x.values.length.toLocaleString("en-US")} ${x.values.length === 1 ? "value" : "values"}. A number in brackets is how many ${of} have it.`));
      for (const v of x.values) console.log(`  ${quoted(String(v.value))} (${v.count.toLocaleString("en-US")})${v.looksLikeOptOut ? yellow("  looks like an opt-out") : ""}`);
      if (x.partly) console.log(yellow("! Clay gives no more than this, so the field may hold others."));
    }
    return 0;
  }
  const width = termWidth();
  const notes: string[] = [];
  let unread: string[] = [];
  if (a.accept) {
    const before = new Map(loadStandards(f, clientId).map((s) => [s.key, s.version]));
    const was = loadAudienceMap(f, clientId)?.optOuts;
    const redo = await showReading(`${clientId}'s Clay`, async () => part.accept(f, clientId, { ...said, ...(a.expect === undefined ? {} : { expect: a.expect }) }, process.env.USER ?? "human"));
    const changed = loadStandards(f, clientId).filter((s) => before.get(s.key) !== s.version).map((s) => s.key);
    const now = loadAudienceMap(f, clientId);
    const settled = settledSays(was, now?.optOuts, now?.entries ?? []);
    if (settled) notes.push(settled);
    if (changed.length) notes.push(`Added to the golden records of ${changed.join(", ")}: every later play is checked against them.`);
    if (redo.length) notes.push(`${redo.join(", ")} ${redo.length === 1 ? "waits" : "wait"} at Gate A with a plan written under older standards, so ${redo.length === 1 ? "it needs" : "they need"} planning again: ${redo.map((ref) => `gw reject ${ref} --gate A --to plan --comment "the client's standards changed"`).join(" && ")}`);
  } else if (a.refresh || !loadAudienceMap(f, clientId)) {
    const elsewhere = mapElsewhere(f, clientId);
    if (elsewhere) process.stderr.write(`${elsewhere.replace(/^t/, "T")}. Reading a new one.\n`);
    unread = await showReading(`${clientId}'s Clay`, () => part.collect(f, client));
  }
  const section = part.section(f, clientId);
  const map = loadAudienceMap(f, clientId);
  unread = unread.length ? unread : (map?.unread ?? []);
  // Whoever is left out since the last look, a play that is already sending doesn't know of.
  const behind = playsWithoutOptOuts(f, clientId);
  const waiting = (map?.examples ?? []).filter((x) => x.correction && !x.correction.filed);
  for (const key of new Set(waiting.map((x) => x.correction!.standard))) notes.push(`${waiting.filter((x) => x.correction!.standard === key).map((x) => x.name).join(", ")}: kept here until ${clientId} has the standard ${key}, whose golden records it belongs to.`);
  if (a.json) {
    emit({ client: clientId, ...(section ?? { id: part.id, facts: [] }), setAside: map?.setAside ?? [], unread, stillSending: behind.published, pastGateA: behind.pastGateA, refusedFilter: behind.refused, onlyTodaysValues: behind.today, savedAudienceGone: behind.others, cantTell: behind.cantTell });
    return section ? 0 : 1;
  }
  const say = (text: string, paint: (s: string) => string = (s) => s) => wrapHanging(text, width).forEach((l) => console.log(paint(l)));
  if (!section) {
    say(unread[0]?.startsWith("Clay can't be reached") ? `${unread[0]}, so ${clientId} has no audience map yet. Try again in a moment.` : `${clientId} has no audience map yet: Greenware couldn't read ${unread.join("; ")}`, yellow);
    console.log(nextCommand(`gw client login ${clientId}`));
    return 1;
  }
  const sayPlays = () => {
    for (const x of behindSays(behind)) say(x, yellow);
    if (PAUSES && behind.published.length) say("To stop a published one now:");
    if (PAUSES) for (const ref of behind.published) console.log(dim(`  gw pause ${ref}`));
  };
  // The first line that says somebody is no longer left out: the plays that concerns stand under it.
  const lost = map && mapLost(map).length ? (map.optOuts && section.facts.find((x) => x.key === "never_contact" && x.says.includes(mapLost(map)[0]!))) || section.facts.find((x) => map.entries.some((e) => e.lost && e.key === x.key)) : null;
  const asked = section.facts.filter((x) => x.ask);
  const gaps = section.facts.filter((x) => x.state === "gap" && !x.ask).length;
  // The lines under the first one about opt-outs have nothing of their own to say yes to.
  const open = section.facts.some((x) => x.state === "proposed" && !x.key.startsWith("never_contact."));
  const tally = [asked.length && `${asked.length} question${asked.length === 1 ? "" : "s"}`, gaps && `${gaps} not known`].filter(Boolean).join(", ") || (open ? "no questions" : "all confirmed");
  say(a.accept ? `✓ Saved ${clientId}'s audience map: ${tally}` : `${clientId}'s audience map: ${tally}`, bold);
  console.log("");
  // What a yes says of the rest stands above the command that says it.
  const yes = section.facts.find((x) => x.key === "never_contact.yes");
  const isAside = (x: SheetFact) => x.key === "set_aside";
  const short = [...section.facts.filter((x) => !x.key.startsWith("example.") && !isAside(x) && x !== yes), ...companies(map?.examples ?? []), ...section.facts.filter(isAside)];
  for (const x of inOrder(a.details ? section.facts.filter((x) => x !== yes) : short)) {
    const entity = x.key === "never_contact.people" ? "people" : x.key === "never_contact.companies" ? "companies" : null;
    const lists = entity && map?.optOuts ? unshownFields(map.optOuts, entity).map(([line, field]): [string, string] => [line, `gw client audience map ${clientId} --values ${shellArg(field)}`]) : [];
    for (const l of factLines(x, width, a.details, lists)) console.log(l);
    // Right under who is no longer left out: the plays that concerns.
    if (lost === x) sayPlays();
  }
  console.log("");
  // What opt-outs couldn't be read from has a line on the map.
  for (const u of unread.filter((x) => !x.startsWith(OPT_OUTS_UNREAD))) say(u.startsWith("Clay can't be reached") ? `! ${u}: this is the map as it was last read.` : `! Couldn't tell ${u}`, yellow);
  if (!lost) sayPlays();
  for (const x of notes) say(x);
  if (yes) say(yes.says);
  // More than half left out is never recommended, so it takes an answer of its own.
  const own = asked.find((x) => !x.ask!.recommended);
  if (own) {
    say(`${own.key} has no recommended answer, and a plain yes leaves it open. Answer it with one of these, or name the values that are fine: "also <field> except <value>, <value>".`);
    for (const o of own.ask!.options) console.log(dim(`  ${acceptCommand(clientId, section.hash, { [own.key]: o })}`));
  }
  const choices: Record<string, string>[] = asked.filter((x) => x !== own).flatMap((x) => x.ask!.options.filter((o) => o !== x.ask!.recommended && o !== NONE).map((o) => ({ [x.key]: o.replace(/ \(lets [\d,]+ back in\)$/, "") })));
  // One as an example, and for each group that lost somebody the one that lets them go.
  const gone = new Set(map?.entries.filter((e) => e.lost).map((e) => e.key));
  const letGo = choices.filter((x, i) => Object.keys(x).some((key) => gone.has(key) && !choices.slice(0, i).some((y) => Object.hasOwn(y, key))));
  const other = letGo.length ? letGo : choices.slice(0, 1);
  if (asked.length > (own ? 1 : 0)) say(`One yes takes every recommendation.${other.length ? " To choose another:" : ""}`, dim);
  // On one line, however long: a wrapped command doesn't paste.
  for (const x of other) console.log(dim(`  ${acceptCommand(clientId, section.hash, x)}`));
  if (!a.details) say("--details adds ids, dates and what was compared.", dim);
  const gap = section.facts.find((x) => x.state === "gap" && !x.ask && /^(?:customers|never_contact(?:_companies)?)$/.test(x.key));
  const others = map?.choices?.audiences ?? [];
  const opted = gap?.key === "never_contact" && map?.optOuts;
  if (others.length && !opted) say(`Saved audiences to choose from: ${others.map((x) => `${x.id} (${x.name})`).join(", ")}`);
  if (map?.away) console.log(nextCommand(`gw client audience map ${clientId} --refresh`));
  else if (own) console.log(nextCommand(`gw client audience map ${clientId} --accept --expect ${section.hash} --set "${own.key}=<your answer>"`));
  else if (open) console.log(nextCommand(acceptCommand(clientId, section.hash)));
  else if (gap && others.length && !opted) console.log(nextCommand(`gw client audience map ${clientId} --accept --expect ${section.hash} --set "${gap.key}=<audience id>"`));
  else if (opted) {
    say('Answer "also <name>" for each one that means it, several with a ";" between, or say that none does:');
    console.log(dim(`  gw client audience map ${clientId} --accept --expect ${section.hash} --set "never_contact=none: <why nobody opted out>"`));
    console.log(nextCommand(`gw client audience map ${clientId} --accept --expect ${section.hash} --set "never_contact=<your answer>"`));
  } else if (gap) {
    say(`If something in Clay says it, name the field, or save an audience and read the map again. Only if there really are none:`);
    console.log(dim(`  gw client audience map ${clientId} --accept --expect ${section.hash} --set "${gap.key}=none: <why they have none>"`));
    console.log(nextCommand(`gw client audience map ${clientId} --refresh`));
  }
  else console.log(nextCommand(`gw client status ${clientId}`));
  return 0;
}
