/**
 * What git gets of a play that keeps a file out of it (ORCHID-753). gw copies text from a play's files into its own
 * records as it goes: a finding into the state and a fix list, an error into the log. Those copies stay on this computer
 * with their source. Nothing here looks for names or words: it goes by where a text comes from.
 *
 * Three cases, for a file whose source is kept out:
 * - a file that is a copy stays out whole (`madeFrom`);
 * - the state, the log, the approvals and contract.json have to go, because the play runs on them. Their copy for git
 *   keeps what gw itself decided (stages, ids, times, numbers) and what a person typed, and says of the rest where it is;
 * - everything else goes as it is.
 *
 * The files on this computer are never changed.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { signRecord, verifyRecord } from "./integrity.ts";
import { personsWords } from "./open-decisions.ts";
import { loadPlay, type PlayRef, playDir, readEvents } from "./play.ts";
import type { PlayEvent, PlayState } from "./schemas.ts";

type Without = (file: string) => boolean;

/** Files gw makes of others in the play's folder. `*` stands for the number or time in a name. */
const MADE_FROM: readonly (readonly [RegExp, readonly string[]])[] = [
  [/^questions\.md$/, ["questions.json"]],
  [/^questions-round-\d+\.json$/, ["questions.json"]],
  [/^requirements\.mmd$/, ["requirements.json"]],
  [/^needs-ruling\.md$/, ["requirements.json"]],
  [/^planner-questions\.md$/, ["needs-ruling.md"]],
  [/^audience-counts\.json$/, ["plan.md", "prereqs.json", "audiences.json"]],
  [/^setup\.json$/, ["plan.md", "prereqs.json"]],
  [/^settings\.py$/, ["prereqs.json"]],
  [/^segment-(?:count|saved)\.json$/, ["segment.json"]],
  [/^search-size\.json$/, ["search.json"]],
  [/^deliverables\/workflow\.mmd$/, ["workflow.mmd", "workflow.built.mmd"]],
  [/^feedback\/(?:accepted-)?verify-\d+\.md$/, ["verification.json", "verification.md"]],
  [/^feedback\/(?:accepted-)?audit-\d+\.md$/, ["audit.json", "audit.md"]],
];

/** The files of the play that this one is a copy of, or of a part of. */
export const madeFrom = (file: string): readonly string[] => MADE_FROM.find(([name]) => name.test(file))?.[1] ?? [];

/** What stands where gw would have repeated a kept-out file. */
const AWAY = "left out of git: it may repeat a file of this play that is kept out of it. It is on the computer this play ran on";
const report = (stage: "verify" | "audit") => (stage === "verify" ? "verification.md" : "audit.md");
const see = (stage: "verify" | "audit") => `see ${report(stage)} on the computer this play ran on`;

/** Text files a person reads and gw never quotes from: keeping one out changes nothing else. */
const NOT_QUOTED = /^(?:deliverables\/|ops\.md$|next-time\.json$|build\/|unchanged\.md$)/;

type Data = Record<string, unknown>;
const pick = (d: Data, keys: readonly string[]): Data => Object.fromEntries(keys.flatMap((k) => (d[k] === undefined ? [] : [[k, d[k]]])));
/** Only these keys, and `away` for each of the others in `hidden` that has something in it. */
const keep = (d: Data, keys: readonly string[], hidden: readonly string[] = []): Data => ({
  ...pick(d, keys),
  ...Object.fromEntries(hidden.flatMap((k) => (d[k] === undefined || d[k] === null || (Array.isArray(d[k]) && !(d[k] as unknown[]).length) ? [] : [[k, Array.isArray(d[k]) ? [AWAY] : AWAY]]))),
});
const isData = (x: unknown): x is Data => Boolean(x) && typeof x === "object" && !Array.isArray(x);

/** The notes gw writes in the log: what of each is gw's own or a person's. A note that isn't here loses what it says. */
const NOTES: Readonly<Record<string, (value: unknown) => unknown>> = {
  retired: (x) => (isData(x) ? keep(x, ["by", "from"], ["message"]) : AWAY),
  retirement: (x) => (isData(x) ? keep(x, ["confirmedBy"], ["actions"]) : AWAY),
  carried: (x) => x,
  settled: (x) => x,
  accepted: (x) => (isData(x) ? keep(x, ["stage", "by", "comment", "accepted", "fixed", "buildFixable", "pending"], ["stoppedOn"]) : AWAY),
  stopped: (x) => (isData(x) ? keep(x, ["by", "comment", "from"], ["message"]) : AWAY),
  buildBlocked: (x) => x,
  adopted: (x) => (isData(x) ? keep(x, ["kind", "id"]) : AWAY),
  todoChecks: (x) => (Array.isArray(x) ? x.filter(isData).map((c) => keep(c, ["key", "done", "about"], ["said"])) : AWAY),
  audienceUpdate: (x) => (isData(x) ? keep(x, ["id", "fromHash", "toHash", "savedCount", "reviewedCount"]) : AWAY),
  audienceUpdateUndone: (x) => (isData(x) ? keep(x, ["id", "restored"]) : AWAY),
  engineSignal: (x) => (isData(x) ? keep(x, ["key", "triggerId", "signalId", "runStatus"], ["stopped"]) : AWAY),
  signalRecreate: (x) => (isData(x) ? keep(x, ["key", "by"]) : AWAY),
  ...Object.fromEntries(["rowsCleared", "retryFrom", "clarifyRound", "of", "reason", "readingCorrected", "published", "version", "notASecret", "todoDone", "setup", "agentRan", "goLive", "reload", "from", "to", "change"].map((k) => [k, (x: unknown) => x])),
};

/** `Back to Build: 2 verify findings to fix`: counts, no words of a report. */
const COUNTED = /^Back to Build: \d+ (?:verify|audit) findings? to fix$/;
const message = (text: string) => (COUNTED.test(text) ? text : AWAY);

/** One line of the log as git gets it. A type that isn't here keeps nothing. */
function quietEvent(e: PlayEvent, without: Without): PlayEvent {
  const d = e.data;
  const data = ((): Data => {
    switch (e.type) {
      case "play.created":
      case "stage.started":
        return d;
      case "gate.decided":
      case "gate.reopened":
        return d; // a person's words, and ids
      case "stage.ended":
        return keep(d, ["outcome"], ["errors"]);
      case "stage.retry":
        return keep(d, ["attempt"], ["errors"]);
      case "status.changed":
        return { ...pick(d, ["from", "to"]), ...(typeof d.message === "string" ? { message: message(d.message) } : {}) };
      case "question.answered":
        // The answer before this one can be the agent's own suggestion.
        return without("questions.json") ? keep(d, ["id", "by", "standing", "reading", "ruling"], ["replaced"]) : d;
      case "agent.tool": {
        const input = isData(d.input) ? pick(d.input, ["file_path"]) : {};
        return { ...pick(d, ["name"]), ...(Object.keys(input).length ? { input } : {}) };
      }
      case "agent.result":
        return Object.fromEntries(Object.entries(d).filter(([, v]) => typeof v === "number" || typeof v === "boolean"));
      case "clay.call": {
        const args = Array.isArray(d.args) ? d.args.filter((x): x is string => typeof x === "string") : [];
        const flag = args.findIndex((x) => x.startsWith("-"));
        const words = (flag < 0 ? args : args.slice(0, flag)).filter((x, i) => i < 4 && /^[a-z][a-z-]*$|^[a-z]+_[A-Za-z0-9]+$/.test(x));
        return { args: words, ...pick(d, ["stage", "class", "exitCode", "denied"]) };
      }
      case "note": {
        const note = Object.fromEntries(Object.entries(d).flatMap(([k, v]) => (Object.hasOwn(NOTES, k) ? [[k, NOTES[k]!(v)]] : [])));
        return Object.keys(note).length ? note : { message: AWAY };
      }
      default:
        return { text: AWAY };
    }
  })();
  return { ...e, data };
}

/** The play's state as git gets it: gw can go on from it on another computer. */
function quietState(play: PlayState, without: Without): PlayState {
  const away = (stage: "verify" | "audit") => without(report(stage)) || without(report(stage).replace(".md", ".json"));
  const title = (stage: "verify" | "audit") => (stage === "verify" ? "Verify" : "Audit");
  const ruling = <R extends NonNullable<PlayState["accepted"]>[number]>(r: R): R => {
    if (!away(r.stage)) return r;
    // A stop accepted as a whole has the person's words only; an old play has it all in one line.
    if (r.finding === null) return r.said === undefined ? { ...r, text: `${title(r.stage)}: ${see(r.stage)}` } : r;
    const finding = `${r.finding}: ${see(r.stage)}`;
    return { ...r, text: `${title(r.stage)} ${finding}${r.said ? ` (${r.by ?? "a person"}: ${r.said})` : ""}`, ...(r.findingText === undefined ? {} : { findingText: finding }) };
  };
  const { testedDraft: draft, attention: _, ...rest } = play;
  return {
    ...rest,
    ...(play.statusMessage === undefined ? {} : { statusMessage: message(play.statusMessage) }),
    attempts: play.attempts.map((a) => (a.errors.length ? { ...a, errors: [AWAY] } : a)),
    ...(play.accepted ? { accepted: play.accepted.map(ruling) } : {}),
    ...(play.fixed ? { fixed: play.fixed.map(ruling) } : {}),
    ...(play.unruled ? { unruled: play.unruled.map((u) => (away(u.stage) ? { ...u, findingText: `${u.finding}: ${see(u.stage)}` } : u)) } : {}),
    ...(play.planAsks?.aside && (without("needs-ruling.md") || without("planner-questions.md")) ? { planAsks: { ...play.planAsks, aside: AWAY } } : {}),
    ...(play.blockedAtResearch && without("requirements.json") ? { blockedAtResearch: undefined } : {}),
    ...(draft ? { testedDraft: without("snapshot.json") ? { ...pick(draft, ["workflowId", "snapshotId", "takenAt", "verifiedAt"]) } as typeof draft : draft } : {}),
  };
}

/** A feedback file without what it repeats: "Stopped on: …", and the planner's questions under a person's rulings. Null to leave it out. */
function quietFeedback(file: string, text: string, events: readonly PlayEvent[], without: Without): string | null {
  if (/^feedback\/stop-/.test(file)) {
    const said = events.flatMap((e) => (isData(e.data.stopped) && typeof e.data.stopped.comment === "string" ? [e.data.stopped.comment] : [])).filter((x) => text.trimEnd().endsWith(`\n\n${x.trimEnd()}`)).sort((a, b) => b.length - a.length)[0];
    return said === undefined ? null : `${text.split("\n", 1)[0]}\n\nStopped on: ${AWAY}\n\n${said}\n`;
  }
  if (/^feedback\/gate-A-/.test(file) && ["needs-ruling.md", "planner-questions.md", "spec.md", "requirements.json", "plan.md"].some(without)) {
    return personsWords(text).replace(/^(The plan was approved with these rulings), which answer .*? (Build must follow them where they differ from the plan or spec\.)$/m, "$1. $2");
  }
  return text;
}

/** The to-dos gw adds to a handoff (core/owed.ts), between its two marks. */
const OWED = /(<!-- greenware:open-todos -->\n## [^\n]*\n\n)[\s\S]*?(\n<!-- \/greenware:open-todos -->)/;

/** ops.md and the README when a file they repeat was kept out only after gw had written them. */
function quietHandoff(file: string, text: string, without: Without): string {
  let out = text;
  if (without("setup.json") || without("prereqs.json") || without("plan.md")) out = out.replace(OWED, (_, open: string, close: string) => `${open}- ${AWAY}.${close}`);
  if (file === "ops.md" && without("plan.md")) out = out.replace(/^- Measured credits per run: .*$/m, () => `- Measured credits per run: ${AWAY}`);
  if (file === "ops.md" && without("golive.md")) out = out.replace(/(\n## Went live as\n\n[^\n]*):\n\n(?:- .*\n)+/, (_, said: string) => `${said}. Its edits are ${AWAY}.\n`);
  return out;
}

/**
 * The play's files whose copy in git isn't the one here, as `[path in its folder, text]`, or null for one that stays out.
 * `out`: the play's files that are kept out, with those that say the same.
 */
export function savedCopies(f: Factory, ref: PlayRef, files: readonly string[], out: readonly string[], without: Without): Map<string, string | null> {
  const copies = new Map<string, string | null>();
  if (!out.some((x) => !NOT_QUOTED.test(x))) return copies;
  const dir = playDir(f, ref);
  const json = (x: unknown) => `${JSON.stringify(x, null, 2)}\n`;
  const raw = (file: string) => readFileSync(join(dir, file), "utf8");
  const events = readEvents(f, ref);
  const put = (file: string, text: string | null) => {
    if (text !== raw(file)) copies.set(file, text);
  };
  /** One that isn't the JSON it should be stays here whole: what it repeats can't be told. */
  const putJson = (file: string, change: (record: Data) => string | null) => {
    let record: unknown = null;
    try {
      record = JSON.parse(raw(file));
    } catch {}
    put(file, isData(record) ? change(record) : null);
  };
  for (const file of files) {
    if (without(file) || !existsSync(join(dir, file))) continue;
    if (file === "state.json") put(file, json(signRecord(f.root, JSON.parse(JSON.stringify(quietState(loadPlay(f, ref), without))) as Data)));
    else if (file === "events.jsonl") put(file, events.map((e) => `${JSON.stringify(quietEvent(e, without))}\n`).join(""));
    else if (file.startsWith("feedback/")) put(file, quietFeedback(file, raw(file), events, without));
    else if (file === "published.json") {
      if (without("golive.md")) putJson(file, (r) => (isData(r.goLive) && r.goLive.edits !== undefined ? json({ ...r, goLive: { ...pick(r.goLive, ["testedSnapshotId"]), note: AWAY } }) : raw(file)));
    } else if (file === "ops.md" || file === "deliverables/README.md") put(file, quietHandoff(file, raw(file), without));
    else if (/^approvals\/[AB]\.json$/.test(file) && (without("prereqs.json") || without("plan.md"))) {
      // Signed again only when gw signed the one here: an approval somebody wrote or changed by hand never gets a signature.
      putJson(file, (r) => {
        const { tableConsent: _t, fieldBudgetWaiver: _b, fieldMapWaiver: _m, acknowledgedTodos: _a, ...rest } = r;
        return verifyRecord(f.root, r) ? json(signRecord(f.root, rest)) : null;
      });
    } else if (file === "contract.json" && (without("verification.json") || without("verification.md"))) {
      // Verify's evidence stands next to each assertion, for people to read. The verdict stays; no gate is bound to either.
      putJson(file, (c) => (Array.isArray(c.assertions) ? json({ ...c, assertions: c.assertions.map((a) => (isData(a) ? pick(a, Object.keys(a).filter((k) => k !== "verdictEvidence")) : a)) }) : raw(file)));
    }
  }
  return copies;
}
