import { userInfo } from "node:os";
import { clayReads, clayx, type ClayCallResult, errorEnvelope, lookAtPending, nameNow, notFound, type Readback, settlePending, WorkspaceSharedError } from "../clay/clayx.ts";
import { DESTRUCTIVE_ACTIONS, ownedResources, personActionDenial } from "../clay/actions.ts";
import { carryOut, contradicted, followed, lateLine } from "../clay/answers.ts";
import { classify } from "../clay/classes.ts";
import { workflowLiveness } from "../clay/liveness.ts";
import { foundLine } from "../clay/made-by.ts";
import { type FactoryResource, loadResources, markResourceRetired, workflowScope } from "../clay/resources.ts";
import { sha256 } from "./fsutil.ts";
import { recordProblem, shownSnapshot, snapshotOf } from "./snapshot.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { acquireLease, newRunId, PlayBusyError } from "./lease.ts";
import { checkedStart } from "./live-lists.ts";
import { ownJudgment } from "./said-done.ts";
import { readLedger } from "./ledger.ts";
import { appendEvent, loadPlay, type PlayRef, readEvents, refString, setStatus } from "./play.ts";
import { stillOpen } from "./still-open.ts";

export interface PersonActionOptions {
  /** Ids the person acknowledged the factory doesn't own (`gw action --acknowledge-unowned <id>`). */
  acknowledgeUnowned?: readonly string[];
  /** What a person answered yes to at the terminal (`PersonNeeded.shown`). In-process only: no flag sets it. */
  agreed?: string;
  /** Prints what is said without a question. */
  say?: (line: string) => void;
}

function failure(args: string[], result: ClayCallResult, exitCode: number, code: string, message: string): ClayCallResult {
  return { ...result, exitCode, stdout: "", stderr: errorEnvelope(code, message), json: undefined, classified: classify(args) };
}

/** One confirmed action, without the play lease (retire holds it for its whole batch). */
function performAction(f: Factory, ref: PlayRef, args: string[], opts: PersonActionOptions & { liveChecked?: true }): ClayCallResult {
  const client = loadClient(f, ref.client);
  const path = classify(args).path;
  const command = path.join(" ");
  const o = { factory: f, client, stage: "human" as const, play: ref, mode: f.config.clay, personConfirmed: true as const, acknowledgedUnowned: opts.acknowledgeUnowned };
  // Only a request the scoping rules accept gets the live checks; clayx denies and records the rest itself.
  if (!personActionDenial(f, ref, path, args, opts.acknowledgeUnowned)) {
    if (DESTRUCTIVE_ACTIONS.has(command) && !opts.liveChecked) {
      const blockers = [...workflowScope(f, client, ref).ids].flatMap((id) => workflowLiveness(f, ref, client, id, "No action was performed.").blocker ?? []);
      if (blockers.length) throw new FactoryError(`${blockers.join(" ")} No action was performed.`);
    }
    args = checkedStart(f, ref, path, args, { acknowledged: opts.acknowledgeUnowned, agreed: opts.agreed, say: opts.say });
    if (command === "audiences fields delete") {
      const id = args[path.length]!;
      const impact = clayx(["audiences", "fields", "segments", id, ...args.slice(path.length + 1)], { ...o, personConfirmed: undefined });
      const body = impact.json as { data?: unknown; segments?: unknown } | undefined;
      const rows = Array.isArray(impact.json) ? impact.json : (body?.data ?? body?.segments);
      if (impact.exitCode !== 0 || !Array.isArray(rows)) {
        throw new FactoryError(`Cannot read which saved audiences use field ${id}, so deleting it could silently rewrite them. No action was performed. ${impact.stderr.trim()}`);
      }
      if (rows.length) {
        const names = rows.slice(0, 5).map((r) => (r as { name?: string; id?: string })?.name ?? (r as { id?: string })?.id ?? "?").join(", ");
        throw new FactoryError(`Field ${id} is used by ${rows.length} saved audience(s) (${names}); Clay would drop its clauses from their filters. Change those audiences in Clay first. No action was performed.`);
      }
    }
  }
  const result = clayx(args, o);
  if (result.exitCode !== 0 || command !== "schedules create") return result;
  // A new Clay schedule starts active: pause it before anyone can rely on it.
  const id = (result.json as { id?: unknown } | undefined)?.id;
  if (typeof id !== "string") {
    return failure(args, result, 2, "validation_error", "Clay created a schedule but returned no id, so it could not be paused or recorded. Find it in Clay and pause it before doing anything else.");
  }
  const pause = clayx(["schedules", "update", id, "--input", '{"status":"paused"}'], o);
  if (pause.exitCode !== 0) {
    return failure(args, result, 2, "validation_error", `Schedule ${id} was created, is recorded for this play, and is still active: pausing it failed (${pause.stderr.trim() || `exit ${pause.exitCode}`}). Pause it in Clay now.`);
  }
  return result;
}

export function runPersonAction(f: Factory, ref: PlayRef, args: string[], confirmed: boolean, opts: PersonActionOptions = {}): ClayCallResult {
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("Workspace actions must be run by a person outside a stage session.");
  if (!confirmed) throw new FactoryError("Review the play and exact Clay arguments, then pass --confirm before -- to run this action.");
  const lease = acquireLease(f, ref, newRunId());
  if ("busy" in lease) throw new PlayBusyError(ref, lease.busy);
  try {
    if (loadPlay(f, ref).status === "running") throw new FactoryError(`${ref.client}/${ref.id} is running a stage; stop it with gw stop before running a workspace action on it.`);
    carryOut(f, loadClient(f, ref.client));
    return performAction(f, ref, args, opts);
  } finally {
    lease.release();
  }
}

/** What is said of a create nothing in Clay is left to take for. gw knows only that nothing has that name now. */
function goneLine(r: FactoryResource, seen: Extract<Readback, { state: "gone" }>, confirm: boolean): string {
  const name = JSON.stringify(r.name);
  if (seen.said) return `A person recorded that the create of ${r.kind} ${name} made nothing, so whatever has that name in Clay stays as it is.`;
  if (seen.theirs) return `${seen.theirs.join(", ")} has the name of the ${r.kind} ${name}, and a person recorded that it isn't this play's, so it stays as it is. Clay shows no other one of that name.`;
  const none = seen.older ? `${seen.older.map((x) => x.id).join(", ")} of that name was in Clay before the create of ${r.kind} ${name}, so it stays as it is, and nothing else has that name now.`
    : `Clay shows no ${r.kind} named ${name} now, and the create of it got no clear answer.`;
  return `${none} ${confirm ? "Greenware no longer looks for it. If somebody renamed what the create made, change that in Clay yourself." : `If somebody renamed what the create made, give it the name ${name} again in Clay, then run this again. Once you confirm, Greenware no longer looks for it.`}`;
}

/**
 * Creates whose question gw closed because nothing of that name could be the play's (`settlePending` keeps the note). The play made
 * another one then, and the first may be there under a new name.
 */
function stillOutThere(f: Factory, ref: PlayRef, all: FactoryResource[]): string[] {
  const ledger = readLedger(f, ref.client);
  const said = new Map([...ledger.resolved, ...ledger.calls].flatMap((c) => (c.callId && c.resolution ? [[c.callId, c.resolution.outcome] as const] : [])));
  const notes = readEvents(f, ref).flatMap((e) => {
    const d = (e.data as { dropped?: { kind?: string; name?: string; call?: string; sent?: string } } | undefined)?.dropped;
    return d?.kind && !(d.call && (said.get(d.call) === "did-not-happen" || all.some((r) => r.fromCall === d.call || r.call === d.call))) ? [d] : [];
  });
  return [...new Map(notes.map((d) => [d.call ?? `${d.kind} ${d.name} ${d.sent}`, d])).values()].map((d) => {
    const runs = d.kind === "field" || d.kind === "audience" ? "still be there" : "still be running";
    return `Look in Clay for ${/^a/.test(d.kind!) ? "an" : "a"} ${d.kind} that was named ${JSON.stringify(d.name ?? "")}: an earlier create of it${d.sent ? ` (sent ${d.sent.slice(0, 16).replace("T", " ")} UTC)` : ""} got no clear answer, and Greenware stopped looking when Clay showed none of that name that could be this play's. What it made may ${runs} under another name, and Greenware doesn't change it.${d.call && !said.has(d.call) ? ` If the create made nothing: gw client resolve-call ${ref.client} ${d.call} did-not-happen` : ""}`;
  });
}

/**
 * `gw retire`: preview, then (with --confirm) clean up every Clay resource the play's registry entries name.
 * Confirming retires the play first, so nothing resumes it while cleanup is half done; rerunning `gw retire
 * --confirm` resumes, skipping entries already retired and treating a resource Clay no longer has as done. Each is shown
 * under the name Clay has for it now, so a person sees what they change; what can't be shown isn't changed.
 *
 * The preview records nothing: whose something is, is settled only once every check of the confirmed run has passed.
 * `shown`: the code the preview printed. It stands for what the person saw, so a name that changed since stops the run.
 */
export function retirePlay(f: Factory, ref: PlayRef, confirm: boolean, shown?: string): string[] {
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("Retirement must be run by a person outside a stage session.");
  const lease = acquireLease(f, ref, newRunId());
  if ("busy" in lease) throw new PlayBusyError(ref, lease.busy);
  try {
    let play = loadPlay(f, ref);
    const client = loadClient(f, ref.client);
    const read = { factory: f, client, stage: "human" as const, play: ref, mode: f.config.clay };
    const lines: string[] = [];
    const blockers: string[] = [];
    const left: string[] = [];
    const looks: { pending: FactoryResource; seen: Readback }[] = [];
    // The person's word comes first: carried out before Clay is read or changed, or stopped here. The preview only goes by it.
    const late = (confirm ? carryOut(f, client) : followed(f, client).late).filter((x) => x.resource.play === refString(ref));
    for (const { resource: r } of ownedResources(f, ref)) {
      if (!r.pending || r.retiredAt) continue;
      const found = lookAtPending(read, r);
      looks.push({ pending: r, seen: found });
      // Another client's workspace: stop before any other Clay call, preview included. The pending entry stays.
      if (found.state === "refused") throw new WorkspaceSharedError(`${found.result.denied ?? "The client's Clay workspace is shared with another client."} No cleanup was performed.`);
      if (found.state === "adopted") lines.push(`Found ${r.kind} ${found.resource.id} (${r.name}), left by a create that timed out.`);
      else if (found.state === "gone") lines.push(goneLine(r, found, confirm));
      else if (found.state === "ambiguous") blockers.push(`Clay holds several ${r.kind} resources named ${JSON.stringify(r.name)} after a create that got no clear answer: ${found.found.map(foundLine).join("; ")}. ${found.ask}.`);
      else left.push(`Unconfirmed ${r.kind} create${r.name ? ` named ${JSON.stringify(r.name)}` : ""}: ${found.reason}. ${found.ask ? `Nothing was done to it. ${found.ask}` : "Look for it in Clay"}.`);
    }
    const taking = looks.flatMap(({ seen }) => (seen.state === "adopted" ? [seen.resource] : []));
    left.push(...stillOutThere(f, ref, [...loadResources(f, client), ...taking]));
    const resources = ownedResources(f, ref, taking).filter(({ resource: r }) => !r.pending);
    // Nothing of a live workflow is taken down on a record that can't be read. An unfinished play goes by resources.json.
    const finished = play.status === "done" && play.deliverable === "workflow";
    const snap = finished ? snapshotOf(f, ref) : shownSnapshot(f, ref);
    const problem = finished ? undefined : recordProblem(f, play);
    if (problem) lines.push(`Greenware can't tell which workflow this play's last Build recorded: ${problem}. What follows comes from its list of what it made (resources.json) alone, so look in Clay for anything else this play made.`);
    if (finished && !snap) throw new FactoryError("Cannot verify the signed workflow snapshot for this completed play. No cleanup was performed.");
    if (snap && !resources.some(({ resource: r }) => r.kind === "workflow" && r.id === snap.workflowId)) {
      throw new FactoryError(`Cannot establish ownership of the reviewed workflow ${snap.workflowId} in resources.json. No cleanup was performed.`);
    }
    const writes: Array<{ args: string[]; kind: "audience" | "field" | "signal" | "schedule"; id: string }> = [];
    const clay = clayReads(read);
    const lists = new Map<string, Record<string, unknown>[] | null>();
    const plain = (name: string) => JSON.stringify(name.replace(/\s+/g, " ").slice(0, 80)).slice(1, -1);
    /** Each thing this changes, with the name Clay has for it, as this run shows it. */
    const names: string[] = [];
    let renamed: string | undefined;
    /** What nobody has confirmed to be this play's, as the person is told. */
    const open: string[] = [];
    for (const x of late) {
      // It stays as it is, so the person has to find it in Clay, and to know whether it is running.
      const r = x.resource;
      const now = nameNow(clay, r, lists);
      const shows = "name" in now ? `Clay shows it as "${plain(now.name)}"${now.state ? `, ${now.state} now` : ["field", "audience", "workflow"].includes(r.kind) ? "" : ", and doesn't say whether it runs"}.` : "gone" in now ? "Clay no longer lists it." : `Greenware couldn't read its name and state (${now.unread.replace(/\.$/, "")}), so look at it in Clay.`;
      const line = `${lateLine(x)}. ${shows}`;
      lines.push(line);
      if (!r.retiredAt) open.push(line);
    }
    /** ` (Tier)`: its name in Clay. `changes`: this retires it, so it must be read. */
    const called = (r: FactoryResource, changes = false): string => {
      const now = nameNow(clay, r, lists);
      const name = "name" in now ? now.name : null;
      if (changes) names.push(JSON.stringify([r.kind, r.id, name]));
      if (changes && name !== null && name !== r.name) renamed ??= `Clay calls ${r.kind} ${r.id} "${plain(name)}" now${r.name ? `, and Greenware recorded it as "${plain(r.name)}"` : ""}`;
      const was = r.name ? `; Greenware recorded it as ${plain(r.name)}` : "";
      if ("name" in now) return now.name === r.name ? ` (${plain(now.name)})` : ` (${plain(now.name)}${was})`;
      if ("gone" in now) return ` (no longer in Clay's list${was})`;
      if (changes) blockers.push(`Greenware couldn't read what Clay calls ${r.kind} ${r.id} now: ${now.unread.replace(/\.$/, "")}. It changes nothing it can't show you, so run gw retire again once that is settled.`);
      return ` (its name in Clay couldn't be read${was})`;
    };
    if (play.status !== "stopped" && play.status !== "done" && play.status !== "retired") blockers.push("Stop this play with gw stop before retiring its resources.");
    // A version that goes live after this would run on audiences and fields that are gone.
    for (const x of stillOpen(f, play)) {
      const line = `${x.what}. ${x.unread ? "If it is still open in Clay, deny it there before you confirm" : `${x.todo}. Then run gw retire again`}.`;
      if (!x.unread) blockers.push(line);
      else {
        open.push(line);
        if (!confirm) lines.push(line);
      }
    }
    const done = resources.filter(({ resource: r }) => r.retiredAt).length;
    if (done) lines.push(`Already retired: ${done} resource(s).`);
    const deleted = new Set<string | undefined>();
    for (const { resource: r, keep } of resources) {
      if (r.retiredAt) continue;
      const against = contradicted(f, client, r);
      const judged = against ? `${against}. Look at it in Clay before you confirm.` : ownJudgment(f, ref.client, r) ?? (taking.includes(r) && !r.fromCall ? `Greenware judges ${r.kind} ${r.id} to be this play's own from its name and the time it was created. If it isn't, give it another name in Clay before you confirm.` : null);
      if (judged) open.push(judged);
      if (judged && !confirm) lines.push(judged);
      if (keep) lines.push(`Keep ${r.kind} ${r.id}${called(r)}: ${keep}.`);
      else if (r.kind === "workflow") {
        const { blocker, gone } = workflowLiveness(f, ref, client, r.id, "No cleanup was performed.");
        if (blocker) blockers.push(blocker);
        else if (gone) {
          deleted.add(r.id);
          lines.push(`Workflow ${r.id}${r.name ? ` (${plain(r.name)})` : ""} was deleted in Clay: nothing to do there.`);
        }
        else lines.push(`Keep unpublished workflow ${r.id}${called(r)}.`);
      } else if ((r.kind === "node-group" || r.kind === "alert") && deleted.has(r.workflowId)) lines.push(`${r.kind === "alert" ? "Alert" : "Node group"} ${r.id}${r.name ? ` (${plain(r.name)})` : ""} went with its workflow ${r.workflowId}.`);
      else if (r.kind === "node-group") lines.push(`Keep node group ${r.id}${called(r)} with its workflow ${r.workflowId ?? "(unknown)"}.`);
      else if (r.kind === "alert") lines.push(`Keep alert ${r.id}${called(r)} with its workflow ${r.workflowId ?? "(unknown)"}.`);
      else if (r.kind === "audience") {
        lines.push(`Archive audience ${r.id}${called(r, true)}.`);
        writes.push({ args: ["audiences", "archive", r.id], kind: "audience", id: r.id });
      } else if (r.kind === "field" && (r.entityType === "people" || r.entityType === "companies")) {
        lines.push(`Hide ${r.entityType} field ${r.id}${called(r, true)}; preserve its values.`);
        writes.push({ args: ["audiences", "fields", "update", r.id, "--entity-type", r.entityType, "--hidden", "true"], kind: "field", id: r.id });
      } else if (r.kind === "signal") {
        lines.push(`Pause signal ${r.id}${called(r, true)}.`);
        writes.push({ args: ["signals", "pause", r.id], kind: "signal", id: r.id });
      } else if (r.kind === "schedule") {
        lines.push(`Pause schedule ${r.id}${called(r, true)}.`);
        writes.push({ args: ["schedules", "update", r.id, "--input", '{"status":"paused"}'], kind: "schedule", id: r.id });
      } else if (r.kind === "routine" || r.kind === "function") {
        left.push(`Still live in Clay: ${r.kind} ${r.id}${called(r)}. The Clay CLI cannot remove it; remove it in Clay if it should go.`);
      } else throw new FactoryError(`Cannot retire ${r.kind} ${r.id}: invalid kind or entity type in resources.json. No cleanup was performed.`);
    }
    const code = sha256([...names.sort(), ...open.sort(), ...writes.map((w) => w.args.join(" ")).sort()]).slice(0, 6);
    const command = `gw retire ${refString(ref)}`;
    if (!confirm) return [...lines, ...blockers, ...left, `Preview only: nothing was changed. ${blockers.length ? "Settle what is in the way, then run it again." : `Review the names and the IDs, then confirm exactly these: ${command} --confirm --shown ${code}`}`];
    if (blockers.length) throw new FactoryError(`${blockers.join(" ")} No cleanup was performed.`);
    if (shown !== undefined && shown !== code) throw new FactoryError(`What Clay shows isn't what the preview showed you: something was renamed, added or removed since. No cleanup was performed. Look again: ${command}`);
    // Without the code, nothing says that the person saw another name than the one gw recorded.
    if (shown === undefined && renamed) throw new FactoryError(`${renamed}. No cleanup was performed. Look at it first: ${command} shows it, and prints the command that confirms it.`);
    if (shown === undefined && open.length) throw new FactoryError(`${open.map((x) => x.replace(/\.?$/, ".")).join(" ")} No cleanup was performed. Look at it first: ${command} shows it, and prints the command that confirms it.`);
    for (const { pending, seen } of looks) settlePending(read, pending, seen);
    const by = userInfo().username;
    if (play.status !== "retired") {
      appendEvent(f, ref, "note", { retired: { by, from: play.status, message: play.statusMessage ?? null } }, play.stage);
      play = setStatus(f, play, "retired", `Retired by ${by}: cleaning up its Clay resources`);
    }
    for (const w of writes) {
      let why: string;
      try {
        const result = performAction(f, ref, w.args, { liveChecked: true });
        if (result.exitCode === 0 || notFound(result)) {
          markResourceRetired(f, client, w.kind, w.id);
          continue;
        }
        why = result.stderr.trim() || `Clay exit ${result.exitCode}`;
      } catch (e) {
        // Clay is asked again before each change, also about the client's other plays, and that read can fail halfway.
        why = (e as Error).message;
      }
      throw new FactoryError(`Retirement stopped at ${w.args.join(" ")}: ${why.replace(/\.$/, "")}. Earlier successful actions are in the ledger. Inspect Clay, then run ${command} again and the command it prints to resume; finished resources are skipped.`);
    }
    setStatus(f, play, "retired", `Retired by ${by}${left.length ? `; ${left.length} resource(s) left in Clay` : ""}`);
    appendEvent(f, ref, "note", { retirement: { confirmedBy: by, actions: writes.map((w) => w.args) } });
    return [
      ...lines,
      ...left,
      `Retirement cleanup ${left.length ? "finished for what Greenware can change" : "complete"}: ${writes.length} action(s). The play is retired; its history is preserved.`,
    ];
  } finally {
    lease.release();
  }
}
