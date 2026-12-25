/** `gw client audience map`: what each audience a play needs is, for one client, and a person's yes to it (ORCHID-746). */
import { type AudienceMapInputs, audienceMapPart, loadAudienceMap } from "../core/audience-map.ts";
import type { SheetFact } from "../core/client-facts.ts";
import { type Factory, loadClient } from "../core/factory.ts";
import { UsageError } from "../core/fsutil.ts";
import { listPlays } from "../core/play.ts";
import { loadStandards } from "../core/standards.ts";
import { bold, dim, green, nextCommand, termWidth, wrapHanging, yellow } from "./format.ts";

export interface AudienceMapArgs {
  accept: boolean;
  refresh: boolean;
  json: boolean;
  /** `<entry>=<answer>`, as typed. */
  set: string[];
}

function corrections(set: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of set) {
    const m = /^\s*([^=\s]+)\s*=\s*(.+)$/s.exec(s);
    if (!m) throw new UsageError(`--set ${JSON.stringify(s)} must look like customers=audseg_abc, never_contact="none: <why>" or example.123="leave out: <why>"`);
    if (Object.hasOwn(out, m[1]!)) throw new UsageError(`--set names ${m[1]} twice: give it one answer`);
    out[m[1]!] = m[2]!.trim();
  }
  return out;
}

const MARK = { confirmed: green("✓"), proposed: yellow("?"), gap: yellow("!") } as const;

/** A long list of evidence is cut at a whole item, saying how many are left. */
function short(evidence: string, max = 6): string {
  const parts = evidence.split("; ");
  return parts.length > max ? `${parts.slice(0, max).join("; ")}; and ${parts.length - max} more (--json lists them)` : evidence;
}

function factLines(x: SheetFact, width: number): string[] {
  const hang = (text: string, paint: (s: string) => string = (s) => s) => wrapHanging(text, width - 4).map((l) => `    ${paint(l)}`);
  const says = wrapHanging(`${x.says}`, width - 2);
  return [
    ...says.map((l, i) => (i ? `  ${l}` : `${MARK[x.state]} ${l}`)),
    ...hang(`${x.key}: ${short(x.evidence)}`, dim),
    ...(x.ask ? [...hang(x.ask.question, bold), ...x.ask.options.flatMap((o) => hang(`- ${o}${o === x.ask!.recommended ? " (recommended)" : ""}`))] : []),
  ];
}

export async function audienceMapCommand(f: Factory, clientId: string, a: AudienceMapArgs, emit: (value: unknown) => void, inputs: AudienceMapInputs = {}): Promise<number> {
  const client = loadClient(f, clientId);
  const part = audienceMapPart(inputs);
  const said = corrections(a.set);
  if (a.set.length && !a.accept) throw new UsageError("--set corrects the map as you accept it: add --accept");
  if (a.accept && a.refresh) throw new UsageError("--refresh reads a new map to look at first: run it without --accept, then accept what it shows");
  const width = termWidth();
  const notes: string[] = [];
  let unread: string[] = [];
  if (a.accept) {
    const before = new Map(loadStandards(f, clientId).map((s) => [s.key, s.version]));
    part.accept(f, clientId, said, process.env.USER ?? "human");
    const changed = loadStandards(f, clientId).filter((s) => before.get(s.key) !== s.version).map((s) => s.key);
    if (changed.length) {
      notes.push(`Added to the golden records of ${changed.join(", ")}: every later play is checked against them.`);
      const waiting = listPlays(f, clientId).filter((p) => p.stage === "gate_a").map((p) => `${p.client}/${p.id}`);
      if (waiting.length) notes.push(`${waiting.join(", ")} ${waiting.length === 1 ? "was" : "were"} planned before that, so Gate A asks for a new plan: reject ${waiting.length === 1 ? "it" : "each"} to replan.`);
    }
    // An audience brought back has to be read again before it can stand for anything.
    if (said.set_aside && !/^yes$/i.test(said.set_aside)) unread = await part.collect(f, client);
  } else if (a.refresh || !loadAudienceMap(f, clientId)) unread = await part.collect(f, client);
  const section = part.section(f, clientId);
  const map = loadAudienceMap(f, clientId);
  unread = unread.length ? unread : (map?.unread ?? []);
  const waiting = (map?.examples ?? []).filter((x) => x.correction && !x.correction.filed);
  for (const key of new Set(waiting.map((x) => x.correction!.standard))) notes.push(`${waiting.filter((x) => x.correction!.standard === key).map((x) => x.name).join(", ")}: kept here until ${clientId} has the standard ${key}, whose golden records it belongs to.`);
  if (a.json) {
    emit({ client: clientId, ...(section ?? { id: part.id, facts: [] }), setAside: map?.setAside ?? [], unread });
    return section ? 0 : 1;
  }
  const say = (text: string, paint: (s: string) => string = (s) => s) => wrapHanging(text, width).forEach((l) => console.log(paint(l)));
  if (!section) {
    say(`${clientId} has no audience map yet: Greenware couldn't read ${unread.join("; ")}`, yellow);
    console.log(nextCommand(`gw client login ${clientId}`));
    return 1;
  }
  const of = (state: SheetFact["state"]) => section.facts.filter((x) => x.state === state).length;
  const tally = [of("proposed") && `${of("proposed")} to confirm`, of("gap") && `${of("gap")} not known`, of("confirmed") && `${of("confirmed")} confirmed`].filter(Boolean).join(", ");
  say(a.accept ? `✓ Saved ${clientId}'s audience map: ${tally}` : `${clientId}'s audience map: ${tally}`, bold);
  for (const x of section.facts) for (const l of ["", ...factLines(x, width)]) console.log(l);
  if (unread.length || notes.length || map?.other) console.log("");
  if (map?.other) say(`The client's other ${map.other === 1 ? "saved audience is" : `${map.other} saved audiences are`} none of these, by ${map.other === 1 ? "its filter" : "their filters"}.`, dim);
  for (const u of unread) say(`! Couldn't tell ${u}`, yellow);
  for (const x of notes) say(x);
  console.log("");
  const gap = section.facts.find((x) => x.state === "gap" && /^(?:customers|never_contact)$/.test(x.key));
  if (of("proposed")) console.log(nextCommand(`gw client audience map ${clientId} --accept`));
  else if (gap) console.log(nextCommand(`gw client audience map ${clientId} --accept --set ${gap.key}=<audience id>`));
  else console.log(nextCommand(`gw client status ${clientId}`));
  return 0;
}
