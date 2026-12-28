import { resetHeld } from "./engine.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { failedOnDisk } from "./failed-checks.ts";
import { nowIso } from "./fsutil.ts";
import { loadApproval } from "./gates.ts";
import { withPlayLease } from "./lease.ts";
import { appendEvent, assertNotRetired, loadPlay, type PlayRef, refString, setStatus } from "./play.ts";
import { refuseInStage } from "./questions.ts";
import { oneLine } from "./reasons.ts";
import { awaitingRuling } from "./rulings.ts";
import type { PlayState } from "./schemas.ts";
import { snapshotOf } from "./snapshot.ts";
import { provenSoFar, roundOf } from "./test-sample.ts";
import { reportHash } from "./verify-evidence.ts";

/**
 * A person lets Verify go on testing the draft it has tested (`gw test-more`, ORCHID-799): from Gate B, or where Verify
 * stopped. What it proved on this draft stands, with the runs behind it, and no build loop is used. `credits` are added
 * to what this play's tests may use, for this play only.
 */
export function testMore(f: Factory, ref: PlayRef, d: { credits?: number; by?: string }): PlayState {
  refuseInStage("Testing more");
  if (d.credits !== undefined && (!Number.isInteger(d.credits) || d.credits < 1)) throw new FactoryError("--credits takes a whole number of credits, 1 or more");
  // Read, checked and changed under one hold of the play, so a second call at the same time adds nothing.
  return withPlayLease(f, ref, () => {
    const found = loadPlay(f, ref);
    const name = refString(ref);
    assertNotRetired(found, "be tested more");
    const stopped = found.stage === "verify" && (found.status === "manual" || found.status === "blocked");
    if (found.deliverable !== "workflow" || !snapshotOf(f, found) || !(stopped || (found.stage === "gate_b" && found.status === "gate"))) {
      throw new FactoryError(`${name} is ${found.stage} · ${found.status}; test-more goes on with the tests of a workflow that waits at Gate B, or that Verify stopped on`);
    }
    const ruling = stopped ? awaitingRuling(f, found) : [];
    if (ruling.length) throw new FactoryError(`${name} waits for your ruling on ${ruling.map((x) => x.id).join(", ")} first: gw accept ${name} --comment "<ruling>"`);
    const last = found.gateFeedback?.goesOn;
    // A report Verify was refused proves nothing, so what an earlier one proved is what stands.
    const accepted = !!found.verifiedReportHash && found.verifiedReportHash === reportHash(f, found);
    const failedChecks = failedOnDisk(f, found, loadApproval(f, ref, "A")?.at);
    const kept = accepted ? provenSoFar(f, { ...found, failedChecks }) : { runs: last?.runs ?? [], proven: last?.proven ?? [] };
    // Rows a person required count until a report with them was accepted, as after any other ruling.
    const rowIds = found.verifiedReportHash ? [] : found.gateFeedback?.rowIds ?? [];
    const since = last ? last.since : found.gateFeedback?.at;
    const by = d.by ?? process.env.USER ?? "human";
    const at = nowIso();
    const proven = kept.proven.length;
    // Saved once, with its message: a play cut off between two saves would say it is at a gate it has left, or have no credits.
    const save = (play: PlayState): PlayState => setStatus(f, {
      ...play,
      failedChecks,
      stage: "verify",
      ...(d.credits ? { testCredits: [...(play.testCredits ?? []), { credits: d.credits, by, at }] } : {}),
      gateFeedback: { at, rowIds, buildPending: false, gate: "B", goesOn: { ...(since ? { since } : {}), ...kept } },
      autoApprove: undefined,
      testedDraft: undefined,
      verifiedReportHash: undefined,
      auditedHashes: undefined,
    }, "ready", `Testing goes on${d.credits ? ` with ${d.credits} more credits` : ""}: ${proven ? `${proven} check${proven === 1 ? "" : "s"} proven so far ${proven === 1 ? "stays" : "stay"} proven` : "nothing was proven yet"}`);
    // The retry knows every stop that may not be passed this way.
    const play = stopped ? resetHeld(f, ref, undefined, undefined, { save }) : save(found);
    // After the save, so the history never tells of credits the play doesn't have.
    appendEvent(f, ref, "note", { testMore: { by, ...(d.credits ? { credits: d.credits } : {}), kept: kept.proven.map((x) => x.id) }, retryFrom: "verify" }, found.stage);
    return play;
  });
}

/** What the tests `gw test-more` starts may spend at most, and in which Clay workspace. */
export function testMoreSpend(f: Factory, ref: PlayRef): { credits: number; workspace: string } {
  const play = loadPlay(f, ref);
  const snap = snapshotOf(f, play);
  const { clayWorkspaceId: id, clayWorkspaceName: name } = loadClient(f, ref.client);
  return { credits: snap ? Math.floor(roundOf(f, play, snap).left) : 0, workspace: name ? `"${oneLine(name)}" (${id ?? "no id"})` : (id ?? "not set") };
}
