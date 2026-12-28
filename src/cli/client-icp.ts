import { type SheetSection, unreadSays } from "../core/client-facts.ts";
import { type Factory, loadClient } from "../core/factory.ts";
import { UsageError } from "../core/fsutil.ts";
import { chooseCommand, evidenceTables, ICP_STANDARD, type IcpDecision, icpDecision, icpPart, isPreviewed, needsPreview, noes, notKnown, playsOnOldProfile, type Preview, previewCorrections, readingProblems } from "../core/icp.ts";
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

/** The client's own lines, whole: the question about the ones nobody has settled, and what was made of the others. */
function showLines(d: IcpDecision): void {
  let last: string | null = null;
  // A heading several lines share is printed once.
  const headed = (heading: string | null, lines: readonly string[]) => {
    if (heading && heading !== last) say(`${heading}:`, "  ", dim);
    last = heading;
    for (const x of lines) say(x, heading ? "    " : "  ");
  };
  if (d.question) {
    console.log("");
    console.log(bold(d.question.asks));
    for (const x of d.question.lines) headed(x.heading, x.lines);
    if (d.question.both) say(d.question.both);
    say(`To answer (${d.question.fill}), and see what that saves:`);
    console.log(`  ${d.question.command}`);
  }
  // The ones to check first stand just above the yes, and only there.
  const read = d.lines.filter((x) => x.by === "agent" && !x.check);
  if (read.length) {
    last = null;
    console.log("");
    say(`How the onboarding agent read ${d.lines.some((x) => x.check) ? "the other lines" : "the client's lines"}. gw can't confirm it, so compare each:`, "", bold);
    for (const x of read) {
      headed(x.heading, [x.line]);
      for (const y of x.says) say(`→ ${y}`, x.heading ? "      " : "    ");
    }
  }
  const alone = d.lines.filter((x) => x.by === "gw");
  if (!alone.length) return;
  console.log("");
  say("What gw read by itself:", "", bold);
  const groups = new Map<string, string[]>();
  for (const x of alone) {
    const under = `${x.says.join("; ")}${x.heading ? `, under "${x.heading}"` : ""}`;
    groups.set(under, [...(groups.get(under) ?? []), x.line.replace(/^[-•*–]\s+/, "")]);
  }
  for (const [under, lines] of groups) say(`${under}: ${lines.join(" / ")}`, "  ");
}

const MARKS = { confirmed: "✓", proposed: "?", gap: "–" } as const;

const say = (text: string, indent = "", paint = (x: string) => x) => {
  for (const line of wrapHanging(printable(text), termWidth() - indent.length)) console.log(indent + paint(line));
};

/** The client's own words beside the limits: which of them nothing checks, and how the standard says to apply the rule. */
function showWords(d: Pick<IcpDecision, "words" | "unchecked" | "how">, indent = "", lines = false, more = false): void {
  const quiet = d.words.filter((x) => !d.unchecked.includes(x));
  if (lines && (quiet.length || more)) say("What else the lines below say is kept in words, and in no filter.", indent);
  else if (quiet.length) say(`Kept as stated, and in no filter: ${quiet.join("; ")}.`, indent);
  if (d.unchecked.length) say(`gw can't check this, so plays may still find such companies: ${noes(d.unchecked).join("; ")}.`, indent);
  if (d.how) say(`How to apply it, as set before and kept: ${d.how}`, indent);
}

/** What a person decides on: the question, two lines of evidence, the options, and only the warnings that apply. */
function showDecision(d: IcpDecision): void {
  const heading = d.state === "proposed" ? yellow : d.state === "confirmed" ? green : bold;
  say(`${d.state === "confirmed" ? "✓ " : ""}${d.title}`, "", heading);
  console.log("");
  for (const x of d.evidence) say(x);
  d.options.filter((o) => !(d.notKnown?.by && o.choice === "unknown")).forEach((o, i) => {
    console.log("");
    wrapHanging(printable(`${o.label}${o.choice === "unknown" ? " (what a plain yes approves)" : o.suggested ? " (suggested)" : o.recommended ? " (recommended)" : ""}`), termWidth() - 3).forEach((line, k) => console.log(bold(`${k ? "  " : `${i + 1}.`} ${line}`)));
    say(`Plays target: ${o.targets}.`, "   ");
    say(o.cost, "   ");
  });
  console.log("");
  // Every limit, the missing ones too: "140 companies match" doesn't say which.
  if (d.which) {
    say(d.which.asks, "", bold);
    for (const x of d.which.choices) say(x, "  ");
    console.log("");
  }
  for (const [i, x] of d.background.entries()) say(`${i ? "" : "Background, in the client's own words, which limits nothing: "}"${x}"`);
  if (d.targets && !d.which) say(`${(d.accept && !d.notKnown) || d.state === "confirmed" ? "Plays target" : "Read so far"}: ${d.targets}.`);
  if (d.across) say(d.across);
  say(`Never: ${d.never}.`);
  showWords(d, "", d.lines.length > 0 && !d.question, d.lines.some((x) => x.says.some((y) => /^in words only|^left out, and/.test(y))));
  showLines(d);
  if (d.checks.length) {
    console.log("");
    console.log(bold("Check first"));
    for (const x of d.checks) {
      // A command stays whole on its own line, so it can be pasted.
      const [, text, command] = /^(.*?:) (gw client icp .*)$/.exec(printable(x)) ?? [null, printable(x)];
      wrapHanging(text!, termWidth() - 2).forEach((line, i) => console.log(`${i ? " " : "-"} ${line}`));
      if (command) console.log(`  ${command}`);
    }
  }
}

/** Every count behind the decision. */
function showDetails(f: Factory, cid: string, s: SheetSection, read: string[]): void {
  console.log("");
  for (const x of s.facts.filter((y) => !/^(?:check_|line_|question$)/.test(y.key))) {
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
  if (d.notKnown?.by) console.log(`"Not known yet" was approved by ${printable(d.notKnown.by)}. It holds until you answer.`);
  if (d.accept && d.notKnown && d.options.length < 2) {
    if (d.question || d.background.length) say("Until then each play reads these words too, marked as not agreed yet, so nothing they rule out is lost.");
    say('To approve "not known yet", so no play targets by a customer profile until you answer:');
    console.log(`  ${d.accept}`);
  }
  else if (d.accept) {
    console.log(d.options.length > 1 ? `Option 1:  ${d.accept}` : `To approve:  ${d.accept}`);
    d.options.slice(1).forEach((o, i) => console.log(`Option ${i + 2}:  ${chooseCommand(cid, d.hash, o)}`));
  } else if (d.state === "proposed" || d.options.length) d.options.filter((o) => !o.recommended).forEach((o) => console.log(`${o.label}:  ${chooseCommand(cid, d.hash, o)}`));
  if (d.nameTypes) console.log(`To say which deal types are new business (${d.nameTypes.slice(0, 6).map((x) => `"${printable(x)}"`).join(", ")}), correct fields.new_business on the client sheet${d.typesAre ? " to the id that means it" : ""}:  gw client sheet ${cid}`);
  // After the ids it is about.
  if (d.nameTypes && d.typesAre) say(d.typesAre);
  if (d.notKnown && d.options.length) {
    say(d.which ? "To answer with one or more of them, or others, and see what that saves:" : 'To say who it sells to ("any" where there is no limit), and see what that saves:');
    console.log(`  ${d.which ? `gw client icp ${cid} --set ${shellArg(`${d.which.part}=${d.which.example}`)}` : d.notKnown.answer}`);
  }
  const counts = d.state !== "confirmed" && !details;
  if (d.state !== "confirmed" && !d.restated && !d.nameTypes && !d.question && !d.notKnown) console.log(`${d.accept || d.options.length ? "To correct a part and see what that saves" : "To give the profile yourself"}:  gw client icp ${cid} --set ${d.accept || d.options.length ? "size=50-1,000" : shellArg("rule=50-1,000 employees in the United States")}`);
  console.log(dim(counts ? "Every count behind this:" : "To read the deals again:"));
  console.log(nextCommand(counts ? `gw client icp ${cid} --details` : `gw client icp ${cid} --refresh`));
}

/** A correction as it would be saved, and the command that saves exactly it. */
function showPreview(cid: string, p: Preview, set: Record<string, string>): void {
  console.log(yellow("Not saved yet. With your corrections, every play would follow:"));
  console.log("");
  say(p.sentence, "  ");
  say(`${p.count.toLocaleString("en-US")} ${p.count === 1 ? "company in Clay matches" : "companies in Clay match"} it. Its share of the past wins is counted at the next reading.`, "  ", dim);
  say(`Plays target: ${p.targets}.${p.across ? ` ${p.across}` : ""} Never: ${p.never}.`, "  ");
  showWords(p, "  ");
  if (p.unsaid.length) say(`Neither a target nor ruled out, though the client's lines name ${p.unsaid.length === 1 ? "it" : "them"}: ${p.unsaid.map((x) => `"${x}"`).join(", ")}.`, "  ", yellow);
  if (p.words.length && set.also === undefined) say(`To change what is kept in words, give all of it again with --set also="…".`, "  ", dim);
  console.log("");
  console.log(`To save exactly this:  gw client icp ${cid} --accept --expect ${p.hash} ${Object.entries(set).map(([k, v]) => `--set ${shellArg(`${k}=${v}`)}`).join(" ")}`);
  console.log(nextCommand(`gw client icp ${cid}`));
}

/** After a yes: what every play follows now, and which ones were planned for the profile before it. */
function showSaved(f: Factory, cid: string): void {
  const s = icpPart.section(f, cid)!;
  const rule = s.facts.find((x) => x.key === "rule")!;
  const open = notKnown(f, cid);
  if (open) {
    console.log(`${green("✓")} Approved: who ${cid} sells to is not known yet. No play targets by a customer profile until somebody answers.`);
    say(open.rule, "  ");
  } else console.log(`${green("✓")} Approved ${cid}'s customer profile. Every play follows it from now on, as the ${ICP_STANDARD} standard.`);
  if (!open) say(rule.says, "  ");
  const how = s.facts.find((x) => x.key === "how");
  if (how) say(how.says, "  ");
  if (!open) say(rule.evidence, "  ", dim);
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

/**
 * `gw client icp <client>`: show the decision and its evidence (reading Clay the first time, with --refresh, or once the
 * stated profile changed), show what a correction would save, or approve either by the hash printed with it.
 */
export async function icpCommand(f: Factory, cid: string, p: Parsed, io: Io): Promise<number> {
  const set = corrections(p.list("set"));
  const accepting = p.bool("accept");
  const expect = p.str("expect");
  if ("deal_type" in set) throw new UsageError(`which deals are new business is a line of the client sheet: correct fields.new_business there. gw client sheet ${cid} prints it with the command`);
  if (expect !== undefined && !accepting) throw new UsageError("--expect names the profile you approve, so it needs --accept");
  if ("expect" in set) throw new UsageError("--expect is a flag of its own: --accept --expect <hash>");
  if (accepting && p.bool("refresh")) throw new UsageError("--refresh reads new counts to look at first: run it alone, then --accept");
  const collect = async (why = "") => {
    if (!io.json) console.log(dim(`Reading ${cid}'s won and lost companies from Clay (free, read-only)${why}…`));
    return (await icpPart.collect(f, loadClient(f, cid))).map(unreadSays);
  };
  let failed: string[] = [];
  if ((accepting || Object.keys(set).length) && !icpPart.section(f, cid)) throw new UsageError(`Nothing has been read for ${cid} yet, so there is nothing to approve. Run gw client icp ${cid} first.`);
  // A correction is shown as it would be saved, and only the hash printed with that saves it.
  if (accepting ? needsPreview(set) && expect !== undefined && !isPreviewed(f, cid, expect) : Object.keys(set).length > 0) {
    if (p.bool("refresh")) throw new UsageError("--refresh reads new counts to look at first: run it alone, then --set");
    const preview = previewCorrections(f, cid, { ...set, ...(expect === undefined ? {} : { expect }) });
    if (io.json) io.emit({ client: cid, saved: false, preview });
    else showPreview(cid, preview, set);
    // Asked to save, and nothing was: a script must not read that as a yes.
    return accepting ? 1 : 0;
  }
  if (accepting) {
    icpPart.accept(f, cid, { ...set, ...(expect === undefined ? {} : { expect }) }, process.env.USER ?? "human");
    if (!io.json) {
      showSaved(f, cid);
      return 0;
    }
  } else {
    const now = icpDecision(f, cid);
    if (p.bool("refresh") || !now) failed = await collect();
    else if (now.restated) failed = await collect(", because what it rests on changed");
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
