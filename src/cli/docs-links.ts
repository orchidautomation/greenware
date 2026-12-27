/**
 * The `docs:` line every human error carries: the troubleshooting entry that matches the message, or the
 * page itself when nothing does. Keep these patterns in step with the headings in
 * docs/reference/troubleshooting.mdx; test/cli-docs.test.ts checks every anchor exists.
 */

export const DOCS_BASE = "https://docs.greenware.sh/reference/troubleshooting";

const ENTRIES: readonly [RegExp, string][] = [
  [/^No factory yet\b/, "no-factory-yet"],
  [/^Your factory was at\b/, "your-factory-was-at--but-it-isnt-there-now"],
  [/^HOME isn't set\b/, "home-isnt-set"],
  [/^Unknown client .*: that isn't a valid client id\b/, "unknown-client--that-isnt-a-valid-client-id"],
  [/^(Unknown client|Name the client before the idea|The client goes first)\b/, "unknown-client--did-you-mean"],
  [/looks like it holds .* so nothing was (saved|accepted)/, "this-idea-looks-like-it-holds--so-nothing-was-saved"],
  [/would put .* Clay login in .* where git would commit it/, "-would-put-s-clay-login-in--where-git-would-commit-it"],
  [/(is|are) left from an earlier client\b/, "gw-client-add-says-an-id-still-has-an-earlier-clients-files"],
  [/^factory\.yaml in .* is invalid\b/, "factoryyaml--is-invalid"],
  [/^(GW_CLAY|GW_RUNNER) must be one of\b/, "gw_clay-must-be-one-of-live-twin-exit-2"],
  [/^the disk is full\b/, "the-disk-is-full-couldnt-write-in"],
  [/^no permission to use\b|is on a read-only disk/, "no-permission-to-use"],
  [/changed since you last saw (it|them|the questions)\b|is a question you haven't been shown/, "q1-changed-since-you-last-saw-it"],
  [/Its idea is being read again, so its questions may change/, "its-idea-is-being-read-again-so-its-questions-may-change"],
  [/can't be hidden while it is damaged|(plays|clients)\/\S+ (is not valid|doesn't match its schema)|is missing, though the rest of the|is a folder where a file should be|is a link to a file that isn't there/, "a-play-or-a-client-is-damaged"],
  [/^The notice about \S+ did not reach\b/, "the-notice-about--did-not-reach-slack-or-the-desktop"],
  [/^Clay unavailable\b/, "a-stage-is-blocked-with-clay-unavailable"],
  [/^workspace_unpinned\b/, "workspace_unpinned"],
  [/workspace check failed|workspace_mismatch/, "workspace-check-failed--workspace_mismatch-exit-78"],
  [/^workspace_check_unavailable\b/, "workspace_check_unavailable-exit-82"],
  [/clay_session_expired|Clay session expired/, "clay-session-expired--clay_session_expired-exit-78"],
  [/workspace\.json can't be used/, "workspacejson-cant-be-used-a-stage-stops-or-gw-doctor-reports-it"],
  [/^Not saved: (?:this isn't the profile you read|the profile stated for .* changed since you read it|say which profile you read)|^--expect wants the 12-character hash gw client icp|^Not saved: --expect [0-9a-f]+ says yes to/, "gw-client-icp-not-saved-this-isnt-the-profile-you-read"],
  [/^Not saved: it would target /, "gw-client-icp-not-saved-it-would-target--which-the-profile-rules-out"],
  [/^Not saved: a play couldn't run this profile/, "gw-client-icp-not-saved-a-play-couldnt-run-this-profile"],
  [/has no standards\.proposed\.json/, "has-no-standardsproposedjson"],
  [/^Nothing was saved: (?:the sheet has no line|a correction names|(?:fields|rules)\.\S+: |.*(?:is a field of .*; say which|has no correction after|is corrected twice|is on the sheet twice|is somebody's contact detail))/, "nothing-was-saved-the-sheet-has-no-line--or--holds-no-value"],
  [/is not waiting at Gate [AB]/, "is-not-waiting-at-gate-a"],
  [/--from .* would undo an approved gate/, "from--would-undo-an-approved-gate"],
  [/^--from takes a play that waits for you/, "from-takes-a-play-that-waits-for-you-to-say-which-client-it-is-for"],
  [/^The move of \S+ to \S+ was cut short/, "the-move-of--was-cut-short"],
  [/^Nothing was approved: (an audience cut has|audience cuts have) become empty/, "nothing-was-approved-an-audience-cut-has-become-empty-since-you-were-shown-the-counts"],
  [/is a person's to decide, so nothing was changed/, "-is-a-persons-to-decide-so-nothing-was-changed"],
  [/^Nothing was approved: --[a-z-]+ .* could mean a wait, a limit or a no/, "nothing-was-approved--could-mean-a-wait-a-limit-or-a-no"],
  [/^(?:A ruling needs more than an acknowledgement .*)?Gate A has decisions only you can make/, "gate-a-has-decisions-only-you-can-make"],
  [/^Nothing was approved: .* still needs? your decision, and approving/, "nothing-was-approved--still-needs-your-decision"],
  [/^Nothing was approved: .* (isn't a plain yes|asks for a wait)/, "nothing-was-approved--isnt-a-plain-yes"],
  [/^Nothing was approved or sent back: --approve covers/, "nothing-was-approved-or-sent-back-approve-covers-the-plan-limit-line-only"],
  [/doesn't say what (to change|was read wrong)/, "-doesnt-say-what-to-change-or--doesnt-say-what-was-read-wrong"],
  [/needs more than an acknowledgement/, "-needs-more-than-an-acknowledgement"],
  [/must be real text, so nothing was recorded|is a blank to fill in, not an idea/, "-must-be-real-text-so-nothing-was-recorded"],
  [/^Q\d+ (stays open|keeps its answer)/, "q1-stays-open-or-q1-keeps-its-answer"],
  [/approvals\/[AB]\.json is empty, cut short or not JSON/, "approvalsajson-is-empty-cut-short-or-not-json"],
  [/wasn't paused by gw pause/, "-wasnt-paused-by-gw-pause-so-there-is-nothing-for-gw-resume-to-start"],
  [/changed in Clay while you were deciding/, "-changed-in-clay-while-you-were-deciding-so-nothing-was-started"],
  [/^the pause record of /, "the-pause-record-of--cant-be-trusted-or-cant-be-read"],
  [/so there is nothing to pause$/, "-hasnt-published-anything-that-runs-in-clay-so-there-is-nothing-to-pause"],
  [/^published\.json names .* but (the signed snapshot|Publish's receipt) names/, "publishedjson-names--but-the-signed-snapshot-names--or-publishs-receipt"],
  [/^only published\.json says which workflow/, "only-publishedjson-says-which-workflow--runs-gw-pause"],
  [/^Opt-out lists not checked/, "opt-out-lists-not-checked-gw-resume-gw-action"],
  [/still holds the old one.*No action was performed|which opt-out lists would be used/, "still-holds-the-old-one--no-action-was-performed-gw-action"],
  [/can't be resumed/, "-cant-be-resumed-yet-or-cant-be-resumed-gw-resume"],
  [/its publish record (can't be read|names no live)/, "its-publish-record-cant-be-read-names-no-live-workflow-is-missing-or-is-still-to-come-gw-check"],
  [/reopen is for blocked, manual or stopped plays|hasn't passed Gate A yet/, "reopen-is-for-blocked-manual-or-stopped-plays-or-hasnt-passed-gate-a-yet"],
  [/This play is finished|is already published|may already be published/, "this-play-is-finished-or-is-already-published"],
  [/changed after (Gate B|Build)|no longer matches the cut|predates the draft freeze/, "publish-failed-the-draft-changed-after-gate-b"],
  [/signing secret \(\.greenware\/secret\) is damaged/, "the-factorys-signing-secret-greenwaresecret-is-damaged"],
  [/signing secret \(\.greenware\/secret\) can't be read/, "the-factorys-signing-secret-greenwaresecret-cant-be-read"],
  [/signing secret \(\.greenware\/secret\) is missing/, "the-factorys-signing-secret-greenwaresecret-is-missing"],
  [/may have been accepted by Clay/, "publish-says-may-have-been-accepted-by-clay"],
  [/signature doesn't verify|failed signature verification/, "setupjson-failed-signature-verification-edited-by-hand"],
  [/\.greenware\/secret/, "your-factory-in-git"],
  [/no build loop left|build loops without passing verify/, "a-play-stopped-with-n-build-loops-without-passing-verify"],
  [/failed with the same errors as attempt/, "attempt-2-failed-with-the-same-errors-as-attempt-1"],
  [/contract names no pathNode/, "a-play-is-blocked-with-the-contract-names-no-pathnode"],
  [/names pathNode .*(which no row of plan\.md's|which fits more than one of the plan's names)/, "plan-fails-with-names-pathnode--which-no-row-of-planmds-graph-table-names"],
  [/sets the run mode to .* at go-live|has the live-run check test the run mode/, "plan-fails-golivemd-line--sets-the-run-mode-to"],
  [/holdouts? whose gold data was missing at Gate A/, "gate-b-a2-is-a-holdout-whose-gold-data-was-missing-at-gate-a"],
  [/golive\.md can't be applied as written/, "a-play-past-gate-a-is-blocked-golivemd-cant-be-applied-as-written--no-stage-ran"],
  [/^busy\b|is already running/i, "busy-exit-4"],
  [/Gate A needs gold data/, "gate-a-needs-gold-data"],
  [/^Gate A (?:changed since you reviewed it|has no record of showing you its list)/, "gate-a-changed-since-you-reviewed-it"],
  [/^Gate A has something to show you/, "gate-a-has-something-to-show-you-before-you-say-yes"],
  [/^Someone changed the saved audience|Clay didn't show the saved filter/, "someone-changed-the-saved-audience--in-clay-after-you-were-shown-it"],
  [/Gate A needs your yes to/, "gate-a-needs-your-yes-to-one-more-thing"],
  [/a newer research proposal is waiting/, "a-newer-research-proposal-is-waiting"],
  [/^gw bench never touches a live Clay/, "gw-bench-never-touches-a-live-clay-workspace"],
  [/^gw bench runs the measured stages with the headless or scripted runner/, "gw-bench-runs-the-measured-stages-with-the-headless-or-scripted-runner"],
  [/^This bench would start about \d+ stage agents/, "this-bench-would-start-about-n-stage-agents-on-your-claude-login"],
  [/benchmarks\/[^/]+\/suite\.yaml (doesn't match its schema|is not valid YAML)|^plays\[\d+\] \(|^(start|end): "|^No benchmark suite/, "a-benchmark-suite-is-rejected-before-anything-runs"],
];

/** The troubleshooting URL for an error's message; a usage error goes to the typo entry. */
export function docsFor(message: string, code?: string): string {
  if (/^Everything after the # would be lost/.test(message)) return `${DOCS_BASE}#everything-after-the--would-be-lost-so-nothing-was-done`;
  if (/^No gw command removes a client\b/.test(message)) return `${DOCS_BASE}#no-gw-command-removes-a-client`;
  if (code === "usage") return `${DOCS_BASE}#a-mistyped-command-or-flag`;
  const hit = ENTRIES.find(([pattern]) => pattern.test(message));
  return hit ? `${DOCS_BASE}#${hit[1]}` : DOCS_BASE;
}
