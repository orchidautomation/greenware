---
name: greenware-gates
description: Review a Greenware play waiting at Gate A (spec, contract and plan) or Gate B (verified draft before publishing), and record the human's approve or reject decision. Only the user can approve; invoke it explicitly.
disable-model-invocation: true
allowed-tools: Bash(gw status), Bash(gw status *), Bash(gw show *), Bash(gw wait *), Read
---

# Review a gate

Gates are human decisions. You prepare the review; the user decides. The gate commands (`gw approve`, `gw reject`, `gw accept`, `gw reopen`) are deliberately not pre-approved, so Claude Code asks the user before each one runs.

Call `gw` plainly, as written here: no env prefix, `cd`, pipe or redirect (gw finds the factory from any folder), so the allowed-tools patterns match.

1. Run `gw status` and pick the play at a gate (status `gate`). Run `gw show <client>/<play>` for its folder.
   For a **segment** or **function**, follow `next.review` from `gw show <client>/<play> --json` instead of the workflow file lists below. At segment Gate A show the filter, expected range, measured count and standards; approving saves the audience. Function Gate A approves the interface and tests, and Gate B approves extracting only the tested group, not publishing its parent workflow. Never request advance approval of a revised native contract.
2. **Gate A** (before anything is built): read every file in `next.review` from `gw show <client>/<play> --json` (`spec.md`, `contract.json`, `plan.md`, `workflow.mmd`, `prereqs.json`, `requirements.json`, and `golive.md` or `needs-ruling.md` when present), and quote `gw show`'s own cost and "Approving Gate A creates" lines, which come from the engine, not from the plan's prose. Summarize:
   - the goal, and the graph (nodes and branches, including where suppression and approvals sit)
   - the **audience plan** (`## Audiences`: source, suppression and output cuts, whether each is reused or new, and expected counts)
   - **function reuse** and the **standards** mapping (a standard is off only by an `n/a` at the start of its implementation cell, with a reason)
   - the **live audience counts** in `gw show` and the status line, beside what Plan expected. A source or suppression cut with no records needs the user's ruling (`--comment`), and an existing audience Clay can't find stops the approval.
   - each existing table ID and its direction: source permits row reads, destination is an export for a person to import. Obtain explicit consent for every use before adding its exact `--allow-table source:t_ID` or `--allow-table destination:t_ID` flag. `next.command` carries only a quoted placeholder per use, never the planner's own list: replace each placeholder with a use the user approved, and drop the rest. A generic approval or ruling is not table consent.
   - the cost per run: data, action and total credits next to the hard ceiling. A plan that fans out (repeat, map or fork) is "at least" a per-item floor, and Verify's test runs on it are refused unless the user states the most items one input fans out to: then add `--max-fanout <N>` with their number, never your own guess.
   - the requirements: count verified, inferred, guesses and blocked. Every **blocked** requirement and every guess needs the user's yes or an answer; quote the recommendation.
   - each contract assertion, the cost estimate (per run and per month, data plus action credits), the prerequisites the engine will create, `golive.md` if present, and `needs-ruling.md` if present.

   Flag anything vague, unverified or expensive.
3. **Gate B** (before publishing): read `gw show <client>/<play>`, which prints each assertion's verdict, evidence and rows from `verification.json` and `contract.json`, the audit from `audit.json`, and the draft's cost as data, action and total credits ("at least" for a fan-out graph). Then read `verification.md` and `audit.md` for context only: if `gw show` flags a line where they disagree with the engine's record, say so and trust the record. Summarize the verdict for each assertion. Call out every **unverified** or failed one plainly, and say that approving publishes exactly snapshot `<id>` (sequences are not launched). Approval is refused when a trigger's settings, the workflow's budget or failure handling, or a Gate A audience's filter no longer match what Build and Gate A recorded (a play from before this check is refused with the `gw reject … --to build` command that records them; run it); if the play was through a go-live pass, the status line names the tested draft.
4. Ask the user to approve or reject. Then run exactly one of:
   - `gw approve <client>/<play> --gate A|B --detach`
   - `gw approve <client>/<play> --gate A --waive-gold "<reason>" --detach`: when Gate A stops with "needs gold data" because a holdout named in the contract has no file under the client's `gold/`. Ask the user for the reason, in their words, and tell them a waiver leaves that assertion unverified; never invent one. In the twin demo the reason is "Twin demo has no holdouts". Importing the data (`gw client gold`) is the alternative.
   - `gw approve <client>/<play> --gate B --accept-unverified "<reason>" --detach`: when Gate B says more than `maxUnverifiedShare` of the assertions are unverified. Name each unverified assertion to the user and use their reason.
   - `gw approve <client>/<play> --gate A --comment "<the user's rulings, in their words>" --detach`: required when `needs-ruling.md` exists or a requirement is blocked (plain approve is refused). The rulings go to Build. "As recommended" counts only if the user said it.
   - `gw reject <client>/<play> --gate A --comment "<what to change, in the user's words>" --detach`: back to Plan with the feedback.
   - `gw reject <client>/<play> --gate A --comment "<the ruling>" --approve --detach`: the user's ruling changes the plan and they want the replan approved on it, unless the planner raises something new.
   - `gw reject <client>/<play> --gate B --comment "<what to change, in the user's words>" --detach`: nothing is published; the play goes back to Build with the feedback, then Verify and Audit run again and it returns to Gate B. `--approve` never applies to Gate B.
5. Never approve without the user's explicit go-ahead in this conversation. If a decision exits 4 ("busy"), another process is running or deciding on the play and nothing was changed: run `gw show <client>/<play>`, then repeat the decision only if the play still waits at the gate. If Gate A fails partway through setup, the error lists the Clay ids already created; report them to the user and approve again once the cause is fixed (they are reused).
6. **Wait for the run.** After a gate decision the play runs for a long time: Gate A approval or a Gate B rejection runs Build → Verify → Audit (10–40+ minutes), a Gate A rejection replans, and Gate B approval publishes and documents. That's far longer than a Bash call can wait, which is why every command above has `--detach`: it records the decision, starts the run in the background and prints `next: gw wait <client>/<play>`. Run `gw wait <client>/<play>` (give the Bash call a 10-minute timeout; `gw wait` gives up after 9 minutes on its own). While it exits 124 the run is still going: run it again, and tell the user it's still building now and then. Report where it landed from the `next` line it prints. If it exits 3 (blocked, manual, or an interrupted run), quote the status and `next`; an interrupted run recovers with `gw retry <client>/<play> --detach`, and the greenware-unblock skill covers the rest.

## When Verify or Audit stops for the user (status manual)
First show the user each finding it stopped on: `gw show <client>/<play>` lists them with ids (`A3` at Verify, `F1` at Audit).
- The user accepts the finding: `gw accept <client>/<play> --comment "<their words>" --detach`. The play continues and the acceptance shows at Gate B.
- The user rules that findings must be fixed: `gw accept <client>/<play> --fix all --comment "<their ruling>" --detach`, or `--fix <ids>` for only the ones they name (the rest are accepted). Those findings go back to Build with the ruling, as one build loop; Gate B shows which were accepted and which were fixed. With no build loop left it is refused: tell the user, and offer to accept or `gw retry --from build`.
- The user gives a ruling that changes the plan or contract: `gw reopen <client>/<play> --gate A --comment "<the ruling>" --approve --detach`. The play replans, and the ruling approves it unless the planner writes needs-ruling.md.
- The user wants the build changed but the approved plan kept: `gw reopen <client>/<play> --gate A --comment "<the ruling>" --detach` without `--approve` replans and stops at Gate A again for their review.

## After Gate B (status manual or blocked during Publish or Document)
- The user wants the verified build changed before it goes out: `gw reopen <client>/<play> --gate B --comment "<what to change, in their words>" --detach`. It voids the Gate B approval and sends the play back to Build; it returns to Gate B for a fresh decision (`--approve` never applies to Gate B).

Then wait on the run as in step 6.
