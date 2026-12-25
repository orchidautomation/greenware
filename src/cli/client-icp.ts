import type { SheetSection } from "../core/client-facts.ts";
import { type Factory, loadClient } from "../core/factory.ts";
import { UsageError } from "../core/fsutil.ts";
import { chooseCommand, evidenceTables, ICP_STANDARD, type IcpDecision, icpDecision, icpPart, playsOnOldProfile, readingProblems } from "../core/icp.ts";
import { printable, shellArg } from "../core/printable.ts";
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

const say = (text: string, indent = "", paint = (x: string) => x) => {
  for (const line of wrapHanging(printable(text), termWidth() - indent.length)) console.log(indent + paint(line));
};

/** What a person decides on: the question, two lines of evidence, the options, and only the warnings that apply. */
function showDecision(d: IcpDecision): void {
  const heading = d.state === "proposed" ? yellow : d.state === "confirmed" ? green : bold;
  say(`${d.state === "confirmed" ? "✓ " : ""}${d.title}`, "", heading);
  console.log("");
  for (const x of d.evidence) say(x);
  d.options.forEach((o, i) => {
    console.log("");
    wrapHanging(printable(`${o.label}${o.recommended ? " (recommended)" : ""}`), termWidth() - 3).forEach((line, k) => console.log(bold(`${k ? "  " : `${i + 1}.`} ${line}`)));
    say(`Plays target: ${o.targets}.`, "   ");
    say(o.cost, "   ");
  });
  if (d.words.length) {
    console.log("");
    say(`Kept as stated, and in no filter: ${d.words.join("; ")}.`);
  }
  if (d.checks.length) {
    console.log("");
    console.log(bold("Check first"));
    for (const x of d.checks) wrapHanging(printable(x), termWidth() - 2).forEach((line, i) => console.log(`${i ? " " : "-"} ${line}`));
  }
}

/** Every count behind the decision. */
function showDetails(f: Factory, cid: string, s: SheetSection, read: string[]): void {
  console.log("");
  for (const x of s.facts.filter((y) => !y.key.startsWith("check_"))) {
    const [first, ...rest] = wrapHanging(printable(x.says), termWidth() - 2);
    console.log(`${MARKS[x.state]} ${bold(first!)}`);
    for (const line of rest) console.log(`  ${bold(line)}`);
    if (x.evidence) say(x.evidence, "  ", dim);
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
}

function show(f: Factory, cid: string, d: IcpDecision, s: SheetSection, read: string[], details: boolean): void {
  showDecision(d);
  if (details) showDetails(f, cid, s, read);
  console.log("");
  // Whole commands on their own lines: each names what was read, so a yes saves exactly that.
  if (d.accept) {
    console.log(d.options.length > 1 ? `Option 1:  ${d.accept}` : `To approve:  ${d.accept}`);
    d.options.slice(1).forEach((o, i) => console.log(`Option ${i + 2}:  ${chooseCommand(cid, d.hash, o)}`));
  } else if (d.state === "proposed" || d.options.length) d.options.filter((o) => !o.recommended).forEach((o) => console.log(`${o.label}:  ${chooseCommand(cid, d.hash, o)}`));
  // Types can hold commas and spaces, so one is quoted for the shell as it is.
  if (d.nameTypes) console.log(`To name the new-business deal types (${d.nameTypes.slice(0, 6).map((x) => `"${printable(x)}"`).join(", ")}):  gw client icp ${cid} --accept --expect ${d.hash} --set ${shellArg(`deal_type=${d.nameTypes[0]!}`)}`);
  if (d.accept) console.log(dim("To correct a part, add for example: --set size=50-1,000"));
  console.log(nextCommand(d.state === "proposed" && !details ? `gw client icp ${cid} --details` : `gw client icp ${cid} --refresh`, d.state === "proposed" && !details ? "every count behind this" : "read the deals again"));
}

/** After a yes: what every play follows now, and which ones were planned for the profile before it. */
function showSaved(f: Factory, cid: string, typed: boolean): void {
  const s = icpPart.section(f, cid)!;
  const rule = s.facts.find((x) => x.key === "rule")!;
  console.log(`${green("✓")} Approved ${cid}'s customer profile. Every play follows it from now on, as the ${ICP_STANDARD} standard.`);
  say(rule.says, "  ");
  if (typed && s.facts.some((x) => x.key === "also")) say("What was stated beside the limits is kept. To change it, give all of it again with --set also=\"…\".", "  ", dim);
  say(rule.evidence, "  ", dim);
  const old = playsOnOldProfile(f, cid);
  if (old.length) {
    console.log("");
    console.log(yellow(`${old.length} ${old.length === 1 ? "play was" : "plays were"} planned for another profile and ${old.length === 1 ? "needs" : "need"} a replan:`));
    for (const x of old) {
      console.log(`  ${x.ref}  ${dim(`at ${x.at}`)}`);
      console.log(`    ${x.next}`);
    }
  }
  console.log(nextCommand(`gw client icp ${cid}`));
}

/** `gw client icp <client>`: show the decision and its evidence (reading Clay the first time, with --refresh, or once the stated profile changed), or approve it. */
export async function icpCommand(f: Factory, cid: string, p: Parsed, io: Io): Promise<number> {
  const set = corrections(p.list("set"));
  const accepting = p.bool("accept");
  const expect = p.str("expect");
  if (Object.keys(set).length && !accepting) throw new UsageError("--set corrects the profile you approve, so it needs --accept");
  if (expect !== undefined && !accepting) throw new UsageError("--expect names the profile you approve, so it needs --accept");
  if ("expect" in set) throw new UsageError("--expect is a flag of its own: --accept --expect <hash>");
  if (accepting && p.bool("refresh")) throw new UsageError("--refresh reads new counts to look at first: run it alone, then --accept");
  const collect = async (why = "") => {
    if (!io.json) console.log(dim(`Reading ${cid}'s won and lost companies from Clay (free, read-only)${why}…`));
    return icpPart.collect(f, loadClient(f, cid));
  };
  let failed: string[] = [];
  if (accepting) {
    if (!icpPart.section(f, cid)) throw new UsageError(`Nothing has been read for ${cid} yet, so there is nothing to approve. Run gw client icp ${cid} first.`);
    icpPart.accept(f, cid, { ...set, ...(expect === undefined ? {} : { expect }) }, process.env.USER ?? "human");
    // New deal types change every count: read again and show them, for a yes that rests on them.
    if (set.deal_type !== undefined) failed = await collect();
    else if (!io.json) {
      showSaved(f, cid, set.rule !== undefined && !/^(?:focus|wider|stated)$/.test(set.rule));
      return 0;
    }
  } else {
    const now = icpDecision(f, cid);
    if (p.bool("refresh") || !now) failed = await collect();
    else if (now.restated) failed = await collect(", because the stated profile changed");
  }
  const s = icpPart.section(f, cid);
  const d = icpDecision(f, cid);
  const read = s ? [...new Set([...failed, ...readingProblems(f, cid)])] : failed;
  if (io.json) {
    io.emit({ client: cid, decision: d, section: s, evidence: evidenceTables(f, cid), problems: read, ...(accepting ? { replan: playsOnOldProfile(f, cid) } : {}) });
    return s ? 0 : 1;
  }
  if (!s || !d) {
    console.error(`gw: ${cid}'s wins couldn't be read, so there is no profile to show.`);
    for (const x of read) console.error(`  ${printable(x)}`);
    console.error(nextCommand(`gw client icp ${cid}`));
    return 1;
  }
  show(f, cid, d, s, read, p.bool("details"));
  // A reading that failed keeps the last one: said beside it, or it would look new.
  if (failed.length && !p.bool("details")) for (const x of failed.filter((y) => !readingProblems(f, cid).includes(y))) console.error(yellow(printable(x)));
  return 0;
}
