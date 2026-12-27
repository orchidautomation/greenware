/**
 * A play in one page (ORCHID-753): its entry in the factory's index of plays, and the body of its pull request. Both are
 * read from the play's own records, never written by a model, and hold no private data (hidePrivate). Both go to git, so
 * they say nothing of a file that .gitignore keeps out of it (`asSaved`).
 *
 * The index is a folder with one small file per play, `index/<client>/<play>.md`, not one list: two plays saved at once
 * would both change a list, and the second pull request would conflict. `grep` over the folder searches it.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { measuredLine, planEstimate } from "./credits.ts";
import { type Factory, loadClient } from "./factory.ts";
import { readText, writeAtomic } from "./fsutil.ts";
import { loadApproval } from "./gates.ts";
import { alreadyQuoted, audiencesUsed, clientLessons, lessonsPath, lessonsUsed } from "./next-time.ts";
import { pipelineFor, stageDef } from "./pipeline.ts";
import { loadPlay, loadReading, parseRef, type PlayRef, playDir, refString } from "./play.ts";
import { hidePrivate } from "./private-data.ts";
import { oneLine } from "./reasons.ts";
import { asSaved, KEPT_OUT, keptOutLine, type Saved } from "./saved-view.ts";
import { type Approval, Contract, type PlayState, Verification } from "./schemas.ts";

export const indexPath = (ref: PlayRef): string => `index/${ref.client}/${ref.id}.md`;

const day = (iso: string) => iso.slice(0, 10);
const short = (text: string, max = 300): string => {
  const line = oneLine(text);
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** A JSON artifact as an object, or null when it isn't there or can't be read: a card leaves out what it can't say. */
function record(dir: string, name: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readText(join(dir, name)) ?? "null") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** What the play put in the client's Clay workspace, from the records the engine wrote when it did. */
function published(f: Factory, play: PlayState): string | null {
  const dir = playDir(f, play);
  const where = f.config.clay === "twin" ? " in the simulated workspace (twin), not in a real one" : "";
  const p = record(dir, "published.json");
  if (p?.workflowId) return `workflow ${p.workflowId} published on ${day(String(p.publishedAt ?? ""))}${where}${p.url && !where ? ` (${p.url})` : ""}`;
  if (p?.functionId) return `function ${p.functionName ?? ""} (${p.functionId}) published${p.routineId ? `, with routine ${p.routineId}` : ""}${where}`;
  if (p?.searchId) return `search ${p.searchId} ran once and found ${p.count ?? "?"} records; nothing keeps running`;
  const saved = record(dir, "segment-saved.json");
  return saved?.id ? `saved audience ${saved.name ?? ""} (${saved.id})${where}` : null;
}

/** Where the play is, in a person's words. */
function standing(f: Factory, play: PlayState): string {
  const live = published(f, play);
  if (play.status === "retired") return `retired: its Clay resources were cleaned up${live ? `. It had: ${live}` : ""}`;
  if (play.status === "done") return live ? `live: ${live}` : "finished";
  if (play.status === "stopped") return "stopped by a person before it finished";
  const at = stageDef(play.stage, play.deliverable).title;
  return `not live yet: ${play.status === "gate" ? `waiting for approval at ${at}` : `at ${at}`}${live ? ` (already in Clay: ${live})` : ""}`;
}

/** What the tests showed, from verification.json and the contract. */
function tests(f: Factory, ref: PlayRef): { passed: string[]; not: string[]; rows: number } | null {
  const dir = playDir(f, ref);
  const v = Verification.safeParse(record(dir, "verification.json"));
  if (!v.success) return null;
  const c = Contract.safeParse(record(dir, "contract.json"));
  const says = (id: string) => (c.success ? c.data.assertions.find((a) => a.id === id)?.statement : undefined) ?? "";
  const passed = v.data.verdicts.filter((x) => x.status === "passed").map((x) => `${x.id}: ${short(says(x.id), 200)}`);
  const not = v.data.verdicts.filter((x) => x.status !== "passed").map((x) => `${x.id} ${x.status}: ${short(says(x.id), 160)} (${short(x.evidence, 200)})`);
  return { passed, not, rows: v.data.realRecordsTested };
}

function approvalLine(a: Approval): string {
  const said = [a.comment && `"${short(a.comment)}"`, a.waiveGold && `without holdouts: "${short(a.waiveGold)}"`, a.acceptUnverified && `with checks unverified: "${short(a.acceptUnverified)}"`, a.acceptFailed && `with checks failed: "${short(a.acceptFailed)}"`].filter(Boolean);
  return `Gate ${a.gate} approved by ${oneLine(a.by)} on ${day(a.at)}${said.length ? `, saying ${said.join("; ")}` : ""}`;
}

/** What was approved, less an approval that git doesn't have. */
const approvedParts = (c: Card): string[] => [...c.approvals.map(approvalLine), ...(["A", "B"] as const).flatMap((g) => (c.saved.out.includes(`approvals/${g}.json`) ? [`Gate ${g}: ${KEPT_OUT}`] : []))];

/** What a gate asked the person to agree to, for this kind of play. */
const GATE_MEANS = { A: "the plan, its cost and what it creates in Clay", B: "the tested draft going live, and what is kept for next time" } as const;

interface Card {
  /** The play as git has it: every file below is read there. */
  saved: Saved;
  play: PlayState;
  client: string;
  what: string;
  starts: string | null;
  results: string[];
  cost: string;
  approvals: Approval[];
  tests: ReturnType<typeof tests>;
  audiences: ReturnType<typeof audiencesUsed>;
  used: ReturnType<typeof lessonsUsed>;
  left: ReturnType<typeof clientLessons>;
  files: string[];
}

/** The files worth opening first, best first: what it does and how to run it, then why it is built this way. */
const READ_FIRST = ["deliverables/README.md", "ops.md", "spec.md", "plan.md", "verification.md", "research.md", "idea.md"];

/** Whether a play's lessons repeat a file that was kept out of git after Gate B had written them. Asked of the real folder: the other one doesn't have the file. */
const lessonsStay = (f: Factory) => {
  const known = new Map<string, boolean>();
  return (ref: PlayRef): boolean => {
    const at = lessonsPath(ref);
    if (!known.has(at)) known.set(at, alreadyQuoted(f, ref).includes(at));
    return known.get(at)!;
  };
};

function card(saved: Saved, ref: PlayRef, stay: (ref: PlayRef) => boolean): Card {
  const { f, without } = saved;
  const play = loadPlay(f, ref);
  const dir = playDir(f, ref);
  const reading = loadReading(f, ref);
  const ran = existsSync(join(dir, "verification.json"));
  const plan = planEstimate(f, ref);
  return {
    saved,
    play,
    client: without(`clients/${ref.client}/client.yaml`) ? ref.client : loadClient(f, ref.client).name,
    what: reading?.job ?? play.idea,
    starts: reading?.trigger ?? null,
    results: reading?.destinations ?? [],
    cost: without("plan.md") || without("verification.json") ? `${KEPT_OUT}, with the files it comes from` : ran ? measuredLine(f, ref) : plan ? `about ${plan.perRun} credits a run and ${plan.perMonth} a month, the plan's own guess` : "not estimated yet",
    approvals: (["A", "B"] as const).flatMap((g) => loadApproval(f, ref, g) ?? []).filter((x) => x.decision === "approved"),
    tests: tests(f, ref),
    audiences: audiencesUsed(f, ref),
    used: lessonsUsed(f, ref).map((x) => (stay(parseRef(x.play)) ? { ...x, text: KEPT_OUT } : x)),
    left: stay(ref) ? [] : clientLessons(f, ref.client).filter((x) => x.play === refString(ref)),
    files: READ_FIRST.filter((x) => existsSync(join(dir, x))),
  };
}

/** Writes the play's index entry. `pullRequest` is its address, once it has one. */
export function writeIndexEntry(f: Factory, ref: PlayRef, pullRequest?: string): void {
  writeAtomic(join(f.root, indexPath(ref)), asSaved(f, ref, (saved) => indexEntry(card(saved, ref, lessonsStay(f)), ref, pullRequest)));
}

function indexEntry(c: Card, ref: PlayRef, pullRequest?: string): string {
  const { saved } = c;
  const t = c.tests;
  const rows: [string, string | null][] = [
    ["Now", standing(saved.f, c.play)],
    ["Client", `${c.client} (${ref.client})`],
    ["Does", short(c.what)],
    ["Kind", `${c.play.deliverable.replace(/_/g, " ")}${c.play.blueprint ? `, from the ${c.play.blueprint} blueprint` : ""}`],
    ["Starts", c.starts && short(c.starts)],
    ["Results go to", c.results.length ? short(c.results.join("; ")) : null],
    ["Audiences", c.audiences.length ? short(c.audiences.map((a) => `${a.role} ${a.name}`).join("; ")) : saved.without("plan.md") ? KEPT_OUT : null],
    ["Cost", c.cost],
    ["Approved", approvedParts(c).join(". ") || "nothing yet"],
    ["Tested", saved.without("verification.json") ? KEPT_OUT : t && `${t.passed.length} of ${t.passed.length + t.not.length} checks passed on ${t.rows} real records${t.not.length ? `; not passed: ${t.not.map((x) => x.split(":")[0]).join(", ")}` : ""}`],
    ["Builds on", c.used.length ? c.used.map((x) => `lesson ${x.id} (${short(x.text, 140)})`).join("; ") : null],
    ["For next time", c.left.length ? `${c.left.length} lessons in \`${lessonsPath(ref)}\`` : null],
    ["Why it is built this way", c.files.filter((x) => x === "spec.md" || x === "plan.md").map((x) => `\`plays/${refString(ref)}/${x}\``).join(", ") || null],
    ["Read first", c.files.length ? `\`plays/${refString(ref)}/${c.files[0]}\`` : null],
    ["Kept out of git", keptOutLine(saved)],
    ["Pull request", pullRequest ?? null],
  ];
  return hidePrivate(`# ${refString(ref)}\n\n${rows.filter(([, v]) => v).map(([k, v]) => `- ${k}: ${v}`).join("\n")}\n`);
}

export const pullRequestTitle = (f: Factory, ref: PlayRef): string =>
  asSaved(f, ref, (saved) => {
    const what = hidePrivate(short(loadReading(saved.f, ref)?.job ?? loadPlay(saved.f, ref).idea, 90));
    return `${refString(ref)}: ${what === KEPT_OUT ? "a play of its client" : what}`;
  });

const list = (items: readonly string[], none: string): string => (items.length ? items.map((x) => `- ${x}`).join("\n") : none);

/** The pull request's body: what a person needs to review the play without opening gw. */
export const pullRequestBody = (f: Factory, ref: PlayRef): string => asSaved(f, ref, (saved) => bodyOf(card(saved, ref, lessonsStay(f)), ref));

function bodyOf(c: Card, ref: PlayRef): string {
  const { saved } = c;
  const { without } = saved;
  const t = c.tests;
  const gates = pipelineFor(c.play.deliverable).flatMap((s) => (s.gate ? [s.gate] : []));
  const approved = gates.map((g) => {
    const a = c.approvals.find((x) => x.gate === g);
    if (!a && without(`approvals/${g}.json`)) return `Gate ${g}: its approval is ${KEPT_OUT}. It asks about ${GATE_MEANS[g]}.`;
    return a ? `${approvalLine(a)}. Gate ${g} is ${GATE_MEANS[g]}.` : `Gate ${g} is not approved yet. It asks about ${GATE_MEANS[g]}.`;
  });
  const learned = c.left.length ? c.left.map((x) => `**#${x.n}** ${x.text}`) : [];
  const body = `**Now:** ${standing(saved.f, c.play)}${saved.out.length ? `\n\n**Kept out of git:** ${keptOutLine(saved)}` : ""}

## What it does

${short(c.what, 600)}

${list([...(c.starts ? [`Starts: ${short(c.starts)}`] : []), ...(c.results.length ? [`Results go to: ${short(c.results.join("; "))}`] : []), ...c.audiences.map((a) => `Audience (${a.role}): ${short(a.name)}`)], "")}

## Who it is for

${c.client} (\`${ref.client}\`)

## Cost

${c.cost}

## What was approved, and by whom

${list(approved, "Nothing yet.")}

## What was tested

${t ? `On ${t.rows} real records.\n\n${list(t.passed, "Nothing passed.")}` : without("verification.json") ? `The report is ${KEPT_OUT}.` : "Nothing yet: the draft isn't built and tested."}

## What wasn't tested or didn't pass

${t ? list(t.not, "Every check passed.") : without("verification.json") ? `The report is ${KEPT_OUT}.` : "Everything, until Verify has run."}

## What was learned

${list([...learned, ...c.used.map((x) => `This play used lesson \`${x.id}\`: ${short(x.text)}`)], gates.includes("B") && !c.approvals.some((x) => x.gate === "B") ? "Listed when Gate B is approved." : "Nothing recorded.")}

---

Greenware opened this pull request and updates it when the play passes Gate A, Gate B and publishing. It never merges it: read it, then merge it when you want the play on the main branch. Merging changes nothing in Clay. Start with \`${indexPath(ref)}\`.
`;
  return hidePrivate(body).replace(/\n{3,}/g, "\n\n");
}
