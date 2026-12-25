import type { SheetSection } from "../core/client-facts.ts";
import { type Factory, loadClient } from "../core/factory.ts";
import { UsageError } from "../core/fsutil.ts";
import { choiceOf, evidenceTables, ICP_STANDARD, icpPart, readingProblems } from "../core/icp.ts";
import { printable } from "../core/printable.ts";
import type { Parsed } from "./args.ts";
import type { Io } from "./drive.ts";
import { bold, dim, green, nextCommand, table, termWidth, wrapHanging, yellow } from "./format.ts";

/** `--set size=50-1,000`, as the part names its facts. */
function corrections(given: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const x of given) {
    const at = x.indexOf("=");
    const key = x.slice(0, at).trim();
    const value = x.slice(at + 1).trim();
    if (at < 1 || !value) throw new UsageError(`--set needs <key>=<value>, like --set size=50-1,000 (got ${JSON.stringify(printable(x))})`);
    if (key in out) throw new UsageError(`--set ${key} is given twice; pass it once`);
    out[key] = value;
  }
  return out;
}

const MARKS = { confirmed: "✓", proposed: "?", gap: "–" } as const;

/** What a person reads: the one question first, then each fact with its evidence, then the counts behind them. */
function show(f: Factory, cid: string, s: SheetSection, read: string[]): void {
  const width = termWidth();
  const say = (text: string, indent = "") => {
    for (const line of wrapHanging(printable(text), width - indent.length)) console.log(indent + line);
  };
  const rule = s.facts.find((x) => x.key === "rule")!;
  const ask = rule.ask;
  if (ask) console.log(yellow(`${cid}'s customer profile and its wins disagree: one decision for you.`));
  else if (rule.state === "confirmed") console.log(`${green("✓")} ${cid}'s customer profile is approved; every play follows it.`);
  else if (rule.state === "proposed") console.log(yellow(`${cid}'s customer profile is ready for your yes.`));
  else console.log(`${cid} has no customer profile to approve yet.`);
  if (ask) {
    console.log("");
    say(ask.question);
    for (const o of ask.options) say(`- ${o}${o === ask.recommended ? " (recommended)" : ""}`, "  ");
  }
  console.log("");
  for (const x of s.facts) {
    const [first, ...rest] = wrapHanging(printable(x.says), width - 2);
    console.log(`${MARKS[x.state]} ${bold(first!)}`);
    for (const line of rest) console.log(`  ${bold(line)}`);
    if (x.evidence) for (const line of wrapHanging(printable(x.evidence), width - 2)) console.log(dim(`  ${line}`));
  }
  for (const t of evidenceTables(f, cid)) {
    console.log("");
    console.log(table([t.title.toUpperCase(), "WON", "LOST", "WIN RATE"], t.rows.map((r) => [printable(r.label), r.won.toLocaleString("en-US"), r.lost.toLocaleString("en-US"), r.rate]), { flex: 0 }));
  }
  if (read.length) {
    console.log("");
    console.log("Couldn't be read:");
    for (const p of read) say(`- ${p}`, "  ");
  }
  console.log("");
  console.log(dim(`Read ${s.facts[0]!.asOf.slice(0, 10)}. ✓ approved  ? proposed  – not known, and counted as nothing`));
  if (rule.state !== "proposed") return console.log(nextCommand(`gw client icp ${cid} --refresh`));
  console.log(nextCommand(`gw client icp ${cid} --accept`));
  for (const o of ask?.options ?? []) if (o !== ask!.recommended) console.log(`  or  gw client icp ${cid} --accept --set rule=${choiceOf(o)}`);
  console.log(`  or, to correct a part first:  gw client icp ${cid} --accept --set size=50-1,000`);
}

/** `gw client icp <client>`: show the profile beside its evidence (reading Clay the first time, or with --refresh), or approve it. */
export async function icpCommand(f: Factory, cid: string, p: Parsed, io: Io): Promise<number> {
  const set = corrections(p.list("set"));
  if (Object.keys(set).length && !p.bool("accept")) throw new UsageError("--set corrects the profile you approve, so it needs --accept");
  if (p.bool("accept") && p.bool("refresh")) throw new UsageError("--refresh reads new counts to look at first: run it alone, then --accept");
  const collect = async () => {
    if (!io.json) console.log(dim(`Reading ${cid}'s won and lost companies from Clay (free, read-only)…`));
    return icpPart.collect(f, loadClient(f, cid));
  };
  let failed: string[] = [];
  if (p.bool("accept")) {
    if (!icpPart.section(f, cid)) throw new UsageError(`Nothing has been read for ${cid} yet, so there is nothing to approve. Run gw client icp ${cid} first.`);
    icpPart.accept(f, cid, set, process.env.USER ?? "human");
    // New deal types change every count: read again and show them, for a yes that rests on them.
    if (set.deal_type !== undefined) failed = await collect();
    else if (!io.json) {
      const rule = icpPart.section(f, cid)!.facts.find((x) => x.key === "rule")!;
      console.log(`${green("✓")} Approved ${cid}'s customer profile. Every play follows it from now on, as the ${ICP_STANDARD} standard.`);
      for (const line of wrapHanging(printable(rule.says), termWidth() - 2)) console.log(`  ${line}`);
      for (const line of wrapHanging(printable(rule.evidence), termWidth() - 2)) console.log(dim(`  ${line}`));
      console.log(nextCommand(`gw client icp ${cid}`));
      return 0;
    }
  } else if (p.bool("refresh") || !icpPart.section(f, cid)) failed = await collect();
  const s = icpPart.section(f, cid);
  const read = s ? [...new Set([...failed, ...readingProblems(f, cid)])] : failed;
  if (io.json) {
    io.emit({ client: cid, section: s, evidence: evidenceTables(f, cid), problems: read });
    return s ? 0 : 1;
  }
  if (!s) {
    console.error(`gw: ${cid}'s wins couldn't be read, so there is no profile to show.`);
    for (const x of read) console.error(`  ${printable(x)}`);
    console.error(nextCommand(`gw client icp ${cid}`));
    return 1;
  }
  show(f, cid, s, read);
  return 0;
}
