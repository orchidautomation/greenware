import { unreadSays } from "../core/client-facts.ts";
import { type Factory, FactoryError, loadClient } from "../core/factory.ts";
import { quoteArg } from "../core/reasons.ts";
import { type AffectedPlay, candidatesLine, changedReps, choiceSays, currentRepsHash, dealsOf, doubtOf, fieldSpec, handsTo, heldReps, loadReps, namelessLine, NOT_A_PERSON, openChoice, ownerKey, ownsOf, partlySaid, playLine, proposalsHash, proposedReps, readRep, readsAs, repLine, type RepSaid, type RepsRecord, repsPart, repWords, saveReps, saysInFull, shareSays, unknownOwners, untilChosen, whyFrom } from "../core/reps.ts";
import { announceReps } from "../core/play-reps.ts";
import { refuseSecrets } from "../core/secrets.ts";
import { nextCommand, table } from "./format.ts";

/** `gw client reps <client>`: the client's sales reps, and who takes over for someone who left (ORCHID-772). */
export interface RepsOptions {
  /** Read the deals again first. */
  refresh: boolean;
  /** Confirm who Clay says the unknown owners are. */
  accept: boolean;
  /** The hash --accept was printed with: what the person was shown. */
  expect?: string;
  /** `deals:<field ID>` or `companies:<field ID>`: the field that holds a record's owner, for every play of the client. */
  ownerFrom?: string;
  /** `<owner ID>=<name, work email, active>`, or `<owner ID>=left, <who> takes over`. */
  rep: string[];
  by: string;
  /** Told, before Clay is read, what is being read: a client with many owners takes a while. */
  say?: (line: string) => void;
}

export interface RepsView {
  record: RepsRecord;
  /** What Clay couldn't say. */
  problems: string[];
  saved: RepSaid[];
  /** The plays the new list means something for, and what to print of each. */
  plays: AffectedPlay[];
  /** What Clay says otherwise that this save settled. */
  settled: string[];
}

function repFlag(value: string): { rep: RepSaid; words: string } {
  refuseSecrets(value, "--rep");
  const m = /^\s*([^=\s]+)\s*=\s*(.+)$/s.exec(value);
  if (!m) throw new FactoryError(`--rep takes an owner ID, = and who it is: --rep '005… = Riley Novak, riley@acme.example, active', or --rep '005… = left, Riley Novak takes over'. Nothing was saved.`);
  return { rep: readRep(m[1]!, m[2]!), words: m[2]! };
}

export async function clientReps(f: Factory, clientId: string, o: RepsOptions): Promise<RepsView> {
  const client = loadClient(f, clientId);
  // Read before Clay is asked anything: a mistyped rep saves nothing.
  const typed = o.rep.map(repFlag);
  const said = typed.map((x) => x.rep);
  // --accept confirms what a person has been shown, so it never reads anything new first.
  if (o.accept && o.refresh) throw new FactoryError(`--accept confirms the names gw client reps ${clientId} showed you, and --refresh could change them. Run it with --refresh first, look, then with --accept.`);
  if (o.accept && o.ownerFrom) throw new FactoryError(`--accept confirms the names gw client reps ${clientId} showed you, and --owner-from reads who the owners are again. Run them one after the other.`);
  const before = loadReps(f, clientId);
  if (o.accept && !proposedReps(before).length) throw new FactoryError(`Clay has proposed nobody for ${clientId} to accept. gw client reps ${clientId} --refresh reads the deals again; or say who someone is with --rep '<owner ID> = <name>, <work email>, active'.`);
  const acceptCommand = o.accept ? ` --accept --expect ${proposalsHash(before)}` : "";
  if (o.accept && o.expect !== proposalsHash(before)) {
    throw new FactoryError(`${readsAs(proposedReps(before))}. ${o.expect ? "What Clay says about them changed since you were shown it, so nothing was saved" : "Nothing was saved yet: --accept goes with the --expect of what you were shown"}. If that is right: gw client reps ${clientId}${acceptCommand}`);
  }
  // Saved only from words that say all of it, so a slip like "Sam Idris (left)" is read by a person before it counts.
  const unsaid = typed.filter((x) => !saysInFull(x.rep, x.words)).map((x) => x.rep);
  if (unsaid.length) throw new FactoryError(`${readsAs(unsaid)}. Nothing was saved yet. If that is right: gw client reps ${clientId}${acceptCommand}${said.map((x) => ` --rep ${quoteArg(`${x.ownerId} = ${repWords(x)}`)}`).join("")}`);
  const reads = !!o.ownerFrom || o.refresh || (!before.found && !said.length);
  if (reads) o.say?.(`Reading in Clay who owns ${clientId}'s records (free). With many owners this can take a few minutes…`);
  const problems = reads ? (await repsPart.collect(f, client, o.ownerFrom ? { choose: { field: o.ownerFrom, by: o.by } } : {})).map(unreadSays) : [];
  const named = new Set(said.map((s) => ownerKey(s.ownerId)));
  const all = [...(o.accept ? proposedReps(before).filter((p) => !named.has(ownerKey(p.ownerId))) : []), ...said];
  // What this very command read first was never shown, so it settles nothing: it is printed below, and asked.
  const result = all.length ? saveReps(f, clientId, all, o.by, undefined, before.found) : null;
  const record = result?.record ?? loadReps(f, clientId);
  // A read alone can change who gets work too: an owner turns out to have most of the companies, say.
  const plays = result?.plays.length || currentRepsHash(before) === null || currentRepsHash(record) === currentRepsHash(before) ? (result?.plays ?? []) : announceReps(f, clientId);
  return { record, problems, saved: all, plays, settled: result?.settled ?? [] };
}

export function renderReps(clientId: string, v: RepsView): string {
  const { reps, found } = v.record;
  const deals = (id: string) => { const o = found?.owners.find((x) => ownerKey(x.ownerId) === ownerKey(id)); return !found ? "" : o || !found.source ? dealsOf(o ?? { won: 0, open: 0 }) : ownsOf(found, id); };
  const lines: string[] = [];
  if (v.saved.length) lines.push(`✓ Saved ${v.saved.length} rep${v.saved.length === 1 ? "" : "s"} of ${clientId}. Every play that hands work to a rep uses this list.`, "");
  const gets = (id: string): string => {
    const rep = reps.find((r) => r.ownerId === id)!;
    const h = handsTo(reps, rep);
    return "held" in h ? "held" : h.to === rep ? "active" : `left → ${h.to.name}`;
  };
  const unknown = unknownOwners(v.record);
  if (reps.length || unknown.length) {
    lines.push(table(["OWNER ID", "NAME", "WORK EMAIL", "NOW", found?.source ? "OWNS" : "DEALS", "CONFIRMED"], [
      ...reps.map((r) => [r.ownerId, r.name ?? "", r.email ?? "", gets(r.ownerId), deals(r.ownerId), `${r.by}, ${r.at.slice(0, 10)}`]),
      // The mark is in a column that is never cut: --accept below would save them as active.
      ...unknown.filter((o) => !reps.some((r) => ownerKey(r.ownerId) === ownerKey(o.ownerId))).map((o) => [o.ownerId, o.name ?? partlySaid(o)?.name ?? "?", o.email ?? partlySaid(o)?.email ?? "?", o.name && o.email && !o.active ? "held *" : "held", dealsOf(o), o.name && o.email ? `no: from ${o.from}` : partlySaid(o) ? "no: from Clay" : "no"]),
    ]));
  } else lines.push(found ? `No ${found.source ? "company" : "won or open deal"} of ${clientId} has an owner.` : `${clientId} has no rep list yet.`);
  const why = whyFrom(clientId, v.record);
  if (found) lines.push("", `${why ? `${why}, read ${found.at.slice(0, 10)}` : `Deals read ${found.at.slice(0, 10)}`}${found.source ? ". The counts are companies, not deals" : ""}${found.partial ? (found.source ? "; there are more owners than these" : "; there are more, so the counts are partial") : ""}${found.noOwner ? `. ${found.noOwner.toLocaleString("en-US")} ${found.source ? "companies " : ""}have no owner: a play holds those, with that reason` : ""}.`);
  const open = openChoice(v.record);
  if (open) {
    if (!v.problems.some((p) => p.includes(choiceSays(clientId, open)))) lines.push(`! ${choiceSays(clientId, open)}.`);
    lines.push("", "Choose the field once, and every play of this client goes by it. One of:", ...open.map((x) => `  gw client reps ${clientId} --owner-from ${quoteArg(fieldSpec(x))}   # "${x.label}", on ${x.on}`));
  }
  for (const p of v.problems) lines.push(`! ${p}.`);
  for (const o of unknown) if (o.share) lines.push(`! Owner ${o.ownerId} ${shareSays(o.share)}. What it owns is held until you say which. If it isn't one: gw client reps ${clientId} --rep '${o.ownerId} = ${NOT_A_PERSON}'. If somebody works all of it: gw client reps ${clientId} --rep '${o.ownerId} = <name, work email>, active, a person'`);
  for (const h of heldReps(reps)) lines.push(`! ${h.why}, so what they own is held. Who takes over? gw client reps ${clientId} --rep '${h.rep.ownerId} = left, <who> takes over'`);
  for (const o of unknown) { const all = doubtOf(o); if (all.length) lines.push(`! Clay ${all.length > 1 ? `names ${all.length} people for owner ${o.ownerId}` : `has who owns ${o.ownerId} as not active`}: ${candidatesLine(all)}. What they own is held until you say who it is.`); }
  for (const { rep, now } of changedReps(v.record)) lines.push(`! Changed: the list says ${rep.ownerId} is ${repLine(reps, rep)}, and Clay now says ${candidatesLine(now)}. ${untilChosen(reps, rep)}. Say who it is, or the same again to keep it: gw client reps ${clientId} --rep '${rep.ownerId} = <name, work email, active>'`);
  for (const x of v.settled) lines.push(`${x}.`);
  if (v.plays.length) lines.push("", "Plays that hand work to these reps:", ...v.plays.map((x) => `- ${playLine(x)}`));
  const unsure = unknown.filter((o) => o.name && o.email && !o.active).map((o) => `${o.name} (${o.ownerId})`);
  if (unsure.length) lines.push("", `* Not known whether they still work there: ${unsure.join(", ")}. If one left, say so with --rep instead of --accept.`);
  if (proposedReps(v.record).length) lines.push("", "Nothing uses the names Clay gave until you say they are right. This says that each of them still works there and gets the work:", nextCommand(`gw client reps ${clientId} --accept --expect ${proposalsHash(v.record)}`, "save the names Clay gave, as active"));
  const nameless = namelessLine(v.record);
  if (nameless) lines.push(`${nameless}.`);
  const blank = unknown.find((o) => !o.share && (!o.name || !o.email));
  if (blank) lines.push("", 'For someone who left, write "left, " and who takes over.', nextCommand(`gw client reps ${clientId} --rep '${blank.ownerId} = <name, work email, active>'`));
  return lines.join("\n");
}

/** The same for `--json`. */
export const repsJson = (clientId: string, v: RepsView) => ({
  command: "client reps", client: clientId, saved: v.saved.map((s) => s.ownerId), problems: v.problems, settled: v.settled, plays: v.plays,
  reps: v.record.reps.map((r) => { const h = handsTo(v.record.reps, r); return { ...r, summary: repLine(v.record.reps, r), receives: "to" in h ? h.to.ownerId : null, held: "held" in h ? h.held : null }; }),
  changed: changedReps(v.record).map((x) => ({ ownerId: x.rep.ownerId, now: x.now })),
  unconfirmed: unknownOwners(v.record), dealsReadAt: v.record.found?.at ?? null, dealsWithoutOwner: v.record.found?.source ? null : v.record.found?.noOwner ?? null,
  ownersFrom: v.record.found?.from ?? null, ownerChosen: v.record.chosen ?? null, ownerChoices: openChoice(v.record),
  source: v.record.found?.source ? { field: v.record.found.source.field, label: v.record.found.source.label, companiesWithoutOwner: v.record.found.noOwner } : null,
});
