#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { z } from "zod";
import { putBackLine } from "../core/approved-files.ts";
import { confirmedLines, wholeErrors } from "../core/confirmed.ts";
import { checksOnlyNext, PlayBusyError, putBackFirst, resetForRetry, stopPlay } from "../core/engine.ts";
import { readWorkspaceFacts, workspaceRules } from "../core/workspace.ts";
import { engineSignalLines } from "../core/engine-signals.ts";
import { otherClientsPinning, sharedWorkspaceMessage, withOtherClients } from "../core/workspace-owner.ts";
import { hear } from "../core/addresses.ts";
import { addClient, clientDir, type Factory, FactoryError, findClient, findFactoryRoot, initFactory, listClients, loadClient, loadFactory, lostClients, rememberedFactory, rememberFactory } from "../core/factory.ts";
import { type ApprovalComment, decideGate, gateACommand, isGateApproved, tryReview } from "../core/gates.ts";
import { withoutCreditWarning } from "../core/checks.ts";
import { creditEstimate, othersLine, spentCredits, unknownCost } from "../core/credits.ts";
import { runCost } from "../core/run-cost.ts";
import { gateBlock } from "../core/gate-block.ts";
import { takeOffNeeded } from "../core/play-reps.ts";
import { laterLines, repsChangedLines } from "../core/review.ts";
import { printable, quoted } from "../core/printable.ts";
import { creditLimit } from "../core/meter.ts";
import { allRequestLines, allRequests } from "../core/kept-draft.ts";
import { readSnapshot } from "../core/snapshot.ts";
import { oneLine, quoteArg } from "../core/reasons.ts";
import { stoppedOn } from "../core/checks.ts";
import { nowIso } from "../core/fsutil.ts";
import { holderName, inspectRun, knownPid, looksSilent } from "../core/lease.ts";
import type { SilentRun } from "../core/silent.ts";
import { heldFor, heldLine, heldPlay, heldPlays, inOnePass, isHeld, releaseHold, settleLines, unfinishedMove } from "../core/hold.ts";
import { boundTo, nextStep, waysOf } from "../core/next.ts";
import { onboardClient, pinWorkspace } from "../core/onboard.ts";
import { goesOn, goesOnInTime } from "../core/pick-up.ts";
import { stageDef } from "../core/pipeline.ts";
import { resultsLine } from "../core/gate-b-ways.ts";
import { gateBNeeds, notLiveYet, owedLines, owedTodos } from "../core/owed.ts";
import { followReps } from "../core/reps-question.ts";
import { BUILT_GRAPH } from "../core/built-graph.ts";
import { refusalPrinted } from "../core/printed.ts";
import { appendEvent, assertNotRetired, listPlays, listPlaysWithProblems, loadPlay, parseRef, type PlayRef, playDir, readEvents, readingLines, refString, resolveRef } from "../core/play.ts";
import { currentReading } from "../core/reading.ts";
import { ADVISED, splitAdvice } from "../core/advice.ts";
import { acceptAllDefaults, acceptedDefaults, type AnswerRuling, answerQuestion, assumedAnswers, assumedLine, assumedTitle, changeAssumed, expectFlag, loadQuestions, markShown, openQuestions, type ReadFrom, takesDefault } from "../core/questions.ts";
import { standingAnswers, standingFor, standingLine, standingSaid, standingUnnamed } from "../core/standing-answers.ts";
import type { FactoryConfig, PlayState, Question, StageId } from "../core/schemas.ts";
import { AGENT_STAGES } from "../core/schemas.ts";
import { hideSecrets, refuseSecrets, refuseSplitSecret, shownBack, type Vouched, withoutTypedSecrets } from "../core/secrets.ts";
import { herdrCommand, openPlay, REPORT_IN_MS, usingHerdr } from "../herdr/commands.ts";
import { runWatch } from "../herdr/watch.ts";
import { VERSION } from "../version.ts";
import { diskProblem } from "../core/disk.ts";
import { damageFrom, gateReplan, inFlightReplans, type PlayDamage, uncheckedReplan } from "../core/gate-replan.ts";
import { loadSetup, setupProblem, SETUP_WITHOUT_COPY } from "../core/setup.ts";
import { damagedPlays, playDamage } from "../core/inbox.ts";
import { typedWords } from "../core/typed-flags.ts";
import { commandOf, OWN_ADDRESSES, type Parsed, parseCommand, PROSE, SPECS, subcommands, UsageError, withoutOwnComment } from "./args.ts";
import { linksOn, renderBoard, renderPanel, renderStatus } from "./board.ts";
import { docsFor } from "./docs-links.ts";
import { bold, dim, fields, nextLine, red, termWidth, wrap, wrapHanging, yellow } from "./format.ts";
import { CHECK_LIVE, liveNowLines } from "./live-now.ts";
import { done, landedText, refused, rulingLines, stoppedLine } from "./decide.ts";
import { clientArg, ideaCommand } from "./idea-input.ts";
import { gateLines, painted } from "./gate-view.ts";
import { rowsOf } from "./read-to-end.ts";
import { forReader } from "./next-words.ts";
import { proposedStandardsLines } from "./proposed-standards.ts";
import { type KnownArgs, sameWordsAgain } from "./shell.ts";
import { gateMissing, refuseSplitRef } from "./slips.ts";
import { saidYes } from "./yes.ts";
import { clientLogin, researchClient, resolveProposal, resolveResearchProposal, runShortlist } from "./client-setup.ts";
import { printLine, printRaw, wasRead } from "./raw-output.ts";
import { bunProcess, carryOn, detachRun, emit, type Io, KEEP_WAITING, landing, leaveWaiting, nextLines, runHere, waitFor } from "./drive.ts";
import { awaitsClayLogin, diedLongAgo, goesOnByItself, longDead, loginWait, pendingWait, stillInTurn } from "../core/wait-out.ts";
import { ARTIFACTS, builtByStamp, choiceLines, fittedNext, formatStamp, forPerson, humanNext, isErrorEvent, logEventJson, logEventLines, interruptedClayCalls, interruptedWarning, lastCheckLines, notesNow, questionsJson, soundStep, runLines, showHeadline, waysLines, showJson, statusItem, damagedStatusItem } from "./views.ts";
import { closest, commandHelp, commandNames, helpOverview, otherWordCommand, removesClient, suggestCommand, usageErrorLines } from "./help.ts";
import { finishUpdateNotice, startUpdateNotice } from "./update-check.ts";
import { gwClay, shownAnswer } from "./gw-clay.ts";
import { classify as classifyClayCommand } from "../clay/classes.ts";
import { clayx } from "../clay/clayx.ts";

const HELP = `gw ${VERSION}: Greenware, from raw idea to verified Clay workflow

Get started
  gw start [--check]
      guided setup: tools, a demo, factory, first client
      and first play. --check only checks whether setup has happened (exit 0 if
      so, 1 if not)
  gw demo
      a full play on a simulated Clay, no account needed
      (no cost, about a minute)
  gw init [folder] [--runner headless|herdr|scripted] [--clay live|twin]
        [--remember]
      create a factory (the folder for clients and plays)
      gw remembers it (uses it from any folder) unless another factory is
      remembered already; --remember replaces that one (gw init <existing>
      --remember just switches)
  gw idea <client> '<raw idea>' [--id <play-id>] [--no-run | --detach]
        [--not-a-secret] [--json]
  gw idea [<client>] --from <client>/<play> [--id <play-id>]
        [--no-run | --detach] [--json]
  gw idea <client> --workbook <wb_id> ["<what to change>"] [--table <t_id>]...
        [--id <play-id>] [--no-run | --detach] [--not-a-secret] [--json]
      start a play from a raw GTM idea
      in the client's own words, saved exactly. A - in place of the idea reads
      it from stdin (paste it, or pipe it in), so the shell can't change a $ or
      a quote in it. --not-a-secret: you read the line gw took for a password,
      and it isn't one. --from: a play that waits because its idea names another
      client is for this one: start its words here and stop it there.
      --workbook: rebuild an existing Clay workbook as a workflow. gw reads its
      tables and columns (no rows; nothing in it changes) and the plan has to
      account for every column. --table: only this table of it (repeatable)

Run and watch
  gw run [<client>/<play>] [--detach] [--json]
      advance every ready play, or one
      (--detach needs one). Without one, a play whose idea names another client
      is left and named: only gw run <client>/<play> starts it
  gw resume [--detach] [--json]
      after a reboot: go on with every play whose run died
      (the machine went down, gw was killed, a terminal closed). Leaves, with
      the reason, plays that are running, that wait for you, that you stopped
      and that nobody started. One at a time, --detach in the background;
      a damaged play is named and never run
  gw status [<client>] [--json [--full]] [--watch]
      the board: every play and what it's waiting on
      --json: one compact item per play with its next step; --full: every play's
      full state; --watch redraws every 2s (terminal only)
  gw inbox [--client <id>] [--all] [--json] [--line]
      everything that needs a person, worst first, oldest first in each kind
      each item with its next command: plays waiting on you or stopped (and for
      how long), and live plays that hold an old opt-out list, or that the last
      gw check found failing, off, changed in Clay, overspending or not
      running. --all also lists hidden items; --line: one summary for Herdr's
      tab bar
  gw inbox --notify [--client <id>] [--json]
      send the notices that are due, for cron
      one on this desktop and in Slack for each play that waits or stopped, and
      each live play that needs you, then a reminder after 4 and 24 hours,
      never twice. Exit 1 when one didn't arrive
  gw inbox --hook
      internal: the Claude Code plugin's line at session start
  gw inbox ack|snooze <key> --reason '<why>' [--for 3d] [--not-a-secret]
      hide an item until its facts change
      (a new failure, another snapshot, more spend); snooze also ends after
      --for (h, d or w; default 1d). Keys: gw inbox --json
  gw check --all | <client> [--quiet | --json]
      check everything live in Clay, read-only
      failing runs, unpublished or paused, anything changed since Gate B, over
      the estimate, two plays writing to one place, a schedule that stopped;
      cached for gw inbox. --quiet: print only when a live play needs a person,
      for cron. No credits spent; every call goes to the client's ledger. Exit 1
      when one couldn't be read
  gw validate <client>/<play> [--json]
      run the current stage's own validator and print its errors
      read-only, with no Clay calls and no credits: run it and fix what it finds
      before you finish a stage. Exit 1 when the files fail
  gw show <client>/<play> [--details | --requests] [--json]
      one play in full, with its next step
      (state, artifacts, questions, the run, the last errors). At a gate: what
      you decide on, the gate hash for --expect and the command that approves.
      --details adds the rest of the gate: every check, setting and id
      --requests: only what you asked to have changed since the play was last
      published, and what Build changed after each
  gw questions <client>/<play> [--json]
      what a play needs you to answer
  gw questions <client>/<play> --asking <Qn>
      mark the question being asked, for the play's view (the maestro does it)
  gw wait <client>/<play> [--timeout <seconds>] [--json]
      block until the play stops moving
      then print where it landed (default 540 s); exit 124 when the run is still
      going: wait again
  gw logs <client>/<play> [-n 40] [--errors] [--json]
      a play's last events
      (--errors: only failures; --json: one event per line)
  gw watch <client>/<play> [--drive]
      render one play live in this terminal
      --drive also runs its engine (Herdr viewer pane). Terminal only: an agent
      or script polls gw show <client>/<play> (or gw status --json)
  gw board [--client <id>] [--plain]
      the full-screen board of every play: pick one to see what it needs now
      (plays × stages, inbox, gates, graph, contract, log, cost); --client: one
      client's board (its plays, what needs you, its workflows, onboarding)
  gw export <client>/<play> [--status completed] [--test-runs] [--table t_ID]
      the play's results as deliverables/results.csv
      (a row per live run, a column per field its [GREENWARE] result node
      returned)
      --test-runs: every run, tests marked in a column greenware_test_run,
        as deliverables/results-with-tests.csv
  gw brief <client>/<play> --for decision-maker|crm-admin|reps [--flow]
        [--refresh] [--json]
      one reader's brief of the play, opening with its data flow
      --flow: only the flow picture; --refresh: rewrite it (all three without
      --for) from the play's current files. Before publish: drawn from the plan

Decide
  gw answer <client>/<play> <Qn> '<answer>' [--standing] | --defaults
        [--expect <print>] [--not-a-secret] [--no-run | --detach] [--json]
      answer a play's questions
      "-", "default", "skip" or "you decide" take the question's default;
      "idk" or "ask the client" leave it open and print a line to forward;
      "same as last time" reuses this client's one earlier answer. An answer can
      be changed while Clarify waits (the old one stays in questions.json);
      --defaults: every open question's default; a question about a standing
      answer stays open. --standing: holds for every later play of the client,
      from Gate B on. --not-a-secret (here
      and on every command that keeps your words): you read what gw took for a
      password, and it isn't one; a known key is always refused. An email
      address that may be a rep's is saved in your words only when you say yes
      in your own terminal, here as on every such command. An answer to a
      question that changed since gw last showed it is refused, with the new
      question and the --expect that answers it. Once the play's idea was read
      again, every answer needs --expect: gw questions prints it. A
      dash-leading answer goes after --:
      gw answer <ref> Q2 -- '-5 only'
  gw answer <client>/<play> reading '<what it should be>'
        [--expect <print>] [--not-a-secret] [--no-run | --detach] [--json]
      correct how the agent read your idea
      (while Clarify waits on you, or at Gate A): Decompose runs again, in the
      background, so the deliverable, blueprint and destinations are recomputed.
      Read the questions again before you answer any: they may have changed
  gw approve <client>/<play> --gate A|B [--comment '...'] [--as-is]
        [--allow-table source:t_ID | destination:t_ID]
        [--update-audience <audseg_ID>]... [--without-list <list>]...
        [--waive-field-budget <token>] [--waive-field-map <token>]
        [--waive-gold '<reason>' | --reuse-waive-gold |
        --accept-unverified '<reason>' | --accept-failed '<reason>']
        [--confirm <code>] [--ack-no-standards]
        [--ack-live <wf_ID>]... [--ack-todo <key>]... [--max-fanout <N>]
        [--expect <gate hash>] [--not-a-secret] [--no-run | --detach] [--json]
      approve a gate (A: plan, B: publishing)
      A --comment passes only when all of it is a plain yes ("looks good",
      "ship it"), or, at A, rulings on what is open. Anything else approves
      nothing and prints two commands to choose from
      --as-is: approve exactly what the gate shows, now; the words in --comment
      go on record and change nothing. A person's to add, never an agent's
      A reason in your own words limits and delays nothing. It approves nothing
      the first time: gw shows it back with the command that is your yes to
      exactly those words, which holds --confirm <code>. The reason in a command
      gw prints needs no second yes
      When the planner asked for rulings (needs-ruling.md) or a requirement is
      blocked, --comment '<your rulings>' is required and goes to Build: one
      per line (or ; between them), each starting with its number or key
      --update-audience <id> (workflow A): change that saved audience, named by
      the plan, to the reviewed filter as you approve; prints the diff and both
      counts. Without it, a differing saved filter is shown and refused
      --without-list <list> (workflow A): a saved opt-out list the plan has no
      step for doesn't apply to this play. Both gates show it. When the plan has
      the step, gw reject takes the flag, and Plan leaves the step out
      --ack-todo <key> (workflow A): you've seen a to-do of yours Build needs
      (an app Clay has no connection for, or a Clay login); Gate A refuses until
      each is named
      --ack-todo <key> (workflow B): publish without a to-do that is still open
      --max-fanout <N>: does nothing, and says so; old commands still work.
      Test runs are sized from what earlier ones cost
      --expect <hash>: approve only the review gw show printed; refuses, naming
      what changed, if the files moved since or (B) Clay shows other steps.
      Without it, B counts the last review somebody opened, and refuses once,
      showing it, if nobody did
  gw reject <client>/<play> --gate A|B --comment 'what to change'
        [--approve [--as-is] | --to <stage>] [--rows <ids>] [--expect <print>]
        [--without-list <list>]... [--not-a-secret] [--no-run | --detach]
        [--json]
      send a gate back with what to change
      To Plan (workflow A), Spec (segment/function A) or Build (B). --to picks
      the stage: A decompose|research|spec|plan (native routes: decompose|spec),
      B spec|plan|build|verify (workflows). At A, "Qn: <answer>" lines in the
      comment replace the assumed answers they name; once the play's idea was
      read again they need --expect <print>, which the refusal and gw show give.
      --rows <ids> (B, to build or verify): test rows Verify must re-run,
      checked against the draft's test dataset; ids typed in the comment are
      only words.
      --approve (workflow A) takes a "Plan limit: cap 25 -> 10" comment line and
      covers that replan only, never a prose ruling or a validation retry. Any
      other line is refused with it, unless --as-is leaves it on record,
      changing nothing
  gw accept <client>/<play> --comment '...' [--fix all|<ids>]
        [--not-a-secret] [--no-run | --detach] [--json]
      rule on what Verify or Audit stopped on
      Without --fix, accepts every needs-a-human finding as it is and
      continues. --fix sends findings back to Build with your comment as the
      ruling (one build loop of maxBuildLoops; refused when none is left): all
      (every needs-a-human finding), or ids from gw show, Build-fixable or
      needs-a-human, like F1 or A3,A4. Needs-a-human findings --fix doesn't
      name stay unruled: Verify or Audit stops on them again. Build-fixable
      failures always go back, whatever you rule; a plain accept is refused
      while they remain and no loop is left: gw retry <play> --from build
      starts a fresh budget. A person's command, refused in a stage session.
      Recorded in your name and tied to the snapshot it was made on; Gate B
      shows which were accepted, which were sent to Build, and which a later
      passing run confirmed fixed
  gw reopen <client>/<play> --gate A|B --comment '...'
        [--approve] [--as-is] [--expect <print>] [--looked <code>]
        [--not-a-secret] [--no-run | --detach] [--json]
      void a passed gate from a blocked, manual or stopped play
      Back to the revision stage with your rulings as feedback. --approve
      (workflow A): your ruling approves an in-scope replan only, never a
      validation retry; --as-is as for gw reject. --looked as for gw retry
  gw test-more <client>/<play> [--credits <n>] [--no-run | --detach] [--json]
      go on testing the draft that waits at Gate B, or that Verify stopped on
      What is proven stays proven, and no build loop is used. --credits adds
      that many to what this play's tests may use (maxCreditsPerPlay), for this
      play only. A person's command, refused in a stage session
  gw retry <client>/<play> [--from <stage>] [--fresh-budget] [--clear-rows]
        [--looked <code>] [--detach] [--json]
      re-run a blocked or manual play, or resume one
      (--from build after Gate A); resumes a stopped one where it was, or
      recovers an interrupted run. A plain retry keeps the build loop count;
      --from <stage> or --fresh-budget starts a fresh maxBuildLoops budget. A
      stop that waits for your ruling (gw accept) takes only --from.
      --clear-rows drops the test rows a Gate B rejection required.
      --looked says you looked in Clay for what the play's message names, where
      nothing can be recorded: the code is in that message
  gw todo done <client>/<play> <key> [--value '<value>' | --no-value]
        [--not-a-secret] [--json]
      record a to-do of yours as done
      (prereqs.json external, after Gate A): its value (a sig_ id, a channel
      name), who and when go into the engine-signed setup.json, where Build
      reads them. A person's word: refused inside a play stage. Then gw retry.
      --no-value: there is none to give (you did it in Clay yourself), or no
      step has to hold the one on record
  gw todo recreate <client>/<play> <key> [--detach] [--json]
      have a signal you deleted in Clay created again, paused
      (one the plan describes): refused unless Clay says it is gone. A Build
      that stopped on it carries on; at Gate A, approve next
  gw pause <client>/<play> [--also <id>]... [--workflow <id>] [--json]
      stop a live play in Clay, now
      pauses its own triggers and schedules and reads each one back. Then it
      names each other live workflow or schedule that can still start it, says
      what else stops with it, and asks. --also: yes to that one, by its id;
      without a terminal the rest is left running. Says what still runs (runs
      under way, people already in a sequence) and how to stop it. Exit 1 when
      something could still start it. --workflow: the play's own workflow, when
      no signed record names it. A person's: refused inside a stage
  gw resume <client>/<play> [--yes] [--json]
      start again what gw pause stopped, and nothing else
      shows what changed in Clay since, then asks. Refused while a play that
      would start holds an old opt-out list. --yes answers the prompt, at a
      terminal only
  gw stop <client>/<play> --comment 'why' [--force] [--not-a-secret] [--json]
      take a play off the active board
      (gw retry resumes it); --force stops a live run

Clients
  gw client add <id> [--name <name>] [--domain <company.com>]
        [--workspace-id <id>] [--clay-config-home <path>]
      add a client to the factory
      ids are lowercase letters, digits and single dashes. Refused when an
      earlier client's files or plays are still under that id
  gw client research <id> [--domain <company.com>] [--model <m>]
        [--skip-functions] [--accept-proposal | --discard-proposal]
        [--branch]
      onboard: research the company and its workspace
      (read-only), then write CLAUDE.md (or CLAUDE.proposed.md when
      CLAUDE.md is already written); research/brief.md too.
      --accept-proposal replaces CLAUDE.md with the waiting proposal,
      --discard-proposal drops it without rerunning research
  gw client login <id> [--workspace <id>] [--yes]
      sign the client in to Clay and pin its workspace
      (--workspace picks one of several signed in; at a terminal, --yes pins one
      whose name doesn't look like the client's without asking; it is refused
      without a terminal)
  gw client pin <id>
      pin the workspace the client's Clay login uses
  gw client functions <id> [--model <m>] [--force]
        [--accept-proposal | --discard-proposal] [--branch]
      shortlist the workspace's Clay functions
      which to reuse for which job, which to avoid (clients/<id>/functions.md);
      --accept-proposal replaces functions.md with the waiting proposal,
      --discard-proposal drops it
  gw client callers <id> <function-id> [--json]
      the published plays that call a function
      (what re-publishing it would change; no Clay call)
  gw client status <id> [--json]
      the onboarding checklist and the next command
      (what's done, what's missing)
  gw client refresh <id> [--branch]
      re-read workspace facts into workspace.json
      (audiences, counts, field ids), and say what changed on the client's
      sheet since it was approved; no change, no question
  gw client sheet <id> [--all] [--json]
      one page of what Greenware knows about the client
      (who must never be contacted, its rules, what its fields mean), with
      questions first and guesses marked. Every line is whole; --all adds each
      one's key, evidence and full list of values
  gw client approve <id> --expect <code> [--correct "<line>=<what is right>"]...
        [--not-a-secret] [--branch] [--json]
      approve the sheet gw client sheet printed
      corrections go in the same command. If a line changed since, it shows the
      change and approves nothing. Only a person can run it, never a stage
  gw client audience list <id> [--json]
      the client's audiences and its audience recipes
      from workspace.json: filters, counts, owner, plays and signals; the
      recipes are the cuts approved plays ran on
  gw client audience map <id> [--refresh] [--details] [--json]
  gw client audience map <id> --accept --expect <code>
                         [--set "<entry>=<answer>"]...
  gw client audience map <id> --values <field> [--json]
      what each audience a play needs is for this client: customers,
      open deals, recent wins, lost deals, who fits, who never to
      contact, who was contacted lately. --refresh reads Clay again;
      --accept confirms the map you read, which --expect names by
      the code printed with it: if anything in it changed in Clay
      since, nothing is saved and it says what. Corrections go in
      --set: a saved audience's id, "none: <why>", or for a company
      it shows, example.<record>="leave out: <why>". --values lists
      every value of a field the map shows only in part
  gw client audience forget <id> <key>
      remove one audience recipe and re-render audiences.md
  gw client standard <id> <key> --rule '...' [--impl "..."]
        [--golden 'companies:123=excluded as customer;people:456=…']
        [--requires-input "t_abc123:Persona buckets=A, B, C"]
        [--requires-input-regex "t_abc123:Persona buckets=A, B(, C)?"]
        [--precedes "t_freecheck before findymail"]
        [--write-switch "wf_crmsave:Production=true,Dry Run=false"]
        [--uses t_abc123]
        [--clear-constraints] [--branch] [--not-a-secret]
      set an always-on client standard
      (versioned; every plan must map it and meet its constraints)
  gw client standards <id> [--accept [--branch] [--not-a-secret]]
      the client's standards
      in force, and any that onboarding proposed; --accept adopts those
  gw client icp <id> [--refresh] [--details] [--json]
        [--set <key>=<value>...] [--accept --expect <hash>]
      the client's ideal customer profile
      beside the companies it won and lost (free Clay reads), as one
      decision; --details shows every count. --set shows what a
      correction would save. --accept approves what was printed with
      that hash
  gw client decide <id> <key> '<value>' [--note '...'] [--branch]
        [--not-a-secret]
      record a client decision
      (latest per key wins; agents read decisions.md)
      constraint.<slug> '<json>': machine-checked at Plan and Gate A, with
      requiresInput, precedes or writeSwitch (the shapes a standard uses)
      verify.holdouts "none: <reason>": the client has no holdouts,
      so gates stop asking for a waiver ("required" revokes it)
      fields.<concept> '<field name or id>' [--writable] [--entity <type>]:
      the client's own field for a concept (clients/<id>/fields.yaml);
      read-only unless --writable. "none" records there is no such field
      --branch (here and on research, functions, refresh, standard,
      standards --accept, precedent --forget): for a factory whose main takes
      only pull requests; commits the change on its own client/<id>/<change>
      branch, leaves your branch as it was, and prints the git push and
      gh pr create commands (gw never pushes)
  gw client decisions <id>
      the decisions in force
  gw client read-only <id> [<function-agent-or-address>] [--play <play>]
        [--note '...'] [--not-a-secret] [--revoke] [--json]
      say that a function, agent or web address only reads
      a table function (t_...) or a saved Claygent (c_...) as it is now, or a
      GET to a web address ("https://..."). It holds for every play of the
      client until it changes in Clay, and an address for that address only;
      when Clay doesn't show it in full, for the --play you name. It never
      overrides a column or a tool that writes. A wrong declaration could let
      a test send something real. Without an id, list the declared ones;
      --revoke takes one back
  gw client reps <id> [--refresh] [--accept --expect <hash>]
        [--rep "<owner-id> = ..."]... [--owner-from <deals|companies>:<field>]
        [--json]
      the client's sales reps, and who takes over for one who left
      CRM owner ID, name and work email of each. Every play that hands work to
      a rep uses this list, and Gate A asks about an owner who isn't on it.
      The first run reads who owns the won and open deals, and names where
      Clay has them (free, read-only); --refresh reads them again. --accept
      saves the names shown as active, with the --expect printed beside them.
      --rep adds or corrects one: "005... = Riley Novak, riley@acme.example,
      active", or "005... = left, Riley Novak takes over". Words that don't
      say all of that are shown back as gw reads them, and nothing is saved.
      "005... = not a person" holds what a CRM's default owner has, for good.
      --owner-from names the Clay field that holds a record's owner ID, once
      per client, where only a person can tell (free; it reads them again)
  gw client resolve-call <id> <call-id> happened|did-not-happen
        [--note '...'] [--use <id>] [--not-a-secret] [--json]
      record what a Clay call that never answered did
      once you have checked Clay (gw show and gw doctor print the call id and
      this command); appended to the ledger, and the call is no longer
      reported as interrupted. A call that happened is never sent again by
      itself: for a workflow or an audience, gw prints the one Build will use.
      Another answer is taken while Clay shows none, several, or one that Build
      hasn't worked on yet; --use names the right one by its id. A person runs
      it, never an agent
  gw client precedent <id> [--forget <key>... [--branch]] [--json]
      what earlier plays established for the client
      (answers.md): verified requirements and answers marked --standing,
      recorded when a play's Gate B is approved; --forget removes one
  gw client gold <id> <name> --audience <audience-id> | --csv <file>
        [--limit <n>] [--keep-contact]
      export holdouts for Verify from an audience or CSV
      A saved audience (or, without Audiences, a CRM CSV) into
      clients/<id>/gold/<name>.jsonl (holdouts only Verify reads; email and
      phone fields removed)
  gw client suppression <id> [<name> --csv <file> [--column <c>] [--yes]]
      save a suppression list (domains or emails)
      for plays on a plan without Audiences; a person confirms it at the
      terminal (--yes is refused without one)
  gw client list [--json]
      every client and whether it's ready for plays

Blueprints
  gw blueprints [--json]
      the blueprints Decompose can match
      the shipped ones plus the factory's own
      (<factory>/blueprints/<id>/blueprint.md; a factory one with a shipped id
      replaces it)
  gw blueprint show <id> [--json]
      every play that used a blueprint, across clients
      version, outcome, date and the deviations its plan declared
  gw blueprint promote <client>/<play> [--as <id>] [--accept] [--json]
      draft a blueprint from a play that passed Gate B
      with the client's ids, names, domain, emails and answers replaced by
      {{placeholders}}; prints the draft and what was replaced. --accept (at a
      terminal) saves <factory>/blueprints/<id>/blueprint.draft.md and
      scrub-report.md; rename the draft to blueprint.md once it reads right.
      Revises the blueprint the play used; --as <id> names a new one

Clay
  gw clay [--client <id>] <args...>
      the guarded Clay CLI
      (stage permissions, workspace check, ledger); --client (or GW_CLIENT)
      picks the client when the factory has several
  gw clay-read <client>/<play> -- <clay args...>
      run a read-only Clay command for a play
  gw test-data <client>/<play> add|delete|run --rows <rows> [--trigger <id>]
        [--confirm]
      manage the play's own unpublished draft
      delete requires --confirm. Replace --rows/--trigger with --approve
      <aar_id> to approve a pending Clay request (a held test run is approved
      here, never by Verify; it is priced against maxCreditsPerPlay)
  gw test-data <client>/<play> add --signal-event <file> [--trigger <id>]
      add real signal events to an audience_signal draft (- reads stdin): one
      {"fields": {...}, "signal": {...}} or an array of them. Verify counts
      them as real rows, so add only events that happened
  gw action <client>/<play> --confirm [--acknowledge-unowned <id>]
        -- <clay command and arguments>
      run a gated Clay action as a person
      a supported action, in the play's pinned workspace, on resources that play
      owns (--acknowledge-unowned <id> for an id no play owns). One that could
      start a play is checked against its opt-out lists, and what can't be
      checked is asked at the terminal: no flag answers it. New signals
      start paused and new schedules are paused right after creation. The action
      is recorded in your name
  gw retire <client>/<play> [--confirm [--shown <code>]]
      retire a play's Clay resources
      Previews owned resources and prints the command that confirms exactly
      those (--shown). After unpublishing in Clay, confirm to archive
      audiences and hide private fields; shared fields stay in use

Herdr (runner=herdr: every client is a workspace, every play a tab, every stage
a live Claude Code pane)
  gw herdr setup [--chrome] [--toasts] [--undo-chrome]
      check Herdr, link the plugin, install the views
      asks before adding sidebar rows, a tab-bar counter and toasts to Herdr's
      config (--chrome/--toasts: add without asking; --undo-chrome: take them
      out)
  gw herdr open <client>/<play>
      open (or re-open) a play's tab
  gw herdr focus <client>/<play>
      bring a play's tab to the front (what Ctrl-click on a gw:// link runs)
  gw herdr inbox|gates|idea [<client>|<client>/<play>]
      the popups behind the plugin's keys, for one play or client
      (none named: where the key was pressed, else every play;
      terminal only; elsewhere use gw answer, gw approve, gw idea)
  gw herdr client
      the onboard-a-client popup (terminal only)
  gw herdr view
      internal: the plugin's startup hook
      (installs the Factory view, reopens play tabs)
  gw herdr open-pane <idea|inbox|gates|board|client>
      internal: the plugin's actions open panes with it
  gw herdr doctor
      what Greenware sees in Herdr

Benchmarks
  gw bench run <suite> [--trials <n>] [--json] [--yes] [--keep]
      compare model and effort settings on replayed plays
      replays a suite's recorded plays on the twin under each configuration it
      names and prints them side by side
      (<factory>/benchmarks/<suite>/suite.yaml; never touches your plays or a
      live Clay workspace). --trials: runs per play and configuration, over the
      suite's. --yes: confirm a headless bench of more than 10 stage agents on
      your Claude login. --keep: leave each trial's throwaway factory on disk
  gw bench list [--json]
      the benchmark suites in this factory
      and each one's latest results

Maintenance
  gw doctor [--fix]
      check Bun, Claude Code, Clay, Herdr and the factory
      (the pinned Clay CLI and the clients' Clay logins too)
      --fix: make every fix gw can make, all at once; gw doctor
      lists them first
  gw skills link
      link Greenware's skills for Codex and OpenCode
      one link per skill in ~/.agents/skills, into the folder this gw runs from,
      so updating gw updates them. Also repoints broken links and another
      install's. Never replaces what gw didn't create: names it and exits 1
  gw skills unlink
      remove those links, and nothing else
  gw skills status [--json]
      do the skills your agents see match this gw?
      (the links, and Claude Code's plugin version); exit 1 when they don't
  gw models [--json]
      the model and effort each agent runs with
      and which factory.yaml key set it
  gw update [vX.Y.Z]
      update this gw to the newest release
      (or a clean checkout to origin/main; alias: gw upgrade)
  gw update --check [--json]
      is a newer release out? (installs nothing; same as gw version --check)
  gw recheck [--json]
      which plays in flight this gw can't take forward, and the command for each
      (gw update runs it on the new code after updating)
  gw upgrade [vX.Y.Z] [--check] [--json]
      same as gw update
  gw version [--check] [--json] [--hook]
      this gw's version and which copy it is
      --check also asks GitHub for the newest release;
      --hook is the Claude Code status line's quiet check
  gw --version|-V
      just the version number
  gw help [<command>|all]
      one command's usage (also: gw <command> --help)
      all: the full reference, with exit codes and environment

--detach (idea, run <play>, answer, approve, reject, accept, reopen, retry):
  make the change, start gw run <client>/<play> in the background (log:
  .greenware/logs/<client>--<play>.log) and return; then gw wait
  <client>/<play>. --json: one line of JSON on stdout (gw logs: one per
  event), progress on stderr; an error is {"ok":false,"error":{"code",
  "message"}} with the same exit code.

Exit codes (except gw clay and gw clay-read):
  0 done; play healthy (moving, at questions or a gate, done)
  · 1 failed or refused · 2 usage error
  · 3 blocked, manual or interrupted · 4 busy: another process
    is running the play
  · 124 gw wait timed out (the run is still going).

Environment: GW_HOME (factory root), GW_RUNNER, GW_CLAY=twin, GW_SCENARIO,
  GW_SLACK_WEBHOOK_URL (your Slack incoming webhook: notices go there too),
  GW_NO_NOTICES=1 (no notices), GW_NO_UPDATE_CHECK=1 (no daily check for a
  newer release; it's never made in stage agents, pipes or --json).
`;

const RUNNERS = ["headless", "herdr", "scripted"] as const satisfies readonly FactoryConfig["runner"][];
const CLAY_MODES = ["live", "twin"] as const satisfies readonly FactoryConfig["clay"][];

/** A missing argument is a usage error (exit 2) that names the command's help. */
function needFor(command: string) {
  return (v: string | undefined, what: string): string => {
    if (!v) {
      const args = SPECS[command]?.positionals.join(" ");
      throw new UsageError(`Missing ${what}${args ? `: gw ${command} ${args}` : ""}. See \`gw help ${command}\`.`);
    }
    return v;
  };
}

function gateArg(v: string | undefined): "A" | "B" {
  const g = v?.toUpperCase();
  if (g !== "A" && g !== "B") throw new UsageError(v === undefined ? "Missing --gate A|B" : "--gate must be A or B");
  return g;
}

/**
 * `<client>/<play>` from the command line; a malformed ref is a usage error. With the factory, a bare play
 * id that only one client has is accepted too.
 */
function refArg(text: string, f?: Factory): PlayRef {
  if (f && !text.includes("/") && /^[a-z0-9][a-z0-9-]*$/i.test(text.trim())) return resolveRef(f, text);
  try {
    return parseRef(text);
  } catch (e) {
    if (e instanceof FactoryError) throw new UsageError(e.message);
    throw e;
  }
}

/** --no-run and --detach, which can't go together. */
function runFlags(p: Parsed): { noRun: boolean; detach: boolean } {
  const noRun = p.bool("no-run");
  const detach = p.bool("detach");
  if (noRun && detach) throw new UsageError("--no-run and --detach don't go together: --no-run records the change only; --detach also starts the run in the background");
  return { noRun, detach };
}

/** A person's words as gw saved them, by the flag they came with. */
type Words = Partial<Record<"answer" | "correction" | "comment" | "advice" | "waiveGold" | "acceptUnverified" | "acceptFailed" | "value", string>>;

/** They are read back whole, line by line, because a shell changes some characters before gw runs ("$50M" in double quotes). */
const wordLines = (w: Words): string[] =>
  Object.entries(w).map(([k, v]) => {
    const label = `  ${k === "advice" ? `advice (${ADVISED})` : k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}: `;
    return dim(label) + v.split("\n").map(printable).filter(Boolean).join(`\n${" ".repeat(label.length)}`);
  });

const wordsJson = (w: Words): { words?: Words } => (Object.keys(w).length ? { words: w } : {});

/** The words in the play's latest event of this type: what was kept, not what was typed. */
function savedWords(f: Factory, ref: PlayRef, type: string, pick: (data: Record<string, unknown>) => Record<string, unknown> | null): Words {
  for (const e of readEvents(f, ref).reverse()) {
    const found = e.type === type ? pick(e.data) : null;
    if (!found) continue;
    const { words, advice } = splitAdvice(typeof found.comment === "string" ? found.comment : "");
    return Object.fromEntries(Object.entries({ ...found, ...(advice === null ? {} : { comment: words, advice }) }).filter(([, v]) => typeof v === "string" && v.trim())) as Words;
  }
  return {};
}

/** What a command that keeps a person's words passes on with them. A secret in a flag given more than once, or split over two of the words, is refused here. */
function vouchedWords(p: Parsed, args: readonly string[], known: KnownArgs, used?: (what: string) => void): Vouched {
  const spec = SPECS[p.command]!;
  const vouched = { typed: p.typed, notASecret: p.bool("not-a-secret"), goOn: sameWordsAgain(p.command, spec, args, known), used };
  for (const flag of spec.repeatable ?? []) if (PROSE.has(flag)) for (const words of p.list(flag)) refuseSecrets(words, `--${flag}`, vouched);
  refuseSplitSecret(args, [spec.rest ? p.text() : undefined, ...(spec.value ?? []).filter((x) => PROSE.has(x) && x !== "fix").map((x) => p.str(x))], vouched);
  return vouched;
}

/** The flags of this command again: a person's own sentence is left to them, and so is any value an address may stand in. */
const typedAgain = (p: Parsed): string =>
  p.typed.map(([name, value]) => ` --${name}${value === undefined ? "" : ` ${["rule", "impl", "note"].includes(name) || /[@＠﹫]/.test(value) ? '"<the same words>"' : quoteArg(value)}`}`).join("");

/**
 * Whether what was typed into the client's settings may be saved: an address in it is asked about once (kept-addresses.ts).
 * Every flag's value is read there from what was typed; `texts` are the words that stand after no flag.
 */
async function addressesKept(f: Factory, clientId: string, texts: readonly (string | undefined)[], o: { nothing: string; again: string; vouched: Vouched }): Promise<boolean> {
  const { askingOfAddresses } = await import("./person.ts");
  const { refuseClientAddresses } = await import("../core/kept-addresses.ts");
  return (await askingOfAddresses((address) => (refuseClientAddresses(f, clientId, texts, { ...o, vouched: { ...o.vouched, address } }), true))) ?? false;
}

/**
 * Before a command starts: an email address in anything typed for it is asked about here, unless the command does that
 * itself (OWN_ADDRESSES). A person's yes keeps it, and no command printed after that repeats it. False: a no.
 */
async function typedMayStay(p: Parsed): Promise<boolean> {
  const how = OWN_ADDRESSES[p.command];
  const typed = [...typedWords(p.typed), ...p.positional];
  if (how === "private" || !typed.some((x) => /[@＠﹫]/.test(x))) return true;
  const kept = await import("../core/kept-addresses.ts");
  typed.forEach(hear);
  const root = how ? null : findFactoryRoot();
  if (!root) return true;
  const f = loadFactory();
  const [named = "", id] = (p.positional[0] ?? "").split("/");
  const client = named ? findClient(f, named) : null;
  if (!client) return true; // the command says what is wrong with the name, and nothing is saved for a client that isn't here
  let play: PlayState | null = null;
  try {
    play = id ? loadPlay(f, { client, id }) : null;
  } catch {
    /* read by the client's rule: a play that can't be read says nothing of its own */
  }
  const again = `gw ${p.command}${p.positional.map((x) => ` ${/[@＠﹫]/.test(x) ? '"<the same words>"' : /^[\w.:/-]+$/.test(x) ? x : quoteArg(x)}`).join("")}${typedAgain(p)}`;
  const { askingOfAddresses } = await import("./person.ts");
  const notASecret = SPECS[p.command]!.boolean?.includes("not-a-secret") && p.bool("not-a-secret");
  const said = await askingOfAddresses((address) => kept.refuseTypedAddresses(f, client, play, typed, { nothing: "Nothing was done", again, vouched: { address, notASecret } }));
  if (!said) return false;
  const needed = new Set(said);
  if (needed.size) {
    const hide = kept.hiderOf(needed);
    for (const to of ["log", "error"] as const) {
      const print = console[to].bind(console);
      console[to] = (...x: unknown[]) => print(...x.map(hide));
    }
  }
  return true;
}

/** The ids of the play's questions; none when it has none, or when they can't be read. */
/** `--expect` on gw reject and gw reopen: the print of the questions the comment's answers were read from. Approve's is a gate hash, which looks the same to a person. */
function readFrom(expect: string | undefined, gate: "A" | "B"): ReadFrom | undefined {
  if (expect === undefined) return undefined;
  if (gate === "B") throw new UsageError("--expect goes with answers to a play's questions, which only Gate A takes. A Gate B rejection needs none.");
  if (!/^[0-9a-f]{10}$/.test(expect)) throw new UsageError("--expect here is the print of the play's questions: 10 characters, `print` in gw questions --json. The gate hash goes with gw approve.");
  return { print: expect, named: true };
}

function questionIds(f: Factory, ref: PlayRef): string[] {
  try {
    return loadQuestions(f, ref)?.questions.map((q) => q.id) ?? [];
  } catch {
    return [];
  }
}

/** Load the play first, so a read of a missing play fails ("No play acme/nope") instead of printing nothing. */
function existingPlay(f: Factory, text: string): PlayRef {
  const ref = refArg(text, f);
  loadPlay(f, ref);
  return ref;
}

function stageArg(v: string | undefined): StageId | undefined {
  if (v === undefined) return undefined;
  const s = v.toLowerCase();
  if (!(AGENT_STAGES as readonly string[]).includes(s)) throw new UsageError(`--from must be a stage: ${AGENT_STAGES.join(", ")}`);
  return s as StageId;
}

/**
 * Labelled values as `gw show` and `gw questions` print them. Agents, Clay and clients write most of them, so each is one
 * clean line (oneLine): a line break in one can't forge a line of gw's own ("Audit: pass"), and an escape code can't
 * clear the screen. Every other string of theirs goes through oneLine where it is printed.
 */
const cleanFields = (pairs: Array<[string, string | null | undefined]>, width: number) => fields(pairs.map(([k, v]) => [oneLine(k), v && oneLine(v)]), width);
/** "does: finds lookalikes" as a label and its value. */
const readingPairs = (r: NonNullable<ReturnType<typeof currentReading>>) => readingLines(r).map((l): [string, string] => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1)]);

/** `gw show --requests`: every change a person asked for since the play was last published, and what became of the draft after it. */
function showRequests(io: Io, f: Factory, play: PlayState): number {
  const kept = readSnapshot(f, play).snap?.keptDraft;
  if (io.json) {
    io.emit({ ref: refString(play), requests: allRequests(play, kept) });
    return 0;
  }
  const lines = allRequestLines(play, kept);
  for (const l of lines) io.print(wrap(oneLine(l.text), termWidth(), l.text.startsWith("  ") ? "  " : "").join("\n"));
  if (!lines.length) io.print("No change was asked for at a gate since this play was last published.");
  return 0;
}

/** A retired play's setup.json no longer stops anything, so `playDamage` leaves it out, but `gw show` reads it. */
function setupDamage(f: Factory, play: PlayState): PlayDamage | null {
  try {
    loadSetup(f, play);
    return null;
  } catch (e) {
    return damageFrom(f, play, e);
  }
}

/** `gw show` for a play whose setup.json can't be read: what its other files still say, what is damaged, and the way on. */
function showWithoutSetup(f: Factory, io: Io, play: PlayState, damage: PlayDamage): number {
  if (io.json) {
    io.emit({ ...damagedStatusItem(damage, play), idea: play.idea, dir: playDir(f, play) });
    return 0;
  }
  const width = termWidth();
  io.print(bold(`${refString(play)} is at ${stageDef(play.stage, play.deliverable).title}, and its setup.json is damaged`));
  io.print("");
  io.print(cleanFields([
    ["stage", `${stageDef(play.stage, play.deliverable).title} · ${play.status}`],
    ["idea", play.idea],
    ["blueprint", play.blueprint ?? "(none yet)"],
    ["folder", playDir(f, play)],
    ["artifacts", ARTIFACTS.filter((x) => existsSync(join(playDir(f, play), x))).join(", ") || "(none)"],
  ], width));
  for (const l of [`${damage.problem}. Restore it from git.`, `${SETUP_WITHOUT_COPY}.`]) io.print(`\n${yellow(wrap(oneLine(l), width).join("\n"))}`);
  io.print(`\n${nextLine("gw doctor")}`);
  return 0;
}

function cmdShow(f: Factory, io: Io, ref: PlayRef, details = false, requests = false): number {
  const named = (saved: PlayState): PlayState => (saved.statusMessage ? { ...saved, statusMessage: withOtherClients(f, ref.client, saved.statusMessage) } : saved);
  const before = loadPlay(f, ref);
  // What it needs can't be told, and its gate can't be approved.
  const damage = playDamage(f, before) ?? setupDamage(f, before);
  if (damage?.file?.endsWith("/setup.json")) return showWithoutSetup(f, io, named(before), damage);
  if (damage) throw new FactoryError(`${refString(ref)} is damaged: ${damage.problem}. next: gw doctor`);
  // The question about the client's reps follows their list, before anything of the play is read.
  followReps(f, ref);
  const play = named(loadPlay(f, ref));
  if (requests) return showRequests(io, f, play);
  takeOffNeeded(f, play);
  if (io.json) {
    const assumed = assumedAnswers(loadQuestions(f, play));
    const gate = stageDef(play.stage).gate;
    const opened = gate ? tryReview(f, ref, gate) : null;
    io.emit(showJson(f, play, opened));
    if (wasRead(1)) opened?.printed();
    markShown(f, ref, assumed);
    return 0;
  }
  // OUTPUT-STYLE: what it needs first, then labelled fields and sections, then the full reason (dimmed), then next:.
  const width = termWidth();
  const say = io.print;
  /** One field, wrapped: whoever wrote it, it is one clean line. */
  const block = (text: string, indent = "  ") => wrap(oneLine(text), width, indent).join("\n");
  const run = inspectRun(f, play);
  const replan = gateReplan(f, play);
  // At Gate A the last line is the whole approval: a yes to everything its list shows, bound to what is on screen.
  const gate = stageDef(play.stage).gate;
  /** At a gate, what is decided on comes first and alone; `--details` adds the rest. */
  const full = !gate || details;
  // Read once: what is printed below, its hash and the command that approves it all come from this.
  const opened = gate ? tryReview(f, ref, gate) : null;
  const found = boundTo(forReader(nextStep(f, play, run)), opened?.hash);
  const next = !replan && opened?.list && (found.action === "approve_gate" || found.action === "rule") ? { ...found, command: gateACommand(f, play, opened.list.asks, opened.hash) } : found;
  say(bold(oneLine(showHeadline(play, width, replan, run, gateBNeeds(f, play)?.short))));
  say("");
  const ways = waysOf(next);
  const priced = creditEstimate(f, play);
  const estimate = runCost(priced) === null ? unknownCost(f, play, priced) : priced!.source === "draft" ? `${runCost(priced)} estimated` : runCost(priced)!;
  const spent = spentCredits(f, play);
  const others = othersLine(f, play);
  const stamp = builtByStamp(play);
  if (full) say(
    cleanFields(
      [
        ["stage", `${stageDef(play.stage, play.deliverable).title} · ${play.status}`],
        ["idea", play.idea],
        ["blueprint", play.blueprint ?? "(none yet)"],
        ...(stamp ? [["identity", formatStamp(stamp, play.attempts.some((a) => a.stage === "build" && a.outcome === "success" && a.stamp === stamp) ? "built by" : "ran on")] as [string, string]] : []),
        ["credits", `${estimate} · ${spent.total} of ${creditLimit(f, play)} spent in tests (hard cap)${spent.assumed ? `, ${spent.assumed} of them assumed for ${spent.runs} run${spent.runs === 1 ? "" : "s"} whose cost Clay hasn't shown` : ""} · build loops ${play.buildLoops}/${f.config.maxBuildLoops}`],
        ...(others ? [["not counted", others] as [string, string]] : []),
        ...runLines(play, run).map((l): [string, string] => ["run", l.replace(/^run: /, "")]),
        ["folder", playDir(f, ref)],
        ["artifacts", ARTIFACTS.filter((x) => existsSync(join(playDir(f, ref), x))).join(", ") || "(none)"],
      ],
      width,
    ),
  );
  if (isHeld(play) || unfinishedMove(f, play)) {
    // It hasn't run, so there is nothing else to show: only whose it is, which a person says.
    const held = heldPlay(f, play);
    say(`\n${yellow(heldFor(held, play))}`);
    for (const l of settleLines(held)) say(`  ${l}`);
    return 0;
  }
  // No run stops on it any more, so nothing else would say that what the file holds isn't counted.
  const edited = play.status === "done" || play.status === "retired" ? setupProblem(f, play) : null;
  if (edited) say(`\n${yellow(block(`${edited}, so gw ignores it and the to-dos recorded in it: restore it from git or undo the edit.`, ""))}`);
  const orphaned = unreferencedBuildEvidence(f, ref);
  if (full && orphaned.length) say(`\n${dim(`note: unreferenced files in build/ or evidence/: ${orphaned.map(oneLine).join(", ")}`)}`);
  const interrupted = interruptedWarning(play.client, interruptedClayCalls(f, play));
  if (interrupted) say(`${full ? "\n" : ""}${yellow(block(interrupted, ""))}`);
  if (replan) {
    // Before anything to review: approving this gate is refused until it's replanned (ORCHID-565).
    const under = replan.plannedUnder ? ` It was planned under gw ${replan.plannedUnder}; this is ${VERSION}.` : replan.olderUnknown ? " It was planned under an older gw." : "";
    say(`\n${red(block(`Gate ${replan.gate} can't be approved: ${replan.undo ? "put the file back, or have it planned again." : `it fails today's checks, so only a replan fixes it.${under}`}`, ""))}`);
    for (const c of replan.checks) say(red(block(`- ${c}`, "  ")));
    say(dim(block(`replan: ${forPerson(replan.command)}  (back to ${stageDef(replan.to).title}; put any rulings you've already made in --comment)`, "")));
  }
  const reading = currentReading(f, ref);
  if (full && reading) {
    say(`\n${bold("reading:")}\n${cleanFields(readingPairs(reading), width - 2).replace(/^/gm, "  ")}`);
  }
  const open = openQuestions(loadQuestions(f, ref));
  if (open.length) say(`\n${yellow(`open questions: ${open.map((q) => q.id).join(", ")}`)}  ${dim(`(gw questions ${refString(ref)})`)}`);
  const assumed = assumedAnswers(loadQuestions(f, ref));
  const change = changeAssumed(f, play);
  if (!gate && assumed.length && change) {
    const took = acceptedDefaults(f, ref);
    say(`\n${bold("assumed answers")} ${dim(`(${assumedTitle(took)}):`)}`);
    for (const x of assumed) say(block(assumedLine(x, took), "  "));
    markShown(f, ref, assumed);
    say(dim(`  change one: ${change}`));
  }
  // Gate A's review shows them with their questions.
  if (gate === "A") markShown(f, ref, assumed);
  const signals = gate ? [] : engineSignalLines(f, ref);
  if (signals.length) {
    say(`\n${bold("signals")} ${dim("(prereqs.json, approved at Gate A)")}`);
    for (const l of signals) say(block(l, "  "));
  }
  const stopped = stoppedOn(f, play);
  if (stopped.length) say("");
  for (const x of stopped) say(block(`needs a human: ${x.id}: ${x.text}${x.earlier ? " (raised on an earlier draft and still unruled)" : ""}`, ""));
  if (gate) {
    const hash = opened?.hash;
    if (full || interrupted || replan || open.length || stopped.length) say("");
    for (const row of rowsOf(gateLines(gateBlock(f, play, gate, { ...opened, planLines: Infinity }), details ? "all" : "decide").map(painted), width)) say(row);
    say("");
    if (isGateApproved(f, ref, gate)) say(`gate ${gate} approved: true`);
    if (hash) say(dim(`gate ${gate} hash ${hash}`));
  } else if (existsSync(join(playDir(f, ref), "published.json"))) {
    const notes = notesNow(f, play);
    for (const l of [...(notes?.lines ?? []), ...(notes?.unsure ?? [])]) say(`\n${notes!.wrong ? red(block(l, "")) : yellow(block(l, ""))}`);
    const owed = [...owedLines(f, play), ...laterLines(f, play)];
    if (owed.length) say("");
    for (const l of owed) say(block(l.text, l.tone === "heading" ? "" : "  "));
    if (play.status === "done") for (const c of next.results ?? []) say(`\n${resultsLine(c, true)}`);
    for (const l of lastCheckLines(f, play)) say(l.warn ? yellow(block(l.text, "  ")) : l.text && block(l.text, ""));
  }
  const errors = wholeErrors(f, play);
  if (errors.length) say("");
  for (const l of errors) say(block(l, ""));
  const live = liveNowLines(f, play, width);
  if (live.length) say(`\n${live.join("\n")}`);
  if (play.stage !== "gate_b") for (const l of repsChangedLines(f, play)) say(`\n${yellow(block(l.text, ""))}`);
  // The detail: the engine's full words (status, validator errors, why this next step), for reading, not scanning.
  const detail: string[] = [];
  // Gate B's opening and the credit warning stand in the block above; the rest of the engine's message is here whole.
  const said = (gate === "B" ? confirmedLines(f, play) : []).map((l) => `${l} · `);
  const message = oneLine(said.reduce((m, x) => m.replace(x, () => ""), withoutCreditWarning(play.statusMessage ?? ""))).replace(/\s*·\s*$/, "").trim();
  if (message) detail.push(...wrap(message, width, "  "));
  const last = play.attempts.at(-1);
  if (last?.errors.length && last.outcome !== "success") {
    detail.push(`  last attempt: ${stageDef(last.stage).title} #${last.attempt} · ${last.outcome ?? "open"}`);
    for (const e of last.errors) detail.push(...wrap(oneLine(`error: ${e}`), width, "    "));
  }
  if (next.reason) detail.push(...wrap(oneLine(`why this next step: ${next.reason}`), width, "  "));
  for (const a of next.alternatives ?? []) if (a.command && !a.when && !ways.includes(a)) detail.push(...wrap(oneLine(`or: ${forPerson(a.command)}`), width, "  "), ...(a.reason ? wrap(oneLine(`(${a.reason})`), width, "      ") : []));
  if (!full) {
    for (const a of next.alternatives ?? []) if (a.command && !a.when && !ways.includes(a)) say(dim(block(`or: ${forPerson(a.command)}`, "")));
    say(dim(block(`every check, setting and id: gw show ${refString(ref)} --details · the files: ${playDir(f, play)}`, "")));
  } else if (detail.length) say(`\n${dim("detail:")}\n${detail.map((l) => dim(l)).join("\n")}`);
  if (full && next.review?.length) say(`\nreview in ${playDir(f, play)}: ${next.review.join(", ")}`);
  // The ways on of a choice are printed together, each with its case.
  const choice = choiceLines(next, width);
  const step = choice ? null : (humanNext(play, next, "review") ?? (live.length && play.status === "done" ? { command: `gw check ${play.client}`, hint: CHECK_LIVE } : null));
  if (choice) say(`\n${choice.join("\n")}`);
  if (step) say(`${!full || detail.length || next.review?.length ? "" : "\n"}${fittedNext(step, width)}`);
  if (ways.length) for (const l of waysLines(ways, width)) say(l);
  // Last: only a review that was printed to its end counts as shown.
  if (wasRead(1)) opened?.printed();
  return 0;
}

/** Files under build/ or evidence/ that no other play artifact names; informational for the person only. */
function unreferencedBuildEvidence(f: Factory, ref: PlayRef): string[] {
  const dir = playDir(f, ref);
  const collect = (relativeDir: string): string[] => {
    const absolute = join(dir, relativeDir);
    if (!existsSync(absolute)) return [];
    return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
      const path = join(relativeDir, entry.name);
      return entry.isDirectory() ? collect(path) : entry.isFile() ? [path] : [];
    });
  };
  const candidates = [...collect("build"), ...collect("evidence")].filter((p) => p !== BUILT_GRAPH);
  if (!candidates.length) return [];
  const candidateSet = new Set(candidates);
  const otherFiles: string[] = [];
  const walk = (relativeDir = ""): void => {
    const absolute = join(dir, relativeDir);
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const path = join(relativeDir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && !candidateSet.has(path)) otherFiles.push(path);
    }
  };
  walk();
  const contents = otherFiles.map((path) => {
    try {
      return readFileSync(join(dir, path), "utf8");
    } catch {
      return "";
    }
  });
  return candidates.filter((path) => {
    const name = path.split(/[\\/]/).at(-1)!;
    return !contents.some((text) => text.includes(path) || text.includes(name));
  });
}

const playState = (p: PlayState) => ({ stage: p.stage, status: p.status });

/** Said on stderr before a wait that a person or a script would otherwise wonder about. */
const sayWatching = (x: SilentRun[], ms: number): void =>
  console.error(`Checking whether ${[...new Set(x.map((r) => holderName(r.lease)))].join(" and ")} still answer${x.length === 1 ? "s" : ""} (up to ${Math.ceil(ms / 1000)} s): ${x.map((r) => refString(r.ref)).join(", ")}`);

/** For the inbox: looks at every play whose process has said nothing for too long, so the list has those that don't answer. */
async function watchForSilent(f: Factory, client?: string): Promise<void> {
  const { silentCandidates, watchSilent } = await import("../core/silent.ts");
  await watchSilent(f, silentCandidates(f, client), sayWatching);
}

/** Severity for `gw run` over several plays: a failure, then a play needing a fix, then busy, then fine. */
function worse(a: number, b: number): number {
  const rank = (c: number) => (c === 1 ? 3 : c === 3 ? 2 : c === 4 ? 1 : c === 0 ? 0 : 3);
  return rank(b) > rank(a) ? b : a;
}

/** Output for this invocation: with --json, stdout carries only JSON (anything else printed goes to stderr). */
function makeIo(argv: string[]): Io {
  const [cmd, ...rest] = argv;
  const options = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
  // version/update print their own JSON; gw clay passes its arguments to Clay untouched.
  const json = cmd !== undefined && !["clay", "version", "update", "upgrade"].includes(cmd) && options.includes("--json");
  const out = (line: string) => printLine(1, line);
  if (json) console.log = console.error.bind(console);
  return { json, print: (line) => out(line), emit: (obj) => out(JSON.stringify(obj)) };
}

async function main(argv: string[], io: Io): Promise<number> {
  const cmd = argv[0];
  let rest = argv.slice(1);
  if (cmd === "help" && rest.includes("#")) rest = rest.slice(0, rest.indexOf("#"));
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    if (cmd === "help" && rest.length === 1 && rest[0] === "all") console.log(HELP.trimEnd());
    else if (cmd === "help" && rest.length) return printCommandHelp(rest);
    else console.log(helpOverview(HELP));
    return 0;
  }
  // `gw <command> --help`; `gw clay --help` is the Clay CLI's own help. Words after `--` are arguments, not flags.
  const options = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
  if (cmd !== "clay" && (options.includes("--help") || options.includes("-h"))) return printCommandHelp([cmd, ...options.filter((a) => !a.startsWith("-"))]);
  if (cmd === "--version" || cmd === "-V") {
    console.log(VERSION);
    return 0;
  }

  // `gw clay [--client <id>] …` passes the rest through untouched. Which client, stage and play it runs as
  // comes from GW_PLAY/GW_STAGE/GW_CLIENT or --client; an ambiguous factory is refused, never guessed.
  if (cmd === "clay") {
    const { asPerson } = await import("./person.ts");
    const r = await asPerson((agreed) => gwClay(rest, agreed));
    if (r) printRaw(r);
    return r?.exitCode ?? 1;
  }
  if (cmd === "clay-read") {
    const separator = rest.indexOf("--");
    if (separator !== 1 || !rest[0] || rest.length <= separator + 1) {
      throw new UsageError("Usage: gw clay-read <client>/<play> -- <clay args...>");
    }
    const f = loadFactory();
    const ref = refArg(rest[0], f);
    const play = loadPlay(f, ref);
    const args = rest.slice(separator + 1);
    if (args.some((a) => a === "--output" || a.startsWith("--output=") || a === "-o" || /^-[^-]*o/.test(a))) {
      process.stderr.write(`${JSON.stringify({
        error: {
          code: "output_flag_refused",
          message: "gw clay-read refuses --output / -o because it writes files outside the play folder; read stdout instead",
        },
      })}\n`);
      return 77;
    }
    const classified = classifyClayCommand(args);
    if (classified.cls !== "read") {
      process.stderr.write(`${JSON.stringify({ error: { code: "read_only_refused", message: `gw clay-read only allows Clay commands classified as read; ${classified.reason ?? JSON.stringify(classified)}` } })}\n`);
      return 77;
    }
    const result = clayx(args, { factory: f, client: loadClient(f, play.client), stage: "human", play: ref, mode: f.config.clay });
    const shown = shownAnswer(result);
    printRaw(shown);
    return shown.exitCode;
  }

  // A typo gets a suggestion, not "No factory yet". Every command has a usage line (test/help.test.ts checks).
  if (!commandNames(HELP).includes(cmd)) throw new UsageError(unknownCommand(cmd, argv));
  // Every word the person typed is kept, or the command is refused, before anything else looks at it.
  const named = commandOf(argv);
  if (named) argv.splice(named.words, Infinity, ...withoutOwnComment(named.command, named.spec, argv.slice(named.words)));
  rest = argv.slice(1);
  refuseSplitRef(cmd, rest);
  // Every flag and argument is checked against the command's spec (src/cli/args.ts) before anything runs.
  const p = parseCommand(cmd, cmd === "action" ? options : rest, (sub) => unknownSubcommand(cmd, sub, rest));
  p.refuseBlanks();
  if (!(await typedMayStay(p))) return 1;
  const need = needFor(p.command);

  if (cmd === "test-data") {
    if (process.env.GW_STAGE || process.env.GW_STAGE_PROOF) throw new UsageError("gw test-data is for a person; run it from a shell without GW_STAGE or GW_STAGE_PROOF");
    const f = loadFactory();
    const ref = refArg(need(p.positional[0], "<client>/<play>"), f);
    const operation = need(p.positional[1], "add, delete, or run");
    if (operation !== "add" && operation !== "delete" && operation !== "run") throw new UsageError("test-data needs add, delete, or run");
    const approvalId = p.str("approve");
    const trigger = p.str("trigger");
    const rows = p.str("rows");
    const signalFile = p.str("signal-event");
    const confirmed = p.bool("confirm");
    if (approvalId !== undefined && (trigger !== undefined || rows !== undefined || signalFile !== undefined)) throw new UsageError("use --approve instead of --rows, --signal-event and --trigger");
    if (confirmed && operation !== "delete") throw new UsageError("--confirm is only for test-data delete");
    if (signalFile !== undefined && (operation !== "add" || rows !== undefined)) throw new UsageError("--signal-event is for test-data add, without --rows");
    const { manageTestData, signalEventRows } = await import("../core/test-data.ts");
    let signalRows: string | undefined;
    if (signalFile !== undefined) {
      let text: string;
      try {
        text = readFileSync(signalFile === "-" ? 0 : signalFile, "utf8");
      } catch (e) {
        throw new UsageError(`--signal-event: cannot read ${signalFile === "-" ? "stdin" : signalFile} (${(e as Error).message})`);
      }
      signalRows = signalEventRows(text);
    }
    const r = manageTestData(f, ref, approvalId !== undefined ? { operation, approvalId, confirmed }
      : signalRows !== undefined ? { operation, rows: signalRows, trigger, confirmed, signalEvents: true }
      : { operation, rows: need(rows, "--rows or --signal-event"), trigger, confirmed });
    printRaw(shownAnswer(r));
    return r.exitCode;
  }

  if (cmd === "doctor") {
    const { runDoctor, printDoctor } = await import("./doctor.ts");
    if (p.bool("fix")) {
      const { ensureClayCli } = await import("./claycli.ts");
      const { clayCatalogStaleReason, clayOfficialSkillsStaleReason, refreshClayCatalog } = await import("./clay-maintenance.ts");
      const { refreshOfficialClaySkills } = await import("../clay/official.ts");
      const { CLAY_VERSION } = await import("./claycli.ts");
      // A fix that can't be made (GW_CLAY_BIN pinned to another version, offline) is one more finding: say why,
      // then still print every check, which is what someone running doctor came for.
      let clayBinPath: string | null = null;
      try {
        clayBinPath = ensureClayCli(console.log);
      } catch (e) {
        console.error(`✗ Couldn't install the pinned Clay CLI: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (clayBinPath && clayCatalogStaleReason() !== null) {
        try {
          const how = await refreshClayCatalog(clayBinPath);
          console.log(`✓ Clay ${CLAY_VERSION} catalog ${how === "reused" ? "reused from cache" : "checked"}`);
        } catch (e) {
          console.error(`✗ Couldn't refresh the Clay catalog: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (clayOfficialSkillsStaleReason() !== null) {
        try {
          const how = await refreshOfficialClaySkills(CLAY_VERSION);
          console.log(`✓ Clay ${CLAY_VERSION} official skills ${how === "reused" ? "restored from cache" : "downloaded"}`);
        } catch (e) {
          console.error(`✗ Couldn't refresh the official Clay skills: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      // Asking for --fix is the consent: trust the factory folder so Herdr stage panes don't stop at the prompt.
      const root = findFactoryRoot();
      const { factoryTrustCheck } = await import("./doctor.ts");
      if (root && factoryTrustCheck(loadFactory(root)).ok === false) {
        const { trustFolder, TrustError } = await import("../runner/claude-trust.ts");
        try {
          const r = trustFolder(root);
          console.log(`✓ Claude Code trusts ${r.dir} (backup: ${r.backup})`);
        } catch (e) {
          if (!(e instanceof TrustError)) throw e;
          console.log(`✗ ${e.message}`);
        }
      }
      if (root) {
        const { sweepStageSettings } = await import("../runner/headless.ts");
        const swept = sweepStageSettings(loadFactory(root));
        if (swept) console.log(`✓ Removed ${swept} leftover stage settings file${swept === 1 ? "" : "s"}`);
      }
      if (root) {
        const { fixRetiredMcpStages } = await import("./doctor.ts");
        try {
          const backup = fixRetiredMcpStages(root);
          if (backup) console.log(`✓ Removed retired agents.mcpStages from factory.yaml (backup: ${backup})`);
        } catch (e) {
          console.log(`✗ Couldn't remove retired agents.mcpStages: ${e instanceof Error ? e.message : String(e)}`);
        }
        const key = (await import("../core/damaged-key.ts")).fixDamagedKey(root);
        if (key) console.log(key);
        const { ignoreLinesFixed } = await import("./ignore-lines.ts");
        try {
          const added = ignoreLinesFixed(root);
          if (added) console.log(added);
        } catch (e) {
          console.log(`✗ Couldn't add to .gitignore: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    if (p.bool("fix")) {
      const root = findFactoryRoot();
      if (root) {
        const f = loadFactory(root);
        const { workspaceFactsCheck } = await import("./doctor.ts");
        const { refreshWorkspace } = await import("../core/workspace.ts");
        for (const id of listClients(f)) {
          if (!workspaceFactsCheck(f, id)) continue;
          try {
            await refreshWorkspace(f, id);
            console.log(`✓ ${id}'s workspace.json collected again from Clay`);
          } catch (e) {
            console.log(`✗ Couldn't collect ${id}'s workspace.json again: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }
    }
    const { versionCheckLine, versionReport } = await import("./update-check.ts");
    return printDoctor([...runDoctor(), versionCheckLine(await versionReport())]);
  }
  if (cmd === "start") {
    if (p.bool("check")) {
      const { factoryOnboarded } = await import("../core/readiness.ts");
      return findFactoryRoot() && factoryOnboarded(loadFactory()) ? 0 : 1;
    }
    if (!process.stdin.isTTY) {
      const { dim, nextLine } = await import("./format.ts");
      console.log("gw start asks you a few questions, so it needs a terminal.");
      console.log(dim("The same steps by hand:"));
      for (const step of ["gw demo", "gw init ~/factory", "gw client add <id> --domain <company.com>", "gw client login <id>", "gw client research <id>", "gw client sheet <id>", 'gw idea <id> "<ask>"']) console.log(`  ${step}`);
      console.log(nextLine("gw start", "in your own terminal"));
      return 0;
    }
    const { runStart } = await import("./start.ts");
    return runStart();
  }
  if (cmd === "demo") {
    const { runDemo } = await import("./demo.ts");
    await runDemo();
    const { dim, nextLine } = await import("./format.ts");
    console.log(`\n${dim("Try it yourself, one command at a time, still on the twin: https://docs.greenware.sh/install#step-by-step-in-twin-mode")}`);
    console.log(nextLine("gw start", "set up your own factory and first client"));
    return 0;
  }
  if (cmd === "update" || cmd === "upgrade" || cmd === "version") {
    const check = await import("./update-check.ts");
    const json = p.bool("json");
    if (cmd === "version" && p.bool("hook")) {
      const out = await check.claudeHookOutput();
      if (out) console.log(out);
      return 0;
    }
    if (p.bool("check")) return check.runVersionCheck(json);
    if (cmd === "version") {
      if (json) console.log(JSON.stringify({ version: VERSION, install: (await import("./update.ts")).installKind() }, null, 2));
      else console.log(check.versionLine());
      return 0;
    }
    const { runUpdate } = await import("./update.ts");
    return runUpdate(p.positional[0]);
  }

  if (cmd === "init") {
    const runner = p.str("runner");
    const clay = p.str("clay");
    if (runner !== undefined && !(RUNNERS as readonly string[]).includes(runner)) throw new UsageError(`--runner must be one of ${RUNNERS.join(", ")}; got "${runner}"`);
    if (clay !== undefined && !(CLAY_MODES as readonly string[]).includes(clay)) throw new UsageError(`--clay must be one of ${CLAY_MODES.join(", ")}; got "${clay}"`);
    const root = resolve(p.positional[0] ?? process.env.GW_HOME ?? process.cwd());
    const remembered = rememberedFactory();
    // `gw init <existing factory> --remember`: switch the remembered factory without re-initializing.
    const { dim, green, nextLine } = await import("./format.ts");
    if (p.bool("remember") && existsSync(join(root, "factory.yaml")) && runner === undefined && clay === undefined) {
      rememberFactory(root);
      console.log(`${green("✓")} gw now uses ${root} from any folder${remembered && remembered !== root ? ` (was ${remembered})` : ""}.`);
      console.log(nextLine("gw status"));
      return 0;
    }
    mkdirSync(root, { recursive: true });
    const f = initFactory(root, { runner: runner as FactoryConfig["runner"] | undefined, clay: clay as FactoryConfig["clay"] | undefined });
    console.log(`${green("✓")} Created a factory in ${f.root}`);
    console.log(dim(`  runner=${f.config.runner} · clay=${f.config.clay}`));
    // Never silently replace the factory a person already works in (a test or a second factory would hijack it).
    if (!remembered || remembered === f.root || p.bool("remember")) {
      rememberFactory(f.root);
      console.log(dim("  gw now uses it from any folder."));
    } else {
      console.log(`  Your remembered factory stays ${remembered}; use GW_HOME=${f.root} or gw init ${f.root} --remember`);
    }
    // Herdr stage panes stop at Claude Code's folder-trust prompt in a folder nobody trusted: ask now, while a person is here.
    const { offerPaneTrust } = await import("../runner/claude-trust.ts");
    if (process.stdin.isTTY) {
      const { ttyAsker } = await import("./tty.ts");
      const r = ttyAsker();
      try {
        await offerPaneTrust(f.root, f.config.runner, (q) => r.question(q), console.log);
      } finally {
        r.close();
      }
    } else await offerPaneTrust(f.root, f.config.runner, null, console.log);
    console.log(nextLine("gw client add <id> --domain <company.com>", "or gw start for a guided setup"));
    return 0;
  }

  if (cmd === "skills") return (await import("./skills.ts")).skillsCommand(p, io);

  if (cmd === "inbox" && p.bool("hook")) {
    if (rest.length > 1) throw new UsageError("--hook is what the Claude Code plugin runs, and it goes alone: gw inbox --hook. Leave it out here");
    const out = (await import("./notify-view.ts")).waitingHookOutput();
    if (out) console.log(out);
    return 0;
  }

  const f = loadFactory();
  /** For the commands that keep a person's words: whether they said these hold no secret, and the command that says so. */
  const letThrough = new Set<string>();
  const vouched = (ref: PlayRef) => vouchedWords(p, rest.slice(p.command.split(" ").length - 1), { subject: refString(ref), others: ["A", "B", "reading", ...AGENT_STAGES, ...questionIds(f, ref)] }, (what) => void letThrough.add(what));
  /** Once the words are saved: that --not-a-secret let them through, and which they were. Never the words. */
  const recordVouched = (ref: PlayRef) => {
    if (letThrough.size) appendEvent(f, ref, "note", { notASecret: { in: [...letThrough], by: process.env.USER ?? "human" } });
  };

  switch (cmd) {
    case "client":
      return clientCommand(f, p, need, io);
    case "idea":
      return ideaCommand(f, p, io, { ...runFlags(p), id: p.str("id"), from: p.str("from") === undefined ? undefined : existingPlay(f, p.str("from")!) });
    case "run": {
      const detach = p.bool("detach");
      // A play whose idea names another client starts only when a person names the play (ORCHID-757).
      // Nor does a damaged one, and neither keeps the others from running.
      const damaged = p.positional[0] ? [] : damagedPlays(f);
      const sound = (x: PlayRef) => !damaged.some((d) => d.ref === refString(x));
      const held = p.positional[0] ? [] : heldPlays(f, listPlays(f).filter(sound));
      /** The damaged plays this run would have started: each is a failed result, and a play that needs fixing (exit 3). */
      const missed = (...statuses: PlayState["status"][]) => {
        const due = new Set(listPlays(f).filter((x) => statuses.includes(x.status)).map(refString));
        return damaged.filter((d) => due.has(d.ref)).map((d) => ({ command: "run", ref: d.ref, ok: false, error: { code: "refused", message: `it is damaged: ${d.problem}` } }));
      };
      /**
       * The plays among these whose process has them and doesn't answer: said, and exit 3, or a scheduled gw run would end
       * well every time while the play stands still. Last, because it may take a moment to be sure.
       */
      const silent = async (refs: PlayRef[]) => {
        const { silentMessage, stopCommand, watchSilent } = await import("../core/silent.ts");
        const found = await watchSilent(f, refs, sayWatching);
        for (const x of found) console.error(`gw: ${refString(x.ref)}: ${silentMessage(x)}`);
        return found.map((x) => ({ ref: refString(x.ref), lease: { ...x.lease, pid: knownPid(x.lease.pid) }, message: silentMessage(x), next: stopCommand(x) }));
      };
      const sayHeld = () => {
        if (io.json) return;
        for (const h of held) io.print(heldLine(h));
        for (const d of damaged) io.print(`${d.ref} was not started: it is damaged (${d.problem}). To see how to put it back: gw doctor`);
      };
      if (usingHerdr(f)) {
        // In Herdr each play's viewer pane drives its own engine: make sure every active play has one.
        const active = p.positional[0] ? [loadPlay(f, refArg(p.positional[0], f))] : listPlays(f).filter((x) => x.status !== "done" && x.status !== "stopped" && x.status !== "retired" && !isHeld(x) && sound(x));
        if (!active.length && !held.length && !damaged.length && !io.json) io.print("No active plays.");
        const results: Record<string, unknown>[] = missed("ready", "running");
        let code = results.length ? 3 : 0;
        const until = Date.now() + REPORT_IN_MS; // for all of them together
        for (const x of active) {
          if (p.positional[0]) releaseHold(f, x);
          if (!playDamage(f, x)) openPlay(f, x, until);
          const r = landing(f, { command: "run", ref: x, play: loadPlay(f, x), from: playState(x), t0: nowIso() });
          if (!io.json) for (const l of r.text) io.print(l);
          results.push(r.json);
          code = worse(code, r.code);
        }
        sayHeld();
        const notAnswering = p.positional[0] ? [] : await silent(active);
        if (io.json) io.emit(p.positional[0] && results[0] ? results[0] : { command: "run", results, held, ...(notAnswering.length ? { notAnswering } : {}), ...(damaged.length ? { damaged } : {}) });
        return notAnswering.length ? worse(code, 3) : code;
      }
      if (p.positional[0]) {
        const ref = refArg(p.positional[0], f);
        const before = loadPlay(f, ref);
        assertNotRetired(before, "run");
        releaseHold(f, ref);
        if (process.env[KEEP_WAITING]) return emit(io, landing(f, { command: "run", ref, from: playState(before), t0: nowIso(), play: await runHere(f, ref, { keep: true }) }));
        if (loginWait(before)) resetForRetry(f, ref, undefined, { unasked: true });
        return carryOn(f, io, { command: "run", ref, from: playState(before), t0: nowIso() }, { detach });
      }
      if (detach) throw new UsageError("--detach needs a play: gw run <client>/<play> --detach (gw run without one runs every ready play here)");
      // Also what goes on by itself (a wait that is over, a login that works again, a run whose process died, wait-out.ts),
      // and what a kill left half-way at a gate or at Clarify (pick-up.ts).
      const plays = listPlays(f).filter(sound);
      const ready = plays.filter((x) => goesOnByItself(f, x) || (!pendingWait(x) && goesOnInTime(f, x)));
      /** The plays another gw has in hand: said, and no failure, so a scheduled gw run beside others ends well. Not in `results`, which is what this run did. */
      const inHand: { ref: PlayRef; lease: PlayBusyError["lease"]; said: boolean }[] = [];
      const sayLeft = (x: (typeof inHand)[number]) => {
        if (!io.json && !x.said) io.print(`${refString(x.ref)} is already being run by ${holderName(x.lease)}, so this gw run leaves it alone.`);
        x.said = true;
      };
      const leave = (ref: PlayRef, lease: PlayBusyError["lease"]) => {
        const x = { ref, lease, said: false };
        inHand.push(x);
        if (!looksSilent(lease)) sayLeft(x); // else once it is known whether that process still answers
      };
      for (const x of plays.filter((p) => p.status === "running" && !ready.includes(p) && !isHeld(p))) {
        const run = inspectRun(f, x);
        if (run.state === "live" && run.lease) leave(x, run.lease);
      }
      if (!ready.length && !inHand.length && !held.length && !damaged.length && !io.json) io.print("No ready plays.");
      // Every ready play runs, whatever the others do; the exit code is the worst of them.
      const results: Record<string, unknown>[] = missed("ready");
      let code = results.length ? 3 : 0;
      const failed = (x: PlayRef, e: unknown) => {
        const c = classify(e);
        console.error(`gw: ${refString(x)}: ${c.message}`);
        if (!io.json) console.error(`docs: ${docsFor(c.message, c.code)}`);
        results.push({ command: "run", ref: refString(x), ok: false, error: { code: c.code, message: c.message, ...c.details } });
        code = worse(code, c.exit);
      };
      for (const x of ready) {
        const t0 = nowIso();
        // Nobody told gw to start this one: it goes on only if it still would once this process holds it.
        try {
          // The other plays don't sit its waits out: one is left to the background below.
          const play = await runHere(f, x, { onWait: "return", mayGoOn: stillInTurn(f, x) });
          const r = landing(f, { command: "run", ref: x, play, from: playState(x), t0 });
          if (!io.json) for (const l of r.text) io.print(l);
          results.push(r.json);
          code = worse(code, r.code);
        } catch (e) {
          // Another process has it: nothing is wrong. Between two of its stages a play looks ready, so it may have been listed as one.
          if (e instanceof PlayBusyError) {
            leave(x, e.lease);
            continue;
          }
          failed(x, e);
        }
      }
      for (const x of listPlays(f).filter(sound)) {
        try {
          leaveWaiting(f, x);
          const run = inspectRun(f, x);
          if (!io.json && diedLongAgo(x, run)) io.print(`${refString(x)}: ${longDead(x, run)}. To go on: gw retry ${refString(x)}`);
        } catch (e) {
          failed(x, e); // the other plays still get their process
        }
      }
      sayHeld();
      const notAnswering = await silent(inHand.map((x) => x.ref));
      const others = inHand.filter((x) => !notAnswering.some((n) => n.ref === refString(x.ref)));
      others.forEach(sayLeft);
      const alreadyRunning = others.map(({ ref, lease }) => ({ ref: refString(ref), lease: { ...lease, pid: knownPid(lease.pid) } }));
      if (io.json) io.emit({ command: "run", results, held, ...(alreadyRunning.length ? { alreadyRunning } : {}), ...(notAnswering.length ? { notAnswering } : {}), ...(damaged.length ? { damaged } : {}) });
      return notAnswering.length ? worse(code, 3) : code;
    }
    case "wait": {
      const ref = existingPlay(f, need(p.positional[0], "play"));
      return waitFor(f, io, ref, p.int("timeout") ?? 540);
    }
    case "inbox": {
      // The triage inbox (ORCHID-280): one list across clients, worst first. Never calls Clay: published workflows
      // come from the last gw check.
      const { inboxLine, listInbox } = await import("../core/inbox.ts");
      const client = clientArg(f, p.str("client"), argv);
      const action = p.positional[0];
      if (action !== undefined) {
        if (action !== "ack" && action !== "snooze") throw new UsageError(`gw inbox takes ack or snooze, not "${action}": gw inbox ack <key> --reason "<why>"`);
        if (p.bool("notify")) throw new UsageError(`--notify sends notices and hides nothing, so it goes without ${action}`);
        const key = need(p.positional[1], "item key (from gw inbox --json)");
        const reason = p.str("reason");
        if (!reason?.trim()) throw new UsageError(`--reason is required: gw inbox ${action} ${key} --reason "<why this doesn't need anyone>"`);
        const { acknowledge, parseDuration } = await import("../core/inbox-acks.ts");
        const all = listInbox(f, { client, includeHidden: true });
        const item = all.find((x) => x.key === key);
        if (!item) {
          const keys = all.map((x) => x.key);
          throw new FactoryError(`No inbox item ${key}.${keys.length ? ` Items now: ${keys.slice(0, 8).join(", ")}${keys.length > 8 ? ", …" : ""}` : " Nothing is in the inbox."}`);
        }
        if (item.damaged) throw new FactoryError(`${item.play} can't be hidden while it is damaged: nobody can see what it needs. ${item.title}. Run gw doctor for the file and how to put it back.`);
        const untilMs = action === "snooze" ? parseDuration(p.str("for") ?? "1d") : undefined;
        if (action === "ack" && p.str("for") !== undefined) throw new UsageError("--for goes with snooze: gw inbox snooze <key> --for 3d --reason \"…\"");
        const { askingOfAddresses } = await import("./person.ts");
        const ack = await askingOfAddresses((address) => acknowledge(f, item, reason, { untilMs, for: p.str("for"), vouched: { ...vouchedWords(p, rest, { subject: action, others: [key, item.client, p.str("for") ?? ""] }), address } }));
        if (!ack) return 1;
        if (io.json) {
          io.emit({ command: `inbox ${action}`, key, ack });
          return 0;
        }
        const { green, dim } = await import("./format.ts");
        io.print(`${green("✓")} ${action === "ack" ? "Acknowledged" : `Snoozed until ${ack.until!.slice(0, 16).replace("T", " ")} UTC`}: ${item.play ?? item.client} (${item.kind})`);
        io.print(dim("  hidden until its facts change (a new failure, another snapshot, more spend)"));
        return 0;
      }
      if (p.bool("notify")) {
        if (p.bool("all") || p.bool("line")) throw new UsageError("--notify sends notices and lists nothing, so it goes without --all and --line");
        const { notifyWaiting } = await import("../core/notices.ts");
        const { failedLine, notifyLines } = await import("./notify-view.ts");
        await watchForSilent(f, client);
        const report = await notifyWaiting(f, { client });
        if (io.json) io.emit({ command: "inbox notify", ok: !report.failed.length, ...report });
        else for (const l of notifyLines(f, report)) io.print(l);
        for (const x of report.failed) {
          console.error(`gw: ${failedLine(x)}`);
          if (!io.json) console.error(`docs: ${docsFor(failedLine(x))}`);
        }
        return report.failed.length ? 1 : 0;
      }
      // Not for the one line Herdr's tab bar asks for all the time: that goes by what was found before.
      if (!p.bool("line")) await watchForSilent(f, client);
      const items = listInbox(f, { client, includeHidden: p.bool("all") });
      if (p.bool("line")) {
        const line = inboxLine(items.filter((x) => !x.ack));
        if (line) io.print(line);
        return 0;
      }
      if (io.json) {
        io.emit(items);
        return 0;
      }
      const { dim, nextLine, truncate } = await import("./format.ts");
      const { inboxFooter, inboxItemLines } = await import("./inbox-view.ts");
      const width = termWidth();
      const footer = inboxFooter(f, client, width);
      const shown = items.filter((x) => !x.ack).length;
      if (!items.length) {
        io.print("Nothing needs you.");
        for (const l of footer) io.print(l);
        if (footer.some((l) => l.includes("not checked yet"))) io.print(nextLine(client ? `gw check ${client}` : "gw check --all"));
        return 0;
      }
      io.print(`${shown ? `${shown} thing${shown === 1 ? "" : "s"} need${shown === 1 ? "s" : ""} you` : "Nothing needs you"}${client ? ` at ${client}` : ""}, worst first`);
      io.print("");
      for (const l of inboxItemLines(items, width)) io.print(l);
      io.print("");
      for (const l of footer) io.print(l);
      const first = items.find((x) => !x.ack && !x.damaged);
      if (first) io.print(dim(truncate(`hide one until it changes: gw inbox ack ${first.key} --reason "<why>"`, width)));
      return 0;
    }
    case "check": {
      // The post-publish check (ORCHID-280): read-only Clay calls, cached for gw inbox.
      const { checkAll, checkClient, couldNotCheck } = await import("../core/check.ts");
      const target = clientArg(f, p.positional[0], argv);
      if (target !== undefined && p.bool("all")) throw new UsageError("gw check takes a client or --all, not both");
      if (target === undefined && !p.bool("all")) throw new UsageError(`gw check needs a client or --all: gw check --all, or gw check <client> (${listClients(f).join(", ") || "no clients yet"})`);
      if (p.bool("quiet") && io.json) throw new UsageError("gw check takes --quiet or --json, not both: --json always prints");
      const results = target !== undefined ? [checkClient(f, target)] : checkAll(f);
      if (p.bool("quiet")) {
        const { quietLines } = await import("./check-quiet.ts");
        // Cron mails this, so no line is cut to a terminal's width.
        for (const l of quietLines(f, target, results, process.stdout.isTTY ? termWidth() : 1000)) io.print(l);
        return results.some((r) => r.plays.some((x) => couldNotCheck(x).length)) ? 1 : 0;
      }
      if (io.json) {
        io.emit(results);
        return results.some((r) => r.plays.some((x) => couldNotCheck(x).length)) ? 1 : 0;
      }
      const { dim, green, nextLine, red, truncate } = await import("./format.ts");
      const width = termWidth();
      let failed = false;
      for (const r of results) {
        const found = r.plays.flatMap((x) => x.items);
        const errors = r.plays.flatMap((x) => couldNotCheck(x).map((why) => ({ play: x.play, why })));
        failed ||= errors.length > 0;
        const { INBOX_KINDS } = await import("../core/inbox.ts");
        const counts = INBOX_KINDS.filter((k) => found.some((x) => x.kind === k)).map((k) => `${found.filter((x) => x.kind === k).length} ${k}`).join(", ");
        const n = r.plays.length;
        const stopped = r.plays.filter((x) => x.paused).length;
        const notes = r.plays.flatMap((x) => (x.notes ?? []).filter((note) => !x.unread?.includes(note)).map((note) => `${x.play}: ${note}`));
        const fine = errors.length ? "" : notes.length ? `, nothing wrong found; ${notes.length} thing${notes.length === 1 ? "" : "s"} couldn't be compared` : stopped === n ? ", paused" : ", all fine";
        io.print(n === 0 ? dim(`${r.client}: no published workflows to check`)
          : `${errors.length ? red("✗") : green("✓")} ${r.client}: checked ${n} published workflow${n === 1 ? "" : "s"}${counts ? `: ${counts}` : fine}`);
        for (const e of errors) io.print(red(truncate(`  couldn't check ${e.play}: ${e.why}`, width)));
        // A called function's drift or change since Gate B names the fields and the fix here, not only in the inbox.
        for (const x of found.filter((i) => /:fn(-changed)?:|:source$/.test(i.key))) io.print(`  ${x.play}: ${x.title}`);
        for (const note of notes) io.print(dim(`  ${note}`));
        for (const x of r.plays) if (x.paused) io.print(dim(`  ${x.play}: ${x.paused}`));
      }
      io.print(dim("Read-only: no credits spent; every call is in the client's ledger."));
      if (results.some((r) => r.plays.some((x) => x.items.length || couldNotCheck(x).length))) io.print(nextLine(target ? `gw inbox --client ${target}` : "gw inbox"));
      return failed ? 1 : 0;
    }
    case "models": {
      if (io.json) {
        const { allAgentSettings } = await import("../core/agents.ts");
        io.emit(allAgentSettings(f));
        return 0;
      }
      const { allAgentSettings } = await import("../core/agents.ts");
      const { dim, table } = await import("./format.ts");
      const all = allAgentSettings(f);
      // Where a setting came from is secondary: "default" says nothing was set, anything else names the factory.yaml key.
      const from = (source: string) => dim(source === "default" ? "default" : source.replace(/ \(tier\)$/, ""));
      console.log(`The model and effort each of the ${all.length} agents runs with, and where it's set.`);
      console.log("");
      console.log(table(["AGENT", "TIER", "MODEL", "FROM", "EFFORT", "FROM"], all.map((a) => [a.agent, a.tier, a.model.value, from(a.model.source), a.effort.value, from(a.effort.source)]), { flex: 5 }));
      console.log("");
      console.log(dim("Change one in factory.yaml: models.<agent|tier>, agents.effort.<agent|tier>"));
      return 0;
    }
    case "bench": {
      if (p.command === "bench list") {
        const { listSuites } = await import("../core/bench.ts");
        const { renderSuites } = await import("./bench-view.ts");
        const suites = listSuites(f);
        if (io.json) {
          io.emit(suites.map((s) => ({ name: s.name, plays: s.suite?.plays.map((x) => x.name) ?? null, configurations: s.suite?.configurations.map((c) => c.name) ?? null, start: s.suite?.suite.start ?? null, end: s.suite?.suite.end ?? null, problem: s.problem ?? null, lastResult: s.lastResult ?? null })));
          return 0;
        }
        const { dim, nextLine } = await import("./format.ts");
        if (!suites.length) {
          console.log("No benchmark suites yet: a suite is <factory>/benchmarks/<suite>/suite.yaml.");
          console.log(nextLine("see docs.greenware.sh/cookbook/model-and-effort-tuning", "the suite format and a first bench"));
          return 0;
        }
        console.log(renderSuites(suites.map((s) => ({ name: s.name, ...(s.suite ? { plays: s.suite.plays.length, configurations: s.suite.configurations.length, range: `${s.suite.suite.start} → ${s.suite.suite.end}` } : {}), ...(s.problem ? { problem: s.problem } : {}), ...(s.lastResult ? { lastResult: s.lastResult } : {}) }))));
        const first = suites.find((s) => s.suite);
        if (first) console.log(nextLine(`gw bench run ${first.name}`, "replay it on the twin"));
        else console.log(dim("Fix the invalid suite's suite.yaml, then gw bench run <suite>."));
        return 0;
      }
      if (p.command !== "bench run") throw unknownSubcommand("bench", p.command.split(" ")[1]);
      const { runBench } = await import("../core/bench.ts");
      const { renderBench } = await import("./bench-view.ts");
      const { dim, green, red } = await import("./format.ts");
      const { relative } = await import("node:path");
      const suite = need(p.positional[0], "suite");
      const { results, file } = await runBench(f, suite, {
        trials: p.int("trials"),
        yes: p.bool("yes"),
        keep: p.bool("keep"),
        onStart: ({ runner, trials, agentRuns }) => {
          if (runner === "headless") console.log(dim(`This runs about ${agentRuns} stage agents on your Claude login (${trials} trial${trials === 1 ? "" : "s"} per play and configuration; retries and build loops add more).`));
        },
        onTrial: (configuration, t) => console.log(`${t.result === "completed" ? green("✓") : red("✗")} ${configuration} · ${t.play} #${t.trial}: ${t.result === "completed" ? "completed" : t.result === "setup_failed" ? "setup failed" : `${t.finalStatus} at ${t.finalStage}`}`),
      });
      const shown = relative(f.root, file);
      if (io.json) io.emit({ file: shown, results });
      else {
        console.log("");
        console.log(renderBench(results, shown));
      }
      // A failed trial is a result; a recording that wouldn't replay is a broken suite, so the exit says so (after the results are written).
      return results.configurations.some((c) => c.setupFailed) ? 1 : 0;
    }
    case "blueprints": {
      const { factoryBlueprintsDir, resolveBlueprints } = await import("../core/blueprints.ts");
      const { blueprintUseCounts } = await import("../core/blueprint-usage.ts");
      const set = resolveBlueprints(f.root);
      const uses = blueprintUseCounts(f);
      if (io.json) {
        io.emit({ factoryDir: factoryBlueprintsDir(f.root), blueprints: set.map((b) => ({ ...b, uses: uses.get(b.id) ?? 0 })) });
        return 0;
      }
      const { dim, nextLine, table } = await import("./format.ts");
      if (!set.length) {
        console.log("No blueprints: Decompose has nothing to match a play against.");
        console.log(nextLine(`mkdir -p ${factoryBlueprintsDir(f.root)}/<id>`, "then write its blueprint.md"));
        return 0;
      }
      const own = set.filter((b) => b.source !== "package").length;
      const count = (id: string) => uses.get(id) ?? 0;
      console.log(`${set.length} blueprints Decompose can match (${set.length - own} shipped, ${own} your own)`);
      const rows = set.map((b) => [b.id, b.source === "package" ? "shipped" : b.overrides ? "factory, replaces shipped" : "factory", `${count(b.id)} play${count(b.id) === 1 ? "" : "s"}`, b.title]);
      console.log(table(["id", "source", "used by", "title"], rows));
      console.log(dim("\nAdd your own as blueprints/<id>/blueprint.md in your factory."));
      const most = [...set].sort((x, y) => count(y.id) - count(x.id))[0]!;
      if (count(most.id)) console.log(nextLine(`gw blueprint show ${most.id}`, "the plays that used it"));
      else console.log(nextLine(`gw idea ${listClients(f)[0] ?? "<client>"} "<the raw ask>"`));
      return 0;
    }
    case "blueprint": {
      if (p.command === "blueprint promote") {
        const { blueprintPromote } = await import("./blueprint-promote.ts");
        return blueprintPromote(f, p, existingPlay(f, need(p.positional[0], "play")), io);
      }
      if (p.command !== "blueprint show") throw unknownSubcommand("blueprint", p.command.split(" ")[1]);
      // `gw blueprint show <id>`: every play that used it, across clients.
      const { blueprintHash, resolveBlueprints, undeclaredFiles } = await import("../core/blueprints.ts");
      const { blueprintUsage, usageLine } = await import("../core/blueprint-usage.ts");
      const id = need(p.positional[0], "blueprint id");
      const blueprint = resolveBlueprints(f.root).find((b) => b.id === id) ?? null;
      const plays = blueprintUsage(f, id);
      const notCopied = blueprint ? undeclaredFiles(blueprint.dir) : [];
      if (!blueprint && !plays.length) {
        const known = resolveBlueprints(f.root).map((b) => b.id);
        const s = closest(id, known);
        throw new UsageError(`No blueprint "${id}" and no play used one.${s ? ` Did you mean \`gw blueprint show ${s}\`?` : ""} See \`gw blueprints\`.`);
      }
      if (io.json) {
        io.emit({ id, blueprint: blueprint && { ...blueprint, hash: blueprintHash(blueprint.dir), notCopied }, plays });
        return 0;
      }
      const { dim, nextLine, table, termWidth, truncate } = await import("./format.ts");
      console.log(blueprint ? `${id}: ${blueprint.title} (${blueprint.source}@${blueprintHash(blueprint.dir)})` : `${id}: no longer in this factory's blueprints`);
      if (notCopied.length) console.log(dim(`  not copied to plays (blueprint.md doesn't link to them): ${notCopied.join(", ")}`));
      if (!plays.length) {
        console.log("No play has used it yet.");
        const client = listClients(f)[0] ?? "<client>";
        console.log(nextLine(`gw idea ${client} "<the raw ask>"`));
        return 0;
      }
      // One row per play (the owner's usageLine, in columns); the plan's declared deviations under it, dimmed.
      const lines = table(["play", "version", "outcome", "updated"], plays.map((u) => usageLine(u).split("  "))).split("\n");
      console.log(lines[0]);
      plays.forEach((u, i) => {
        console.log(lines[i + 1]);
        if (u.deviation) console.log(dim(`  plan: ${truncate(u.deviation, termWidth() - 8)}`));
      });
      console.log(nextLine(`gw show ${plays[0]!.play}`));
      return 0;
    }
    case "status": {
      const client = clientArg(f, p.positional[0], argv); // `gw status nope` is an unknown client, not an empty board
      if (p.bool("watch")) {
        if (!process.stdout.isTTY) throw new UsageError("status --watch needs a terminal; poll gw status --json instead");
        for (;;) {
          const plays = listPlays(f, client);
          const damaged = damagedPlays(f, client);
          // Play refs are gw:// links while color is on: Ctrl-click focuses the play's Herdr tab.
          process.stdout.write(`\x1b[H\x1b[2J${plays.length || damaged.length ? renderStatus(f, plays, { links: linksOn(), damaged }) : "No plays yet."}\n\n${dim("refreshing every 2s · ctrl+c to close")}\n`);
          await Bun.sleep(2000);
        }
      }
      const { plays, problems, unverified } = listPlaysWithProblems(f, client);
      // A damaged play is a row of its own, first; the rest of the board still prints. A state.json that can't be read is
      // also named on stderr: factories' own CI checks look for that line (examples/automation/factory-check.yml).
      const damaged = damagedPlays(f, client);
      for (const x of problems) {
        console.error(`gw: warning: skipped ${refString(x.ref)}: ${x.message}`);
        if (!io.json) console.error(`docs: ${docsFor(x.message)}`);
      }
      // A play the engine would refuse to run is not healthy, even though its state file reads fine.
      for (const x of unverified) {
        console.error(`gw: warning: ${refString(x.ref)} can't be run here: ${x.message}`);
        if (!io.json) console.error(`docs: ${docsFor(x.message)}`);
      }
      if (p.bool("full")) io.print(JSON.stringify(plays, null, 2));
      else if (io.json) io.emit([...inOnePass(f, () => plays.map((x) => statusItem(f, x))), ...damaged.filter((d) => !plays.some((x) => refString(x) === d.ref)).map((d) => damagedStatusItem(d))]);
      else if (plays.length || damaged.length) console.log(renderStatus(f, plays, { damaged }));
      else {
        // An empty board says so, then how to start: a play for the client named (or the only one), else a client.
        const clients = client !== undefined ? [client] : listClients(f);
        console.log(client !== undefined ? `No plays for ${client} yet.` : "No plays yet.");
        console.log(clients.length ? nextLine(`gw idea ${clients.length === 1 ? clients[0] : "<client>"} "<raw idea>"`) : nextLine("gw client add <id> --domain <company.com>", "add a client first"));
      }
      return damaged.length || unverified.length ? 1 : 0;
    }
    case "validate": {
      const { ClayTargetError, assertStageContext, renderClayTargetError, resolveClayTarget } = await import("../clay/target.ts");
      let stagePlay: PlayRef | undefined;
      if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF) {
        try {
          const target = resolveClayTarget(f, { GW_PLAY: process.env.GW_PLAY, GW_STAGE: process.env.GW_STAGE, GW_CLIENT: process.env.GW_CLIENT }, {});
          assertStageContext(f, target, process.env.GW_STAGE_PROOF);
          if (target.stage === "human" || !target.play) {
            throw new ClayTargetError("untrusted_stage", "GW_STAGE does not identify a current engine-started stage", { retryable: false, hint: "unset GW_STAGE, GW_PLAY and GW_STAGE_PROOF in your shell" });
          }
          stagePlay = target.play;
        } catch (e) {
          if (!(e instanceof ClayTargetError)) throw e;
          const r = renderClayTargetError(e);
          process.stderr.write(r.stderr);
          return r.exitCode;
        }
      }
      const ref = existingPlay(f, need(p.positional[0], "play"));
      if (stagePlay && (stagePlay.client !== ref.client || stagePlay.id !== ref.id)) {
        const r = renderClayTargetError(new ClayTargetError("client_mismatch", `gw validate only checks this stage's own play (${refString(stagePlay)}), not ${refString(ref)}`, { retryable: false, hint: `run gw validate ${refString(stagePlay)}` }));
        process.stderr.write(r.stderr);
        return r.exitCode;
      }
      const play = loadPlay(f, ref);
      const { stageCheckReport } = await import("../core/stage-check.ts");
      const { errors, notRun } = stageCheckReport(f, play);
      if (io.json) {
        io.emit({ ref: refString(play), stage: play.stage, ok: !errors.length, errors, notRun });
        return errors.length ? 1 : 0;
      }
      if (!errors.length) {
        io.print(`✓ ${refString(play)} (${stageDef(play.stage).title}): no problems found.`);
        for (const n of notRun) io.print(dim(`  not run here: ${n}`));
        return 0;
      }
      io.print(`${errors.length} problem${errors.length === 1 ? "" : "s"} in ${refString(play)} (${stageDef(play.stage).title}):`);
      for (const e of errors) io.print(`  ${e}`);
      for (const n of notRun) io.print(dim(`  not run here: ${n}`));
      io.print(nextLine(`gw validate ${refString(play)}`, "again after fixing"));
      return 1;
    }
    case "show":
      return cmdShow(f, io, refArg(need(p.positional[0], "play"), f), p.bool("details"), p.bool("requests"));
    case "recheck": {
      // Re-check every play in flight against this gw's rules (ORCHID-569). Read-only: a report, so it exits 0.
      const { plays } = listPlaysWithProblems(f);
      const found = [...inFlightReplans(f, plays), ...damagedPlays(f).filter((d) => !plays.some((x) => refString(x) === d.ref)).map(uncheckedReplan)];
      if (io.json) {
        io.emit({ version: VERSION, plays: found });
        return 0;
      }
      if (!found.length) {
        console.log(`Every play in flight passes gw ${VERSION}'s checks.`);
        return 0;
      }
      const width = termWidth();
      const damaged = found.filter((x) => x.damaged).length;
      const unknown = found.filter((x) => x.unknown).length;
      const live = found.filter((x) => x.todo && !x.unknown && x.where === "published").length;
      const todos = found.filter((x) => x.todo && !x.unknown).length - live;
      const reaudits = found.filter((x) => x.reaudit).length;
      const replans = found.length - damaged - unknown - reaudits - todos - live;
      const parts = [
        ...(replans ? [`${replans} play${replans === 1 ? "" : "s"} in flight need${replans === 1 ? "s" : ""} a replan under gw ${VERSION}`] : []),
        ...(reaudits ? [`${reaudits} play${reaudits === 1 ? "" : "s"} at Gate B need${reaudits === 1 ? "s" : ""} Verify and Audit again`] : []),
        ...(todos ? [`${todos} play${todos === 1 ? "" : "s"} can't go on without something from you`] : []),
        ...(live ? [`${live} published play${live === 1 ? " doesn't" : "s don't"} show a value you gave`] : []),
        ...(unknown ? [`${unknown} play${unknown === 1 ? "" : "s"} may not hold a value you gave`] : []),
        ...(damaged ? [`${damaged} damaged play${damaged === 1 ? "" : "s"} couldn't be checked`] : []),
      ];
      console.log(bold(`${parts.join(", ")}:`));
      for (const x of found) {
        console.log(`\n${x.ref}  ${x.where} · ${yellow(x.summary)}`);
        for (const c of x.checks.slice(0, 3)) console.log(dim(wrap(c.length > 300 && !x.todo ? `${c.slice(0, 299)}…` : c, width, "    ").join("\n")));
        if (x.checks.length > 3) console.log(dim(`    and ${x.checks.length - 3} more: gw show ${x.ref}`));
        console.log(nextLine(forPerson(x.command)));
      }
      return 0;
    }
    case "brief": {
      // One reader's brief of a play (ORCHID-279).
      const { cmdBrief } = await import("./brief.ts");
      return cmdBrief(f, io, existingPlay(f, need(p.positional[0], "play")), { role: p.str("for"), refresh: p.bool("refresh"), flow: p.bool("flow") });
    }
    case "export": {
      const { exportResults } = await import("../core/results.ts");
      const r = exportResults(f, refArg(need(p.positional[0], "play"), f), { status: p.str("status"), table: p.str("table"), testRuns: p.bool("test-runs") });
      const s = (n: number) => (n === 1 ? "" : "s");
      console.log(`✓ Results of ${r.workflowId} (node ${r.nodeId}) → ${r.path}`);
      console.log(`  ${r.rows} row${s(r.rows)}: ${r.columns.join(", ")}`);
      if (p.bool("test-runs")) console.log(yellow(`  ⚠ ${r.tests} test run${s(r.tests)}${r.unknown ? ` and ${r.unknown} that may be tests` : ""} in it too: greenware_test_run says which. Don't hand it to a client`));
      else if (r.tests) console.log(`  ${r.tests} test run${s(r.tests)} left out (--test-runs writes them too, marked, to results-with-tests.csv)`);
      if (p.str("table")) console.log(yellow("  ⚠ This file is for importing into Clay, not for opening: a value from a stranger can run as a formula in a spreadsheet"));
      if (r.others.length) console.log(yellow(`  ⚠ The file is partial: it has only ${p.str("status") ?? "completed"} runs. Not in it: ${r.others.join(", ")}`));
      if (r.withoutResult) console.log(`  ${r.withoutResult} run${s(r.withoutResult)} ended before the result step, so ${r.withoutResult === 1 ? "it has" : "they have"} no row`);
      if (r.escaped) console.log(`  ${r.escaped} cell${s(r.escaped)} that a spreadsheet could read as a formula start${r.escaped === 1 ? "s" : ""} with an apostrophe (')`);
      if (r.kept) console.log(`  The older file wasn't as Greenware last wrote it, so it's kept: ${r.kept}`);
      if (r.unnoted) console.log(yellow(`  ⚠ Greenware couldn't note what it wrote in .greenware/exports (${r.unnoted}), so the next export will keep this file under its own date too`));
      if (r.missing.length) console.log(yellow(`  ⚠ deliverables/README.md names ${r.missing.join(", ")}, which no result has`));
      return 0;
    }
    case "questions": {
      const ref = existingPlay(f, need(p.positional[0], "play"));
      const asking = p.str("asking");
      if (asking !== undefined) {
        // The maestro marks the question it's about to ask, so the play's view can point at it.
        const { markAsking } = await import("../core/questions.ts");
        markAsking(f, ref, asking.toUpperCase());
        io.print(`Asking ${asking.toUpperCase()} now (the play's view marks it).`);
        return 0;
      }
      const play = loadPlay(f, ref);
      if (io.json) {
        const all = loadQuestions(f, ref)?.questions ?? [];
        io.emit(questionsJson(f, play));
        markShown(f, ref, all);
        return 0;
      }
      // OUTPUT-STYLE: how many wait on you first, then the reading and each question (wrapped), then next:.
      const width = termWidth();
      const q = loadQuestions(f, ref);
      const r = refString(ref);
      if (!q) {
        io.print(`No questions yet for ${r}.`);
        const step = humanNext(play, soundStep(f, play));
        if (step) io.print(fittedNext(step, width));
        return 0;
      }
      const open = openQuestions(q);
      io.print(bold(open.length ? `${r}: ${open.length} question${open.length === 1 ? "" : "s"} waiting on you${q.round ? ` (Clarify round ${q.round})` : ""}` : `${r}: every question is answered`));
      const reading = currentReading(f, ref);
      if (reading) {
        io.print(`\nHow the agent read your idea:\n${cleanFields(readingPairs(reading), width - 2).replace(/^/gm, "  ")}`);
        io.print(dim(`  wrong? gw answer ${r} reading "what it should be"`));
      }
      for (const x of q.questions) {
        const head = oneLine(`${x.id} [${x.priority}, ${x.status}${x.answeredBy ? ` by ${x.answeredBy}` : ""}] ${x.question}`);
        io.print("");
        io.print(wrap(head, width - 4, "").map((l, i) => (i === 0 && x.status === "open" ? yellow(l) : i === 0 ? l : `    ${l}`)).join("\n"));
        io.print(cleanFields([["why", x.why], ["default", x.default], ["your standing answer", standingLine(f, ref, x)], ["answer", x.answer ? `${x.answer}${x.standing ? "  (standing)" : ""}` : null]], width - 4).replace(/^/gm, "    "));
        for (const h of x.history ?? []) io.print(dim(wrap(oneLine(`replaced: ${h.answer} (${h.answeredBy})`), width, "    ").join("\n")));
      }
      markShown(f, ref, q.questions);
      io.print("");
      if (open.length && soundStep(f, play).action !== "repair") {
        // The command that settles the visit; one question at a time is the other way (ORCHID-793).
        const [each, id] = open.length === 1 ? ["it", open[0]!.id] : ["each", "<Qn>"];
        io.print(dim(`  answer ${each} in your own words: gw answer ${r} ${id} "<your answer>"${expectFlag(f, ref, q)}`));
        // A question about a standing answer is the person's own to answer: --defaults leaves it.
        const own = open.filter((x) => standingLine(f, ref, x)).map((x) => x.id);
        if (own.length < open.length) {
          io.print(dim(`  or take every default${own.length ? ` (${own.join(", ")} stays open, because of your standing answer)` : ""}:`));
          io.print(fittedNext({ command: `gw answer ${r} --defaults${expectFlag(f, ref, q)}` }, width));
        }
      } else {
        const step = humanNext(play, soundStep(f, play));
        if (step) io.print(fittedNext(step, width));
      }
      return 0;
    }
    case "answer": {
      const ref = existingPlay(f, need(p.positional[0], "play"));
      const go = runFlags(p);
      const before = loadPlay(f, ref);
      const t0 = nowIso();
      const name = refString(ref);
      const expect = p.str("expect");
      let recorded: string[] = [];
      let said: string;
      let then: string | null = null;
      /** What was saved, read back whole: a shell changes some characters before gw runs ("$50M" in double quotes). */
      let kept: Words = {};
      /** What --defaults left to the person, and what it says of the client's standing answers. */
      let left: Question[] = [];
      const beside: string[] = [];
      const { askingOfAddresses } = await import("./person.ts");
      try {
        if (p.bool("defaults")) {
          if (p.bool("standing")) throw new UsageError("--standing marks one typed answer; it doesn't go with --defaults.");
          if (p.positional.length > 1) {
            throw new UsageError(`--defaults takes every open question's default, so it takes no question or answer (got ${hideSecrets(p.positional).slice(1).map((x) => JSON.stringify(x === null ? "…" : shownBack(x))).join(" ")}). One question: gw answer ${refString(ref)} ${questionIds(f, ref).find((q) => q === p.positional[1]!.toUpperCase()) ?? "<Qn>"} -`);
          }
          const asked = openQuestions(loadQuestions(f, ref)).map((q) => q.id);
          const now = acceptAllDefaults(f, ref, expect === undefined ? undefined : { print: expect, named: true }, p.typed);
          const all = standingAnswers(f, ref.client);
          left = openQuestions(now);
          recorded = asked.filter((id) => !left.some((x) => x.id === id));
          said = recorded.length ? done(`Took the defaults for ${recorded.join(", ")} on ${name}`) : left.length ? `No default was taken on ${name}.` : `No open questions on ${name}.`;
          for (const x of left) {
            beside.push(yellow(`${x.id} is left to you, because you gave a standing answer about it: ${standingFor(all, x).map(standingSaid).join("; ")}`));
            beside.push(`  it asks: ${oneLine(x.question)}`, `  its default: ${oneLine(x.default)}`, `  gw answer ${name} ${x.id} "<your answer>"${expectFlag(f, ref, now)}   ("-" takes the default all the same)`);
          }
          const unnamed = recorded.length ? standingUnnamed(all, now) : [];
          if (unnamed.length) beside.push(yellow(`No question names ${unnamed.length === 1 ? "this standing answer" : "these standing answers"}, so gw can't tell whether a default goes against ${unnamed.length === 1 ? "it" : "one"}: ${unnamed.map(standingSaid).join("; ")}`));
        } else if (p.positional[1]?.toLowerCase() === "reading") {
          const { correctReading, ReadingConfirmed } = await import("../core/gates.ts");
          try {
            if (!(await askingOfAddresses((address) => (correctReading(f, ref, need(p.text() || undefined, "the correction"), { ...vouched(ref), address }, expect === undefined ? undefined : { print: expect, named: true }), true)))) return 1;
            said = done(`Recorded your correction of how the agent read ${name}`);
            kept = { correction: p.text().trim() };
            then = "Decompose reads the idea again with it, in the background. Clarify may then ask other questions: read them before you answer any.";
            // What runs now ends the questions this one was asked with, so the command never sits in front of an answer to them.
            go.detach = !go.noRun;
          } catch (e) {
            if (!(e instanceof ReadingConfirmed)) throw e;
            said = done(`Reading of ${name} confirmed; nothing changed`);
          }
        } else {
          const id = need(p.positional[1], "question id (e.g. Q1)").toUpperCase();
          const text = p.text();
          const byDefault = takesDefault(text);
          if (p.bool("standing") && byDefault) throw new UsageError("--standing marks the person's own words as holding for every later play; the default can't be standing.");
          if (!(await askingOfAddresses((address) => answerQuestion(f, ref, id, byDefault ? null : need(text || undefined, "answer text (or - for the default)"), { standing: p.bool("standing"), vouched: { ...vouched(ref), address }, expect })))) return 1;
          recorded = [id];
          const stored = loadQuestions(f, ref)?.questions.find((q) => q.id === id);
          if (stored?.answeredBy === "human" && stored.answer) kept = { answer: stored.answer };
          said = done(`Answered ${id} for ${name}${byDefault ? " (its default)" : p.bool("standing") ? " (standing: kept for later plays)" : ""}`);
        }
      } catch (e) {
        return refused(f, io, ref, e, p.typed);
      }
      recordVouched(ref);
      const open = openQuestions(loadQuestions(f, ref)).map((q) => q.id);
      if (then === null) then = recorded.length ? (open.length ? `Still open: ${open.join(", ")}.` : "All questions answered.") : null;
      const lines = [said, ...wordLines(kept), ...beside, ...(then ? [then] : [])];
      return carryOn(f, io, { command: "answer", ref, from: playState(before), t0, extra: { recorded, open, ...(left.length ? { left: left.map((x) => ({ id: x.id, question: x.question, default: x.default, standingAnswers: standingFor(standingAnswers(f, ref.client), x).map((a) => ({ key: a.key, answer: a.answer, play: a.play })) })) } : {}), ...wordsJson(kept) }, text: (pl, n, d) => landedText(pl, n, { detached: d }) }, { ...go, lines });
    }
    case "pause": {
      const { pauseCommand } = await import("./pause.ts");
      const { ttyAsker } = await import("./tty.ts");
      return pauseCommand(f, io, existingPlay(f, need(p.positional[0], "play")), { also: p.list("also"), workflow: p.str("workflow"), ...(process.stdin.isTTY === true ? { ask: ttyAsker } : {}) });
    }
    case "resume": {
      // Two commands by one name: every play whose run died, or, with a play named, what gw pause stopped in Clay.
      if (p.positional[0] === undefined) {
        if (p.bool("yes")) throw new UsageError("--yes goes with gw resume <client>/<play>, which starts a paused live play again");
        const { resumeCommand } = await import("./resume.ts");
        return resumeCommand(f, io, p.bool("detach"));
      }
      if (p.bool("detach")) throw new UsageError("--detach goes with gw resume alone, which goes on with every play whose run died. For one play: gw retry <client>/<play> --detach");
      const { resumeCommand } = await import("./pause.ts");
      const { ttyAsker } = await import("./tty.ts");
      return resumeCommand(f, io, existingPlay(f, need(p.positional[0], "play")), { yes: p.bool("yes"), tty: process.stdin.isTTY === true, ask: ttyAsker });
    }
    case "retire": {
      const { retirePlay } = await import("../core/actions.ts");
      if (p.str("shown") && !p.bool("confirm")) throw new UsageError("--shown goes with --confirm: gw retire prints both once it has shown you what it would change");
      for (const line of retirePlay(f, existingPlay(f, need(p.positional[0], "play")), p.bool("confirm"), p.str("shown"))) io.print(line);
      return 0;
    }
    case "action": {
      const args = rest.slice(options.length + 1);
      if (!args.length) {
        throw new UsageError("Use gw action <client>/<play> --confirm -- <clay command and arguments>");
      }
      const { runPersonAction } = await import("../core/actions.ts");
      const { asPerson } = await import("./person.ts");
      const ref = existingPlay(f, need(p.positional[0], "play"));
      const r = await asPerson((agreed) => runPersonAction(f, ref, args, p.bool("confirm"), { acknowledgeUnowned: p.list("acknowledge-unowned"), agreed, say: (l) => console.error(l) }));
      if (r) printRaw(shownAnswer(r));
      return r?.exitCode ?? 1;
    }
    case "approve":
    case "reject": {
      const ref = refArg(need(p.positional[0], "play"), f);
      const go = runFlags(p);
      const before = loadPlay(f, ref);
      const t0 = nowIso();
      if (p.str("gate") === undefined) throw gateMissing(f, before, cmd, rest);
      const gate = gateArg(p.str("gate"));
      if (cmd === "approve" && p.bool("reuse-waive-gold") && p.str("waive-gold") !== undefined) {
        throw new UsageError("Pass --waive-gold or --reuse-waive-gold, not both");
      }
      if (cmd === "approve" && p.int("max-fanout") !== undefined) {
        console.error("--max-fanout does nothing now: test runs start with one row and are sized from what it cost. You can drop the flag.");
      }
      let comment: ApprovalComment | undefined;
      let answers: AnswerRuling[] | undefined;
      let covered: string | undefined;
      let ledger: string[] | undefined;
      try {
        const { askingOfAddresses, asPerson, withReason } = await import("./person.ts");
        const decided = await askingOfAddresses((address) => withReason((yes) => asPerson((agreed) => decideGate(f, ref, {
          gate,
          decision: cmd === "approve" ? "approved" : "rejected",
          comment: p.str("comment"),
          vouched: { ...vouched(ref), address },
          waiveFieldBudget: cmd === "approve" ? p.str("waive-field-budget") : undefined,
          waiveFieldMap: cmd === "approve" ? p.str("waive-field-map") : undefined,
          approveReplan: cmd === "reject" && p.bool("approve"),
          asIs: p.bool("as-is"),
          confirmed: cmd === "approve" ? p.str("confirm") : undefined,
          to: cmd === "reject" ? p.str("to") : undefined,
          rows: cmd === "reject" && p.str("rows") !== undefined ? p.str("rows")!.split(",").map((x) => x.trim()) : undefined,
          waiveGold: cmd === "approve" ? (p.bool("reuse-waive-gold") ? "" : p.str("waive-gold")) : undefined,
          acceptUnverified: cmd === "approve" ? p.str("accept-unverified") : undefined,
          acceptFailed: cmd === "approve" ? p.str("accept-failed") : undefined,
          ackNoStandards: cmd === "approve" && p.bool("ack-no-standards"),
          ackLive: cmd === "approve" ? p.list("ack-live") : undefined,
          allowTables: cmd === "approve" ? p.list("allow-table") : [],
          ackTodos: cmd === "approve" ? p.list("ack-todo") : undefined,
          updateAudiences: cmd === "approve" ? p.list("update-audience") : undefined,
          withoutLists: p.list("without-list"),
          // With --json, console.log is stderr, so stdout stays one JSON object.
          report: (line) => console.log(line),
          // Said after what was recorded, which comes first (OUTPUT-STYLE.md). With --json nothing is printed there.
          ...(io.json ? {} : { covered: (line: string) => void (covered = line) }),
          commented: (c) => void (comment = c),
          ledgerSaid: (notes) => void (ledger = notes),
          answered: (a) => void (answers = a),
          maxFanout: cmd === "approve" ? p.int("max-fanout") : undefined,
          expectedArtifactHash: cmd === "approve" ? p.str("expect") : undefined,
          readFrom: cmd === "reject" ? readFrom(p.str("expect"), gate) : undefined,
          ...yes,
          agreed,
        }))));
        if (!decided) return 1;
      } catch (e) {
        return refused(f, io, ref, e, p.typed);
      }
      recordVouched(ref);
      const name = refString(ref);
      let said: string;
      if (cmd === "approve") {
        said = done(`Approved Gate ${gate} for ${name}`);
      } else {
        // Answers in the comment can send it to Research, so the play says where it went, not the flag.
        said = done(`Rejected Gate ${gate} for ${name}: back to ${stageDef(loadPlay(f, ref).stage).title} with your comment`);
      }
      const kept = savedWords(f, ref, "gate.decided", (d) => ({ comment: d.comment, ...(cmd === "approve" ? { waiveGold: d.waiveGold, acceptUnverified: d.acceptUnverified, acceptFailed: d.acceptFailed } : {}) }));
      return carryOn(f, io, { command: cmd, ref, from: playState(before), t0, extra: { ...(comment ? { comment } : answers ? { answers } : {}), ...(ledger ? { ledger } : {}), ...wordsJson(kept) }, text: (pl, n, d) => landedText(pl, n, { detached: d }) }, { ...go, lines: [said, ...wordLines(kept), ...(covered ? wrapHanging(covered, termWidth()) : [])] });
    }
    case "accept": {
      const ref = refArg(need(p.positional[0], "play"), f);
      const go = runFlags(p);
      const before = loadPlay(f, ref);
      const t0 = nowIso();
      const { acceptFindingsRuled } = await import("../core/engine.ts");
      const fix = p.str("fix");
      const comment = need(p.str("comment"), fix === undefined ? '--comment "<what you accept and why>"' : '--comment "<your ruling, which Build follows>"');
      const fixes = fix === undefined ? undefined : fix.trim().toLowerCase() === "all" ? ("all" as const) : fix.split(",");
      let r: Awaited<ReturnType<typeof acceptFindingsRuled>>;
      try {
        const { askingOfAddresses } = await import("./person.ts");
        const ruled = await askingOfAddresses((address) => acceptFindingsRuled(f, ref, { comment, fix: fixes, vouched: { ...vouched(ref), address } }));
        if (!ruled) return 1;
        r = ruled;
      } catch (e) {
        return refused(f, io, ref, e, p.typed);
      }
      recordVouched(ref);
      const kept = savedWords(f, ref, "note", (d) => (d.accepted ? { comment: (d.accepted as { comment?: unknown }).comment } : null));
      const ruling = { accepted: r.accepted, sent: r.sent, buildFixable: r.buildFixable, pending: r.pending };
      return carryOn(f, io, { command: "accept", ref, from: playState(before), t0, extra: { ruling, ...wordsJson(kept) }, text: (pl, n, d) => landedText(pl, n, { detached: d }) }, { ...go, lines: [...rulingLines(refString(ref), r), ...wordLines(kept)] });
    }
    case "test-more": {
      const ref = refArg(need(p.positional[0], "play"), f);
      const go = runFlags(p);
      const before = loadPlay(f, ref);
      const t0 = nowIso();
      const { testMore, testMoreSpend } = await import("../core/test-more.ts");
      try {
        testMore(f, ref, { credits: p.int("credits") });
      } catch (e) {
        return refused(f, io, ref, e, p.typed);
      }
      const said = done(`${refString(ref)}: ${loadPlay(f, ref).statusMessage}`);
      const maySpend = testMoreSpend(f, ref);
      return carryOn(f, io, { command: "test-more", ref, from: playState(before), t0, extra: { maySpend }, text: (pl, n, d) => landedText(pl, n, { detached: d }) }, { ...go, lines: [said, `These tests may spend up to ${maySpend.credits} more credits in the Clay workspace ${maySpend.workspace}.`] });
    }
    case "reopen": {
      const ref = refArg(need(p.positional[0], "play"), f);
      const go = runFlags(p);
      const before = loadPlay(f, ref);
      const t0 = nowIso();
      const { reopenGate } = await import("../core/gates.ts");
      const gate = gateArg(p.str("gate"));
      const comment = need(p.str("comment"), '--comment "<rulings>"');
      let answers: AnswerRuling[] | undefined;
      try {
        const { askingOfAddresses } = await import("./person.ts");
        const reopened = await askingOfAddresses((address) => (reopenGate(f, ref, { gate, comment, vouched: { ...vouched(ref), address }, readFrom: readFrom(p.str("expect"), gate), approve: p.bool("approve"), asIs: p.bool("as-is"), looked: p.str("looked"), answered: (a) => void (answers = a) }), true));
        if (!reopened) return 1;
      } catch (e) {
        return refused(f, io, ref, e, p.typed);
      }
      recordVouched(ref);
      const kept = savedWords(f, ref, "gate.reopened", (d) => ({ comment: d.comment }));
      const said = done(`Reopened Gate ${gate} for ${refString(ref)} with your rulings${p.bool("approve") ? " (the replan is approved within them)" : ""}`);
      return carryOn(f, io, { command: "reopen", ref, from: playState(before), t0, extra: { ...(answers ? { answers } : {}), ...wordsJson(kept) }, text: (pl, n, d) => landedText(pl, n, { detached: d }) }, { ...go, lines: [said, ...wordLines(kept)] });
    }
    case "retry": {
      const ref = refArg(need(p.positional[0], "play"), f);
      const from = stageArg(p.str("from"));
      const before = loadPlay(f, ref);
      const t0 = nowIso();
      // A run stopped by a signal leaves the play ready with an interrupted attempt: retry just runs it on. So does a
      // play an older gw left "Interrupted" after a crash between stages, whose last attempt had succeeded (ORCHID-567).
      // Nor does one whose window in Herdr hasn't started it need resetting: a second retry starts it (ORCHID-781). Elsewhere
      // a ready play is waiting its turn (gw idea --no-run), which gw run gives it.
      const interrupted = pendingWait(before) !== undefined || before.attempts.at(-1)?.outcome === "interrupted" || /^Interrupted: /.test(before.statusMessage ?? "");
      const waits = before.status === "ready" && (interrupted || (usingHerdr(f) && inspectRun(f, before).state === "idle"));
      try {
        if (!waits || from || p.bool("clear-rows") || p.bool("fresh-budget") || p.str("looked")) resetForRetry(f, ref, from, { clearRows: p.bool("clear-rows"), freshBudget: p.bool("fresh-budget"), looked: p.str("looked") });
        else putBackFirst(f, ref);
      } catch (e) {
        return refused(f, io, ref, e, p.typed);
      }
      const what = before.status === "stopped" && !from ? "Resumed" : "Retrying";
      const said = done(`${what} ${refString(ref)}${from ? ` from ${stageDef(from).title}` : before.status === "stopped" ? "" : ` at ${stageDef(loadPlay(f, ref).stage).title}`}${p.bool("fresh-budget") ? " with a fresh loop budget" : ""}`);
      const back = putBackLine(readEvents(f, ref).filter((e) => e.ts >= t0 && e.data.putBack).at(-1)?.data);
      return carryOn(f, io, { command: "retry", ref, from: playState(before), t0, text: (pl, n, d) => landedText(pl, n, { detached: d }) }, { detach: p.bool("detach"), herdrOpen: true, lines: [said, ...(back ? [back] : [])] });
    }
    case "stop": {
      const ref = refArg(need(p.positional[0], "play"), f);
      const before = loadPlay(f, ref);
      const t0 = nowIso();
      const comment = need(p.str("comment"), '--comment "<why>"');
      let play: PlayState;
      let left = ""; // what a forced stop could not end
      let copy: PlayRef | undefined; // a play its unfinished move had made for another client
      try {
        const { askingOfAddresses } = await import("./person.ts");
        const stopped = await askingOfAddresses((address) => stopPlay(f, ref, { comment, force: p.bool("force"), vouched: { ...vouched(ref), address }, alsoStopped: (x) => void (copy = x), unsignalled: (why) => void (left = why) }));
        if (!stopped) return 1;
        play = stopped;
      } catch (e) {
        return refused(f, io, ref, e, p.typed);
      }
      recordVouched(ref);
      if (!io.json) for (const x of [play, ...(copy ? [loadPlay(f, copy)] : [])]) io.print(stoppedLine(x));
      const kept = savedWords(f, ref, "note", (d) => (d.stopped ? { comment: (d.stopped as { comment?: unknown }).comment } : null));
      if (!io.json) for (const line of wordLines(kept)) io.print(line);
      if (!io.json && left) io.print(`  ${left}`);
      return emit(io, landing(f, { command: "stop", ref, play, from: playState(before), t0, extra: { ...(copy ? { alsoStopped: refString(copy) } : {}), ...wordsJson(kept) }, text: (pl, n) => landedText(pl, n) }));
    }
    case "todo": {
      // `gw todo done`: the person records their to-do done (and its value) in the engine-signed setup.json.
      if (p.command === "todo recreate") {
        // The person says a signal that is gone from Clay is to be created again. Where Build stopped on it, this carries on, as gw retry does.
        const ref = refArg(need(p.positional[0], "<client>/<play>"), f);
        const key = need(p.positional[1], "<key> (a signal of the plan, e.g. signal.news)");
        const { recreateSignal, SIGNAL_STOP } = await import("../core/engine-signals.ts");
        const before = loadPlay(f, ref);
        const t0 = nowIso();
        let was: ReturnType<typeof recreateSignal>;
        const stopped = before.stage === "build" && before.status === "blocked" && (before.statusMessage ?? "").startsWith(SIGNAL_STOP);
        try {
          was = recreateSignal(f, ref, key, process.env.USER ?? "human");
          if (stopped) resetForRetry(f, ref);
        } catch (e) {
          return refused(f, io, ref, e, p.typed);
        }
        const said = done(`${key} will be created again, paused${was.gone ? `: Clay no longer has ${was.gone}` : ""}`);
        if (stopped) return carryOn(f, io, { command: "todo recreate", ref, from: playState(before), t0, text: (pl, n, d) => landedText(pl, n, { detached: d }) }, { detach: p.bool("detach"), herdrOpen: true, lines: [said] });
        const play = loadPlay(f, ref);
        const n = soundStep(f, play);
        if (io.json) {
          io.emit({ command: "todo recreate", ref: refString(ref), signal: was, play: playState(play), next: n });
          return 0;
        }
        io.print(said);
        for (const line of nextLines(f, play, n)) io.print(line);
        return 0;
      }
      if (p.command !== "todo done") throw unknownSubcommand("todo", p.command.split(" ")[1]);
      const ref = refArg(need(p.positional[0], "<client>/<play>"), f);
      const key = need(p.positional[1], "<key> (a to-do from prereqs.json external, e.g. signal.news)");
      const { draftLacks, recordPersonTodoDone } = await import("../core/setup.ts");
      let rec: ReturnType<typeof recordPersonTodoDone>;
      try {
        const { askingOfAddresses } = await import("./person.ts");
        const recorded = await askingOfAddresses((address) => recordPersonTodoDone(f, ref, key, { value: p.str("value") ?? null, noValue: p.bool("no-value"), vouched: { ...vouched(ref), address } }));
        if (!recorded) return 1;
        rec = recorded;
      } catch (e) {
        return refused(f, io, ref, e, p.typed);
      }
      recordVouched(ref);
      const play = loadPlay(f, ref);
      const n = soundStep(f, play);
      if (io.json) {
        io.emit({ command: "todo done", ref: refString(ref), todo: rec, ...wordsJson(rec.value === null ? {} : { value: rec.value }), play: playState(play), next: n });
        return 0;
      }
      const same = rec.previous !== undefined && rec.previous === rec.value;
      const was = rec.previous !== undefined && !same ? ` (was ${rec.previous ?? "no value"})` : "";
      const kept = rec.noValue && rec.value !== null;
      io.print(done(`Recorded ${rec.key} done for ${refString(ref)}${rec.value !== null ? `: ${rec.value}` : ""}${was}`));
      const late = notLiveYet(f, ref).has(rec.key);
      if (kept) io.print(`  No step has to hold ${rec.value}, on your word. It stays on record, and a later Build gets it.`);
      io.print(dim(`  signed into setup.json by ${rec.by} at ${rec.at.slice(0, 16).replace("T", " ")} UTC${rec.value === null ? "" : `; ${late ? "the workflow is already live without it" : draftLacks(f, play).some((x) => x.key === rec.key) ? "this draft was built without it" : checksOnlyNext(f, play) ? "the draft is already built, and only its checks run next: Gate B then says whether the draft holds it, and has Build put it in if it doesn't" : "Build reads it from there"}`}`));
      if (late) io.print(`  The live workflow doesn't have it. To put it in: ${owedTodos(f, ref).find((x) => x.key === rec.key)!.command}`);
      for (const line of nextLines(f, play, n)) io.print(line);
      return 0;
    }
    case "board": {
      // `--client <id>`: one client's board (the first tab of its Herdr workspace): its plays, what needs you, its
      // published workflows' last check and its onboarding gaps.
      const client = clientArg(f, p.str("client"), [cmd, ...rest]);
      if (p.bool("plain") || !process.stdout.isTTY) {
        const plays = listPlays(f, client);
        if (client === undefined) {
          console.log(renderBoard(plays, { factory: f, damaged: damagedPlays(f) }));
          return 0;
        }
        const { clientLines } = await import("../tui/now.ts");
        const damaged = damagedPlays(f, client);
        console.log(plays.length || damaged.length ? renderBoard(plays, { factory: f, damaged }) : `No plays for ${client} yet.`);
        console.log(`\n${renderPanel(clientLines(f, client))}`);
        return 0;
      }
      const { spawnSync } = await import("node:child_process");
      const { PACKAGE_ROOT } = await import("../core/factory.ts");
      const preload = Bun.resolveSync("@opentui/solid/preload", PACKAGE_ROOT);
      const { argv, cwd, env } = bunProcess(f, ["--preload", preload, join(PACKAGE_ROOT, "src", "tui", "main.tsx")]);
      const r = spawnSync(argv[0]!, argv.slice(1), {
        cwd,
        stdio: "inherit",
        env: { ...env, ...(client !== undefined ? { GW_BOARD_CLIENT: client } : {}) },
      });
      return r.status ?? 0;
    }
    case "watch": {
      const ref = existingPlay(f, need(p.positional[0], "play"));
      const inHerdr = process.env.HERDR_ENV === "1" && Boolean(process.env.HERDR_PANE_ID);
      // It redraws forever: in a pipe it would hang an agent and fill its context with escape codes.
      // A Herdr viewer pane (`gw watch <ref> --drive`) is how Herdr drives a play, so it always runs.
      if (!process.stdout.isTTY && !(inHerdr && p.bool("drive"))) throw new UsageError(`watch needs a terminal; poll gw show ${refString(ref)} (or gw status --json)`);
      const { herdrFor } = await import("../herdr/layout.ts");
      await runWatch(f, ref, {
        drive: p.bool("drive"),
        herdr: inHerdr ? herdrFor(f) : null,
        paneId: process.env.HERDR_PANE_ID,
      });
      return 0;
    }
    case "herdr":
      const sub = p.command.slice("herdr ".length);
      return herdrCommand(f, sub, p.positional, sub === "setup" ? { chrome: p.bool("chrome"), toasts: p.bool("toasts"), undoChrome: p.bool("undo-chrome") } : {});
    case "logs": {
      const ref = existingPlay(f, need(p.positional[0], "play"));
      const n = p.int("n") ?? 40;
      const events = readEvents(f, ref).filter((e) => !p.bool("errors") || isErrorEvent(e)).slice(-n);
      // --json is JSONL: one whole event per line, long fields capped rather than the line cut.
      if (io.json) {
        for (const e of events) io.emit(logEventJson(e));
        return 0;
      }
      // Text: a line per event fitted to the terminal; an error's full text wraps under it.
      // --errors with none prints nothing (like grep), so `gw logs <ref> --errors` stays scriptable.
      if (!events.length && !p.bool("errors")) io.print(`Nothing in ${refString(ref)}'s log yet.`);
      for (const e of events) for (const l of logEventLines(e)) io.print(l);
      return 0;
    }
    default:
      throw new UsageError(unknownCommand(cmd, argv));
  }
}

/** `--yes` stands in for a person at the keyboard, so it is refused where nobody can be: an agent's shell has no terminal. */
function yesNeedsTerminal(command: string): string {
  return `--yes needs a terminal: a person confirms this, and an agent never does. Ask the user to run this in their own terminal and answer its prompt:\n  ${command}`;
}

/**
 * What `--branch` names and commits for a client-level write: the `<change>` of `client/<id>/<change>` and the
 * commit subject. Null for a form that writes nothing (standards without --accept, precedent without --forget).
 */
/** The client subcommands that take --branch. */
const BRANCH_SUBCOMMANDS = new Set(["research", "functions", "refresh", "standard", "standards", "decide", "precedent", "approve"]);

function branchChange(sub: string, cid: string, p: Parsed): { slug: string; title: string } | null {
  const key = p.positional[1] ?? "";
  // Lazy: each subcommand reads only the flags its own spec declares.
  const changes: Record<string, () => { slug: string; title: string } | null> = {
    standard: () => ({ slug: `standard-${key}`, title: `${cid}: standard ${key}` }),
    standards: () => (p.bool("accept") ? { slug: "standards-accept", title: `${cid}: adopt the proposed standards` } : null),
    decide: () => ({ slug: `decide-${key}`, title: `${cid}: decide ${key}` }),
    precedent: () => {
      const forget = p.list("forget");
      return forget.length ? { slug: `precedent-forget-${forget[0]}`, title: `${cid}: forget precedent ${forget.join(", ")}` } : null;
    },
    functions: () => ({ slug: "functions", title: `${cid}: shortlist Clay functions` }),
    approve: () => ({ slug: "approve-sheet", title: `${cid}: approve the client sheet` }),
    refresh: () => ({ slug: "refresh", title: `${cid}: refresh workspace facts` }),
    research: () => ({ slug: "research", title: `${cid}: onboarding research` }),
  };
  return changes[sub]?.() ?? null;
}

/**
 * Print what a yes covers, ending with the command that says it. At a terminal it stops at each screenful, and that
 * command only comes once the end was shown. `send`: the corrections typed, for somebody who stops before it.
 */
async function printToEnd(client: string, lines: readonly string[], send: string | null = null): Promise<void> {
  const { terminalSize } = await import("./read-to-end.ts");
  if (!process.stdin.isTTY || terminalSize().rows === null) {
    for (const line of lines) console.log(line);
    return;
  }
  const { readThrough, unreadLines } = await import("./client-sheet.ts");
  const { nextCommand } = await import("./format.ts");
  const { ttyAsker } = await import("./tty.ts");
  const asker = ttyAsker();
  try {
    const end = await readThrough(lines, { ask: (q) => asker.question(q), print: (row) => console.log(row), size: terminalSize });
    if (end) for (const line of [...unreadLines(end, send), nextCommand(`gw client sheet ${client}`)]) console.log(line);
  } finally {
    asker.close();
  }
}

/**
 * After `gw client refresh` re-read the workspace: what a person approved and now reads differently, and only that. A
 * client set up before the sheet existed is told about it once.
 */
async function sheetSince(f: Factory, cid: string): Promise<void> {
  const { cutShortSays, offerSheetOnce, recordShown, refreshSheet } = await import("../core/client-sheet.ts");
  const { dim, nextCommand, termWidth } = await import("./format.ts");
  const { showReading } = await import("./progress.ts");
  const { sheet, changes, grown } = await showReading(`${cid}'s Clay`, () => refreshSheet(f, cid));
  const unread = [...sheet.gaps, ...sheet.unread].filter((g) => g.why.includes("couldn't read"));
  if (sheet.interrupted) {
    console.log(wrapHanging(`! ${cutShortSays(sheet.interrupted)}`, termWidth()).join("\n"));
    console.log(nextCommand(`gw client sheet ${cid}`));
  }
  if (!sheet.approved) {
    for (const g of unread) console.log(dim(wrapHanging(`${g.title}: ${g.why}.`, termWidth()).join("\n")));
    if (offerSheetOnce(f, cid)) {
      console.log(wrapHanging(`${cid} has a new page: everything Greenware knows about the client, to read and approve once. Its plays keep working without it.`, termWidth()).join("\n"));
      console.log(nextCommand(`gw client sheet ${cid}`));
    }
    return;
  }
  const { changeLines, sinceLines, yesCommand, yesLines } = await import("./client-sheet.ts");
  for (const g of unread) console.log(dim(wrapHanging(`${g.title}: ${g.why}. What was approved stands.`, termWidth()).join("\n")));
  if (!changes?.length && !grown.length) {
    console.log(wrapHanging(`Nothing changed on the client's sheet since ${sheet.approved!.by} approved it on ${sheet.approved!.at.slice(0, 10)}.`, termWidth()).join("\n"));
    return;
  }
  recordShown(f, sheet);
  const out: string[] = [];
  if (changes?.length) {
    out.push(`${changes.length} ${changes.length === 1 ? "line" : "lines"} of the client's sheet changed since ${sheet.approved!.by} approved it:`);
    for (const line of sinceLines(sheet, changes)) out.push(line);
  }
  if (grown.length) {
    out.push(wrapHanging(`More records speak against ${grown.length} ${grown.length === 1 ? "line" : "lines"} than when ${sheet.approved!.by} approved ${grown.length === 1 ? "it" : "them"}. Plays go on using ${grown.length === 1 ? "it" : "them"}:`, termWidth()).join("\n"));
    for (const line of changeLines(grown)) out.push(line);
  }
  out.push(dim(`Other counts that moved aren't listed: gw client sheet ${cid} --all`));
  out.push(dim(`To fix one while approving, add --correct "${(changes?.[0] ?? grown[0])!.key}=<what is right>"`));
  out.push(...yesLines(f, sheet), nextCommand(yesCommand(sheet)));
  await printToEnd(cid, out);
}

async function clientCommand(f: Factory, p: Parsed, need: ReturnType<typeof needFor>, io: Io, onBranch = false): Promise<number> {
  const sub = p.command.slice("client ".length);
  const id = p.positional[0];
  const { dim, green, nextCommand, playStatusWord, red, table, termWidth, wrap, wrapCommand, yellow } = await import("./format.ts");
  const { relative } = await import("node:path");
  /** A file under the factory, relative to where the person is when that's shorter. */
  const shortPath = (path: string) => (relative(process.cwd(), path).startsWith("..") ? path : relative(process.cwd(), path));
  /** A step for a person to read: factory paths in it shortened the same way (--json keeps them absolute). */
  const forPerson = (step: string) => step.replace(new RegExp(`${f.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\S+`, "g"), shortPath);
  /** Secondary prose, dimmed and wrapped to the terminal. */
  const note = (text: string) => console.log(dim(wrapHanging(text, termWidth()).join("\n")));
  if (sub === "add") {
    const newId = need(id, "client id");
    const pin = p.str("workspace-id");
    // One workspace = one client (ORCHID-243): refuse before the folder is written.
    const sharers = pin ? otherClientsPinning(f, pin, newId) : [];
    if (pin && sharers.length) throw new FactoryError(sharedWorkspaceMessage(newId, pin, sharers, true));
    const c = addClient(f, {
      id: newId,
      name: p.str("name"),
      domain: p.str("domain"),
      clayWorkspaceId: p.str("workspace-id") ?? null,
      clayConfigHome: p.str("clay-config-home"),
    });
    console.log(`${green("✓")} Added client ${c.id}.`);
    console.log(c.clayWorkspaceId ? nextCommand(`gw client research ${c.id}${c.domain ? "" : " --domain <company.com>"}`) : nextCommand(`gw client login ${c.id}`, "signs in to its Clay workspace and pins it"));
    return 0;
  }
  if (sub === "list") {
    const { clientReadiness } = await import("../core/readiness.ts");
    const { PlayStatus } = await import("../core/schemas.ts");
    // One row per client: who it is, where it runs, whether it's onboarded (or its next onboarding step), and its plays.
    const row = (c: string): ClientRow => {
      const plays: Record<string, number> = {};
      const { plays: readable, problems } = listPlaysWithProblems(f, c);
      for (const pl of readable) plays[pl.status] = (plays[pl.status] ?? 0) + 1;
      if (problems.length) plays.damaged = problems.length;
      let cfg: ReturnType<typeof loadClient>;
      let r: ReturnType<typeof clientReadiness>;
      try {
        cfg = loadClient(f, c);
        r = clientReadiness(f, c);
      } catch (e) {
        // Its own row says so; the other clients still list.
        const problem = damageFrom(f, { client: c, id: "" }, e).problem;
        return { id: c, name: c, domain: null, workspaceId: null, workspaceName: null, ready: false, next: "gw doctor", plays, damaged: { problem } };
      }
      const next = r.ready ? null : (r.items.find((i) => i.required && i.state !== "done" && i.next)?.next ?? `gw client status ${c}`);
      return { id: c, name: cfg.name, domain: cfg.domain ?? null, workspaceId: cfg.clayWorkspaceId ?? null, workspaceName: cfg.clayWorkspaceName ?? null, ready: r.ready, next, plays };
    };
    const rows = [...listClients(f), ...lostClients(f)].sort().map(row);
    for (const r of rows) if (r.damaged) console.error(`gw: warning: ${r.id} can't be read: ${r.damaged.problem}`);
    if (io.json) {
      io.emit(rows);
      return rows.some((r) => r.damaged) ? 1 : 0;
    }
    if (!rows.length) {
      console.log("No clients yet.");
      console.log(nextCommand("gw client add <id> --domain <company.com>", "or gw start"));
      return 0;
    }
    const damaged = rows.filter((r) => r.damaged);
    const onboarding = rows.filter((r) => !r.ready && !r.damaged);
    const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
    console.log(
      onboarding.length || damaged.length
        ? `${count(rows.length, "client")}: ${rows.length - onboarding.length - damaged.length} ready for plays${onboarding.length ? `, ${onboarding.length} still onboarding` : ""}${damaged.length ? `, ${damaged.length} damaged` : ""}`
        : `${count(rows.length, "client")}, all ready for plays`,
    );
    console.log("");
    const cells = rows.map((r) => [
      r.id,
      r.name === r.id ? (r.domain ?? "") : `${r.name}${r.domain ? ` (${r.domain})` : ""}`,
      r.damaged ? dim("unknown") : r.workspaceId ? `${r.workspaceName ? `${r.workspaceName} · ` : ""}${dim(r.workspaceId)}` : red("not pinned"),
      r.damaged ? red("damaged") : r.ready ? green("ready") : yellow("onboarding"),
      [...PlayStatus.options.filter((st) => r.plays[st]).map((st) => `${r.plays[st]} ${playStatusWord(st)}`), ...(r.plays.damaged ? [`${r.plays.damaged} damaged`] : [])].join(", ") || dim("none"),
    ]);
    console.log(table(["CLIENT", "NAME", "CLAY WORKSPACE", "STATUS", "PLAYS"], cells, { flex: 1 }));
    console.log("");
    if (damaged.length) console.log(nextCommand("gw doctor", "which file, and how to put it back"));
    if (onboarding.length) {
      console.log(dim(`A client's full onboarding checklist: gw client status ${onboarding[0]!.id}`));
      for (const r of onboarding) console.log(nextCommand(forPerson(r.next!)));
    }
    else if (!damaged.length) console.log(nextCommand(`gw idea ${rows.length === 1 ? rows[0]!.id : "<client>"} "<the ask>"`));
    return damaged.length ? 1 : 0;
  }
  // Every other subcommand acts on an existing client: an unknown id fails here, before anything prints.
  if (!id) {
    const ids = listClients(f);
    throw new UsageError(`Missing client id: gw ${p.command} <id>.${ids.length ? ` Your clients: ${ids.join(", ")}.` : ""} See \`gw ${p.command} ${ids.length === 1 ? ids[0] : "<id>"}\`.`);
  }
  const cid = clientArg(f, id, argv);
  // Only the subcommands that write client files declare --branch (src/cli/args.ts); the rest never read it.
  if (!onBranch && BRANCH_SUBCOMMANDS.has(sub) && p.bool("branch")) {
    const change = branchChange(sub, cid, p);
    if (!change) throw new UsageError(`--branch commits a change, and gw client ${sub} without ${sub === "standards" ? "--accept" : "--forget"} changes nothing.`);
    const { branchOutcomeLines, onClientBranch } = await import("../core/git-branch.ts");
    const { result, outcome } = await onClientBranch(
      f.root,
      { client: cid, ...change, command: `gw client ${sub} ${cid}` },
      () => clientCommand(f, p, need, io, true),
      (message) => {
        console.error(`gw: ${message}`);
        if (!io.json) console.error(`docs: ${docsFor(message)}`);
      },
    );
    console.log("");
    for (const line of branchOutcomeLines(outcome)) console.log(line);
    return result;
  }
  if (sub === "research" || sub === "functions") {
    const accept = p.bool("accept-proposal");
    const discard = p.bool("discard-proposal");
    if (accept && discard) throw new UsageError(`pass --accept-proposal or --discard-proposal, not both (gw client ${sub} ${cid})`);
    if (accept || discard) {
      const action = accept ? "accept" : "discard";
      const lines = sub === "research" ? resolveResearchProposal(f, cid, action) : [resolveProposal(f, cid, "functions", action)];
      for (const line of lines) console.log(`${green("✓")} ${line}.`);
      console.log(nextCommand(`gw client status ${cid}`));
      return 0;
    }
  }
  if (sub === "pin") {
    const { client, workspace } = pinWorkspace(f, cid);
    console.log(`${green("✓")} ${client.id} → Clay workspace ${workspace.name ? `${workspace.name} · ` : ""}${workspace.id}`);
    return 0;
  }
  if (sub === "research") {
    await researchClient(f, cid, { domain: p.str("domain"), model: p.str("model"), skipFunctions: p.bool("skip-functions") });
    const { sheetLines, showSheet } = await import("./client-sheet.ts");
    console.log("");
    await printToEnd(cid, sheetLines(f, await showSheet(f, cid, { again: true })));
    return 0;
  }
  if (sub === "login") {
    if (p.bool("yes") && !process.stdin.isTTY) throw new UsageError(yesNeedsTerminal(`gw client login ${cid}`));
    const { ttyAsker } = await import("./tty.ts");
    const asker = process.stdin.isTTY ? ttyAsker() : undefined;
    try {
      await clientLogin(f, cid, { workspace: p.str("workspace"), yes: p.bool("yes"), ask: asker && ((q) => asker.question(q)) });
    } finally {
      asker?.close();
    }
    // The plays that stopped on the lost login go on from where they were: nobody has to start each one.
    const waiting = listPlays(f, cid).filter((x) => awaitsClayLogin(x, cid));
    for (const x of waiting) {
      try {
        resetForRetry(f, x, undefined, { unasked: true });
        if (!usingHerdr(f)) await detachRun(f, x);
        console.log(`${green("✓")} ${refString(x)} goes on with ${stageDef(x.stage, x.deliverable).title} · gw wait ${refString(x)}`);
      } catch (e) {
        console.error(`gw: ${refString(x)}: ${(e as Error).message}`);
      }
    }
    if (waiting.length) return 0;
    console.log(nextCommand(`gw client research ${cid}`));
    return 0;
  }
  if (sub === "status") {
    const { clientReadiness } = await import("../core/readiness.ts");
    const r = clientReadiness(f, cid);
    const first = r.items.find((i) => i.required && i.state !== "done" && i.next) ?? (r.ready ? undefined : r.items.find((i) => i.state !== "done" && i.next));
    const next = first
      ? { command: first.next!, needsHuman: first.needsHuman ?? true, reason: `${first.title}: ${first.detail}` }
      : { command: `gw idea ${cid} "<the user's ask>"`, needsHuman: true, reason: `${cid} is ready for plays; the ask is the user's words` };
    const { describeEntry, fieldMapStatus } = await import("../core/fields.ts");
    const fields = fieldMapStatus(f, cid);
    const { approvalCutShort, cutShortSays } = await import("../core/client-sheet.ts");
    const cut = approvalCutShort(f, cid);
    if (io.json) {
      io.emit({
        client: cid,
        ready: r.ready,
        ...(cut ? { approvalCutShort: cut } : {}),
        fieldMap: {
          mapped: Object.fromEntries(fields.mapped),
          none: fields.none,
          unmapped: fields.unmapped,
          stale: fields.stale,
          problem: fields.problem,
        },
        items: r.items.map((i) => ({
          key: i.key,
          title: i.title,
          required: i.required,
          state: i.state,
          detail: i.detail,
          next: i.next ? { command: i.next, needsHuman: i.needsHuman ?? true, reason: i.detail } : null,
          alternatives: i.alternatives ?? [],
        })),
        next,
        workspaceRules: workspaceRules(readWorkspaceFacts(join(clientDir(f, cid), "workspace.json")), cid),
      });
      return 0;
    }
    const left = r.items.filter((i) => i.required && i.state !== "done");
    console.log(r.ready ? `${green("✓")} ${cid} is ready for plays.` : `${cid} isn't ready for plays yet: ${left.length} required ${left.length === 1 ? "step" : "steps"} left.`);
    if (cut) {
      console.log(yellow(wrapHanging(`! ${cutShortSays(cut)} To see what holds and approve it:`, termWidth(), "  ").join("\n")));
      console.log(`  gw client sheet ${cid}`);
    }
    const mark = { done: green("✓"), pending: yellow("~"), missing: red("✗") } as const;
    const shown = new Set<string>(first?.next ? [first.next] : []);
    for (const required of [true, false]) {
      const items = r.items.filter((i) => i.required === required);
      const lines = table(["", required ? "REQUIRED" : "OPTIONAL", ""], items.map((i) => [mark[i.state], i.label, i.detail])).split("\n");
      console.log("");
      console.log(lines[0]);
      items.forEach((i, n) => {
        console.log(lines[n + 1]);
        // The command under each unfinished step, once: several steps often share one (gw client research).
        if (i.next && i.state !== "done" && !shown.has(i.next)) for (const [k, l] of wrapCommand(forPerson(i.next), termWidth() - 5, "  ").entries()) console.log(dim(`${k ? "     " : "   → "}${l}`));
        if (i.next) shown.add(i.next);
        for (const alt of i.alternatives ?? []) {
          if (shown.has(alt)) continue;
          for (const [k, l] of wrapCommand(forPerson(alt), termWidth() - 5, "  ").entries()) console.log(dim(`${k ? "     " : "   or "}${l}`));
          shown.add(alt);
        }
      });
    }
    // In full here: the checklist's one-line detail is cut to the terminal's width.
    if (fields.mapped.length || fields.none.length) {
      console.log("");
      console.log(bold("Field map") + dim(` (clients/${cid}/fields.yaml)`));
      const width = Math.max(...[...fields.mapped.map(([c]) => c), ...fields.none].map((c) => c.length));
      for (const [concept, m] of fields.mapped) console.log(`  ${concept.padEnd(width)}  ${describeEntry(m)}`);
      for (const concept of fields.none) console.log(`  ${concept.padEnd(width)}  ${dim("no field")}`);
      for (const s of fields.stale) console.log(`  ${yellow("~")} fields.${s.concept}: ${s.why}`);
      if (fields.unmapped.length) for (const [k, l] of wrapHanging(`unmapped: ${fields.unmapped.join(", ")}`, termWidth() - 4).entries()) console.log(`${k ? "    " : "  "}${l}`);
    }
    console.log("");
    console.log(bold("Workspace rules") + dim(" (every stage of every play for this client gets these)"));
    for (const rule of workspaceRules(readWorkspaceFacts(join(clientDir(f, cid), "workspace.json")), cid)) for (const [k, l] of wrapHanging(rule, termWidth() - 4).entries()) console.log(`${k ? "    " : "  · "}${l}`);
    console.log("");
    console.log(nextCommand(forPerson(first ? next.command : `gw idea ${cid} "<the ask, in the client's words>"`), first?.label.toLowerCase()));
    return 0;
  }
  if (sub === "refresh") {
    const { audiencesNote, refreshWorkspace } = await import("../core/workspace.ts");
    const { showReading } = await import("./progress.ts");
    const w = await showReading(`${cid}'s Clay`, () => refreshWorkspace(f, cid));
    const n = (o: Record<string, unknown[]>) => Object.values(o).reduce((a, x) => a + x.length, 0);
    const note = audiencesNote(w);
    if (note) {
      console.log(`${cid}: ${note} → ${join(f.root, "clients", cid, "workspace.json")}`);
      await sheetSince(f, cid);
      return 0;
    }
    console.log(
      `${cid}: ${Object.entries(w.recordCounts).map(([k, v]) => `${k} ${v ?? "?"}`).join(", ")}; ${n(w.audiences)} saved audiences; ${n(w.fields)} fields → ${join(f.root, "clients", cid, "workspace.json")}`,
    );
    for (const warning of w.warnings ?? []) {
      for (const [k, l] of wrapHanging(`! ${warning}`, termWidth()).entries()) console.log(yellow(k ? `  ${l}` : l));
    }
    await sheetSince(f, cid);
    return 0;
  }
  if (sub === "audience map") {
    const { audienceMapCommand } = await import("./audience-map.ts");
    return audienceMapCommand(f, cid, { accept: p.bool("accept"), expect: p.str("expect"), values: p.str("values"), refresh: p.bool("refresh"), details: p.bool("details"), json: io.json, set: p.list("set") }, io.emit);
  }
  if (sub === "sheet") {
    const { sheetLines, showSheet, yesCommand } = await import("./client-sheet.ts");
    const sheet = await showSheet(f, cid);
    // `approve` is always there: correcting an approved page takes its code as well.
    if (io.json) io.emit({ ...sheet, approve: yesCommand(sheet), next: sheet.approved?.current ? null : yesCommand(sheet) });
    else await printToEnd(cid, sheetLines(f, sheet, termWidth(), p.bool("all")));
    return 0;
  }
  if (sub === "approve") {
    const { approve, approveCommand } = await import("./client-sheet.ts");
    const { withoutNumbers } = await import("../core/client-sheet.ts");
    const corrections = p.list("correct");
    const vouched = vouchedWords(p, argv.slice(2), { subject: cid });
    const expect = p.str("expect");
    if (!expect) {
      for (const c of corrections) refuseSecrets(c, "This correction", vouched);
      throw new UsageError(`Approving takes the code of the sheet you read, so nobody approves a line they didn't see. gw client sheet ${cid} prints it.\n${corrections.length ? `Then send your words again: ${approveCommand(cid, "<code>", withoutNumbers(corrections), vouched?.notASecret, onBranch)}\n` : ""}next: gw client sheet ${cid}`);
    }
    const done = await approve(f, cid, { expect, corrections, vouched, branch: onBranch });
    const ok = done.outcome.kind === "approved";
    // The saved correction is committed on its own branch, so the page read with it can only be approved from there.
    if (onBranch && done.outcome.kind === "reread") done.next = `git switch ${(await import("../core/git-branch.ts")).branchNow(f.root)} && ${done.next}`;
    if (io.json) io.emit({ ...done.outcome, next: done.next });
    else if (ok) for (const line of [...done.lines, nextCommand(done.next)]) console.log(line);
    else {
      const o = done.outcome;
      const words = o.kind === "read" ? o.corrections : o.kind === "approved" ? [] : o.kept;
      await printToEnd(cid, [...done.lines, nextCommand(done.next)], words.length ? approveCommand(cid, "<code>", words, vouched?.notASecret, onBranch) : null);
    }
    return ok ? 0 : 1;
  }
  if (sub === "audience forget") {
    const { forgetRecipe } = await import("../core/audience-recipes.ts");
    const key = need(p.positional[1], "recipe key (e.g. audience.source.closed-won)");
    const gone = forgetRecipe(f, cid, key);
    console.log(`Forgot ${cid}'s audience recipe ${gone.key} (${gone.name}, ${gone.audienceId}); audiences.md no longer offers it. The saved audience in Clay is unchanged.`);
    console.log(nextCommand(`gw client audience list ${cid}`, "see what is left"));
    return 0;
  }
  if (sub === "audience list") {
    const { audiencesNote, summarizeAudienceFilter } = await import("../core/workspace.ts");
    const { countMovedPhrase, loadRecipes, recipeLive } = await import("../core/audience-recipes.ts");
    const { truncate } = await import("./format.ts");
    const w = readWorkspaceFacts(join(clientDir(f, cid), "workspace.json"));
    const store = loadRecipes(f, cid);
    const recipes = store.recipes.map((r) => {
      const live = recipeLive(r, w);
      return {
        key: r.key, name: r.name, audienceId: r.audienceId, entityType: r.entityType, role: r.role, status: r.status,
        filter: r.filter, dsl: r.dsl, countAt: r.countAt, countOn: r.countOn, liveCount: live.liveCount, countMoved: live.countMoved,
        // Not yet marked: `gw client refresh` supersedes it; Plan already refuses it.
        stale: r.status === "active" ? live.stale : null,
        standards: r.standards, functions: r.functions, why: r.why, play: r.play, at: r.at,
        ...(r.supersededWhy ? { supersededWhy: r.supersededWhy, supersededAt: r.supersededAt } : {}),
      };
    });
    const recipesProblem = store.problem;
    const printRecipes = () => {
      if (!recipes.length && !recipesProblem) return;
      console.log("");
      console.log(`${recipes.length} audience ${recipes.length === 1 ? "recipe" : "recipes"} (from approved plays; Plan cites one as recipe <slug>):`);
      if (recipes.length) {
        console.log("");
        console.log(table(["RECIPE", "AUDIENCE", "COUNT", "STATUS", "PLAY"], recipes.map((r) => [
          r.key,
          `${r.name} (${r.audienceId})`,
          r.countAt === null ? dim("?") : r.countMoved && r.liveCount !== null ? yellow(countMovedPhrase(r.countAt, r.liveCount).replace(/^count /, "")) : String(r.countAt),
          r.status === "superseded" ? red("superseded") : r.stale ? yellow("stale") : "active",
          r.play,
        ]), { flex: 1, gap: 2 }));
      }
      for (const r of recipes) {
        if (r.status === "superseded") note(`${r.key}: ${r.supersededWhy ?? "the saved audience changed"}; no plan may reuse it`);
        else if (r.stale) note(`${r.key}: ${r.stale}; the next gw client refresh ${cid} marks it superseded`);
        else if (r.countMoved && r.countAt !== null && r.liveCount !== null) note(`${r.key}: ${countMovedPhrase(r.countAt, r.liveCount)} since ${r.countOn ?? r.play}; a plan reuses it only by writing that in the row's Justification`);
      }
      if (recipesProblem) for (const [k, l] of wrapHanging(`! ${recipesProblem}: Gate A won't reuse these recipes`, termWidth()).entries()) console.log(yellow(k ? `  ${l}` : l));
      console.log(nextCommand(`gw client audience forget ${cid} <key>`, "drop a recipe no play should reuse"));
    };
    const recipesJson = { recipes, ...(recipesProblem ? { recipesProblem } : {}) };
    if (!w) {
      if (io.json) {
        io.emit({ client: cid, collectedAt: null, workspaceId: null, audiencesAvailable: null, audiences: [], warnings: [], ...recipesJson });
        return 0;
      }
      console.log(`${cid} has no workspace inventory yet.`);
      console.log(nextCommand(`gw client refresh ${cid}`, "collect audiences, filters and counts"));
      printRecipes();
      return 0;
    }
    if (!w.audiencesAvailable) {
      if (io.json) {
        io.emit({
          client: cid,
          collectedAt: w.collectedAt,
          workspaceId: w.workspaceId,
          audiencesAvailable: false,
          audiencesUnavailable: w.audiencesUnavailable ?? null,
          audiences: [],
          warnings: w.warnings ?? [],
          ...recipesJson,
        });
        return 0;
      }
      console.log(`${cid}: ${audiencesNote(w)}`);
      printRecipes();
      return 0;
    }
    const rows = Object.entries(w.audiences).flatMap(([entityType, list]) =>
      list.map((a) => ({
        entityType,
        id: a.id,
        name: a.name,
        description: a.description,
        filter: a.filter ?? null,
        filterSummary: summarizeAudienceFilter(a.filter),
        count: a.count ?? null,
        countedAt: a.countedAt ?? null,
        ...(a.countError ? { countError: a.countError } : {}),
        owner: a.owner ?? ("client" as const),
        usedBy: a.usedBy ?? [],
        pinnedBy: a.pinnedBy ?? [],
        updatedAt: a.updatedAt ?? null,
      })),
    );
    if (io.json) {
      io.emit({
        client: cid,
        collectedAt: w.collectedAt,
        workspaceId: w.workspaceId,
        audiencesAvailable: true,
        audiences: rows,
        warnings: w.warnings ?? [],
        ...recipesJson,
      });
      return 0;
    }
    if (!rows.length) {
      console.log(`${cid} has no saved audiences (refreshed ${w.collectedAt.slice(0, 10)}).`);
      console.log(nextCommand(`gw client refresh ${cid}`, "re-read audiences and counts"));
      printRecipes();
      return 0;
    }
    console.log(`${cid} has ${rows.length} saved ${rows.length === 1 ? "audience" : "audiences"} (refreshed ${w.collectedAt.slice(0, 10)}).`);
    console.log("");
    const compact = termWidth() <= 100;
    const cap = (s: string, max: number) => (compact && s.length > max ? truncate(s, max) : s);
    const cells = rows.map((a) => [
      cap(`${a.name} (${a.id})`, 20),
      a.filterSummary,
      a.countError ? red("err") : a.count !== null ? String(a.count) : dim("?"),
      a.countedAt ? dim(a.countedAt.slice(0, 10)) : dim("—"),
      a.owner,
      a.usedBy.length ? cap(a.usedBy.join(", "), 12) : dim("none"),
      a.pinnedBy.length ? cap(a.pinnedBy.join(", "), 10) : dim("none"),
    ]);
    console.log(table(["AUDIENCE", "FILTER", "COUNT", "COUNTED", "OWNER", "USED BY", "PINNED BY"], cells, { flex: 1, gap: compact ? 1 : 2 }));
    const errors = rows.filter((a) => a.countError);
    if (errors.length) {
      console.log("");
      for (const a of errors) note(`${a.name} (${a.id}): ${a.countError}`);
    }
    if (w.warnings?.length) {
      console.log("");
      for (const warning of w.warnings) {
        for (const [k, l] of wrapHanging(`! ${warning}`, termWidth()).entries()) console.log(yellow(k ? `  ${l}` : l));
      }
    }
    console.log("");
    console.log(nextCommand(`gw client refresh ${cid}`, "re-read audiences and counts"));
    printRecipes();
    return 0;
  }
  if (sub === "standard") {
    const { constraintLines, loadStandards, parseGolden, parsePrecedes, parseRequiresInput, parseWriteSwitch, refuseStandardEmails, retireProposal, setStandard } = await import("../core/standards.ts");
    const key = need(p.positional[1], "standard key (e.g. customer.definition)");
    const { CORE_STANDARDS } = await import("../core/readiness.ts");
    const vouched = vouchedWords(p, argv.slice(2), { subject: cid, others: [...CORE_STANDARDS, ...loadStandards(f, cid).map((x) => x.key)] });
    const golden = p.list("golden").flatMap((g) => g.split(";")).filter((g) => g.trim()).map(parseGolden);
    const requiresInput = [...p.list("requires-input").map((x) => parseRequiresInput(x)), ...p.list("requires-input-regex").map((x) => parseRequiresInput(x, true))];
    const precedes = p.list("precedes").map(parsePrecedes);
    const writeSwitch = p.list("write-switch").map(parseWriteSwitch);
    const uses = p.list("uses");
    const constrained = uses.length > 0 || requiresInput.length > 0 || precedes.length > 0 || writeSwitch.length > 0 || p.bool("clear-constraints");
    // A new standard needs its rule; an existing one keeps it when only its constraints change.
    const rule = p.str("rule") ?? (constrained && loadStandards(f, cid).some((x) => x.key === key) ? undefined : need(p.str("rule"), '--rule "<the rule>"'));
    const given = {
      key,
      rule,
      implementation: p.str("impl"),
      golden: golden.length ? golden : undefined,
      requiresInput: requiresInput.length ? requiresInput : undefined,
      precedes: precedes.length ? precedes : undefined,
      writeSwitch: writeSwitch.length ? writeSwitch : undefined,
      uses: uses.length ? uses : undefined,
      clearConstraints: p.bool("clear-constraints"),
      vouched,
    };
    // Never one gw reads as an address, whatever a person says; so that isn't asked about either.
    refuseStandardEmails(f, cid, given);
    if (!(await addressesKept(f, cid, [], { nothing: `${key} wasn't set`, again: `gw client standard ${cid} ${key}${typedAgain(p)}`, vouched }))) return 1;
    const s = setStandard(f, cid, given);
    console.log(`${green("✓")} ${cid}: ${s.key} v${s.version} set. Every plan must map it; Verify runs its ${s.golden.length} golden record(s).`);
    const { approvalEnded, ICP_STANDARD } = await import("../core/icp.ts");
    if (key === ICP_STANDARD && rule !== undefined) retireProposal(f, cid, key);
    const ended = key === ICP_STANDARD ? approvalEnded(f, cid) : null;
    if (ended) console.log(yellow(`  ${ended} gw client icp ${cid}`));
    const lines = constraintLines(s).trim();
    if (lines) console.log(`  Plan fails a plan that breaks these:\n${lines.split("\n").map((l) => `  ${l.replace(/ \(write it in.*\)$| \(quote the .*\)$|\. Plans start in dry run:.*$/, "")}`).join("\n")}`);
    return 0;
  }
  if (sub === "standards") {
    if (p.bool("not-a-secret") && !p.bool("accept")) throw new UsageError("--not-a-secret goes with --accept: gw client standards <id> --accept --not-a-secret");
    const { acceptProposedStandards, isProposed, loadStandards, shownRule } = await import("../core/standards.ts");
    const standardsTable = (all: Array<{ key: string; version: number; rule: string; golden: unknown[]; requiresInput?: unknown[]; precedes?: unknown[]; writeSwitch?: unknown[]; uses?: unknown[] }>) =>
      table(
        ["STANDARD", "VER", "RULE", "GOLDEN", "CHECKS"],
        all.map((x) => {
          const checks = (x.requiresInput?.length ?? 0) + (x.precedes?.length ?? 0) + (x.writeSwitch?.length ?? 0) + (x.uses?.length ?? 0);
          return [x.key, `v${x.version}`, shownRule(x.rule), x.golden.length ? String(x.golden.length) : dim("none"), checks ? String(checks) : dim("none")];
        }),
        { flex: 2 },
      );
    const golden = (key: string) => `gw client standard ${cid} ${key} --rule "…" --golden "companies:<record id>=<expected>"`;
    if (p.bool("accept")) {
      const { approvedProfile, ICP_STANDARD, isRead, notKnown, profileIsOpen } = await import("../core/icp.ts");
      const guessed = isProposed(f, cid, ICP_STANDARD);
      const { openSizes } = await import("../core/client-rules.ts");
      const sizes = openSizes(f, cid);
      const vouched = vouchedWords(p, argv.slice(2), { subject: cid, others: [] });
      const { askingOfAddresses } = await import("./person.ts");
      const { refuseClientAddresses } = await import("../core/kept-addresses.ts");
      const adopted = await askingOfAddresses((address) => acceptProposedStandards(f, cid, undefined, vouched, (texts) => refuseClientAddresses(f, cid, texts, { nothing: "Nothing was accepted", again: `gw client standards ${cid}${typedAgain(p)}`, vouched: { ...vouched, address } })));
      if (!adopted) return 1;
      const own = !adopted.some((x) => x.key === ICP_STANDARD) && !isRead(f, cid) && !notKnown(f, cid) && loadStandards(f, cid).some((x) => x.key === ICP_STANDARD);
      const kept = !adopted.some((x) => x.key === ICP_STANDARD) && approvedProfile(f, cid) !== null;
      console.log(`${green("✓")} Adopted ${adopted.length} ${adopted.length === 1 ? "standard" : "standards"} for ${cid}.`);
      if (own) console.log(`  ${ICP_STANDARD} stays as it was${guessed ? ", and research's version of it is dropped" : ""}: nobody has read it beside the wins yet. To check or change it: gw client icp ${cid}`);
      else if (!adopted.some((x) => x.key === ICP_STANDARD) && profileIsOpen(f, cid)) console.log(`  ${ICP_STANDARD} isn't adopted: who ${cid} sells to is a question for you. Answer it: gw client icp ${cid}`);
      if (kept) console.log(`  ${ICP_STANDARD} stays the customer profile you approved. To change it: gw client icp ${cid}`);
      if (adopted.length) console.log(`\n${standardsTable(adopted)}\n`);
      // While the profile is a question research's isn't taken, and the question covers its size.
      if (sizes && adopted.some((x) => x.key === ICP_STANDARD)) {
        for (const l of wrap(`Two company sizes: ${sizes.says} This took research's. To take the one in Clay instead:`, termWidth())) console.log(yellow(l));
        console.log(`  gw client standard ${cid} ${ICP_STANDARD} --rule ${quoted(sizes.clay)}${adopted.find((x) => x.key === ICP_STANDARD)?.implementation ? ' --impl "<how to apply it>"' : ""}\n`);
      }
      console.log(nextCommand(golden(adopted.find((x) => !x.golden.length)?.key ?? "<key>")));
      return 0;
    }
    const all = loadStandards(f, cid);
    const proposed = proposedStandardsLines(f, cid, all.length);
    if (!all.length && proposed) {
      for (const line of proposed) console.log(line);
      return 0;
    }
    if (!all.length) {
      console.log(`${cid} has no standards yet.`);
      note(`Onboarding proposes them (gw client research ${cid}); or set one yourself:`);
      console.log(nextCommand(`gw client standard ${cid} customer.definition --rule "…"`));
      return 0;
    }
    console.log(`${cid} has ${all.length} ${all.length === 1 ? "standard" : "standards"}; every plan must map each one.`);
    console.log(`\n${standardsTable(all)}\n`);
    note(`Full rules and implementations: ${shortPath(join(f.root, "clients", cid, "standards.md"))}`);
    if (proposed) {
      for (const line of ["", ...proposed]) console.log(line);
      return 0;
    }
    const { CORE_STANDARDS } = await import("../core/readiness.ts");
    const missing = CORE_STANDARDS.find((k) => !all.some((x) => x.key === k));
    const bare = all.find((x) => !x.golden.length);
    if (missing) console.log(nextCommand(`gw client standard ${cid} ${missing} --rule "…"`));
    else if (bare) console.log(nextCommand(golden(bare.key)));
    return 0;
  }
  if (sub === "decide") {
    const { decide } = await import("../core/decisions.ts");
    const key = need(p.positional[1], "decision key (e.g. outreach.sequencer)");
    const value = need(p.text() || undefined, "decision value");
    const vouched = vouchedWords(p, argv.slice(2), { subject: cid });
    if (!(await addressesKept(f, cid, [value], { nothing: `${key} wasn't decided`, again: `gw client decide ${cid} ${key}${typedAgain(p)} "<the same words>"`, vouched }))) return 1;
    const d = decide(f, cid, { key, value, note: p.str("note"), vouched, entity: p.str("entity"), writable: p.bool("writable") });
    if (d.field) {
      const { describeEntry } = await import("../core/fields.ts");
      console.log(`${green("✓")} ${cid} ${d.key} → ${describeEntry(d.field)}`);
    } else console.log(`${cid}: ${d.key} = ${d.value} (${d.by}, ${d.at.slice(0, 10)}). Every stage reads it from decisions.md.`);
    return 0;
  }
  if (sub === "read-only") {
    const { declareReadOnly, loadReadOnly, overNow, readOnlyCommand, WRONG_DECLARATION } = await import("../core/read-only-functions.ts");
    const { isAddress } = await import("../core/lookup-address.ts");
    const given = p.positional[1];
    // Without an id the command only lists: a note, a play or --revoke with it was meant for one, and would be dropped unsaid.
    const lost = given ? [] : [...(["note", "play"] as const).filter((k) => p.str(k) !== undefined), ...(p.bool("revoke") ? ["revoke"] : [])];
    if (lost.length) throw new UsageError(`gw client read-only ${cid} with ${lost.map((k) => `--${k}`).join(" and ")} needs the function, agent or address it is about, so nothing was saved: gw client read-only ${cid} <function-agent-or-address>. gw client read-only ${cid} alone lists what is declared.`);
    if (!given) {
      const { functions, problem } = loadReadOnly(f, cid);
      if (problem) throw new FactoryError(problem);
      if (io.json) io.emit({ command: "client read-only", client: cid, functions });
      else if (!functions.length) console.log(`${cid} has declared no table function, Claygent or web address read-only.`);
      else {
        console.log(table(["ID", "NAME", "HOLDS FOR", "BY", "ON", "NOTE"], functions.map((x) => [x.id, x.name ?? "", x.ended ? `over (${x.play ?? "every play"})` : x.play ?? "every play", dim(x.by), dim(x.at.slice(0, 10)), x.note ?? ""]), { flex: 1 }));
        for (const x of functions) if (x.ended) note(`${x.id}${x.play ? ` in ${x.play}` : ""}: ${overNow(x)}. A play that needs it asks again.`);
      }
      return 0;
    }
    const revoke = p.bool("revoke");
    const named = p.str("play");
    const play = named === undefined ? undefined : loadPlay(f, parseRef(named.includes("/") ? named : `${cid}/${named}`));
    if (play && play.client !== cid) throw new UsageError(`${named} isn't a play of ${cid}`);
    const { readToDeclare } = await import("../core/declarations.ts");
    const r = declareReadOnly(f, cid, given, { read: readToDeclare(f, cid, given, play), note: p.str("note"), vouched: vouchedWords(p, argv.slice(2), { subject: cid }), revoke, ...(play ? { play: play.id } : {}) });
    if (io.json) {
      io.emit({ command: "client read-only", client: cid, id: r.id, readOnly: !revoke, changed: r.changed, ...(revoke ? {} : { play: r.play ?? null, vouched: r.vouch }) });
      return 0;
    }
    const called = r.name ? `${r.name} (${r.id})` : r.id;
    const holds = r.play ? `in ${cid}/${r.play}` : `in every play of ${cid}`;
    console.log(revoke
      ? r.changed ? `${green("✓")} ${called} counts as a write again in every play of ${cid}.` : `${called} wasn't declared read-only for ${cid}. Nothing changed.`
      : r.changed ? `${green("✓")} ${called} counts as read-only ${holds}${isAddress(r.id) ? ", for a step whose draft fixes GET, this address and its headers." : ", until Clay shows a change to it. A column or a tool that Clay shows to write still counts as a write."}` : `${called} is already declared read-only ${holds}${isAddress(r.id) ? "" : ", as it is now"}.`);
    if (!revoke) note(`You vouch that ${r.vouch}. ${WRONG_DECLARATION[0]!.toUpperCase()}${WRONG_DECLARATION.slice(1)}. What Gate B says of a draft that is already built comes from its last Build, so this counts there from the next one.${r.play ? " Clay doesn't show everything it does, so the next play asks again." : ""} To take it back: ${readOnlyCommand(cid, r.id)} --revoke`);
    return 0;
  }
  if (sub === "reps") {
    const { clientReps, renderReps, repsJson } = await import("./client-reps.ts");
    const view = await clientReps(f, cid, { refresh: p.bool("refresh"), accept: p.bool("accept"), expect: p.str("expect"), ownerFrom: p.str("owner-from"), rep: p.list("rep"), by: process.env.USER ?? "human", say: (line) => console.error(line) });
    if (io.json) io.emit(repsJson(cid, view));
    else console.log(renderReps(cid, view));
    return 0;
  }
  if (sub === "resolve-call") {
    // A person's answer to a Clay call that never answered (ORCHID-450). Stage agents can't reach `gw client` (their Bash is
    // `gw clay *`); this refuses them anyway.
    if (process.env.GW_STAGE || process.env.GW_STAGE_PROOF) throw new UsageError("gw client resolve-call is for a person who has checked Clay; run it from a shell without GW_STAGE or GW_STAGE_PROOF");
    const { readLedger, RESOLUTION_NOTE_CAP } = await import("../core/ledger.ts");
    const { userInfo } = await import("node:os");
    const callId = need(p.positional[1], "<call-id>");
    const outcome = need(p.positional[2], "happened or did-not-happen");
    if (outcome !== "happened" && outcome !== "did-not-happen") throw new UsageError(`gw client resolve-call needs happened or did-not-happen, not "${outcome}"`);
    const noteText = p.str("note")?.trim();
    if (noteText !== undefined && (noteText.length > RESOLUTION_NOTE_CAP || /[\r\n]/.test(noteText))) throw new UsageError(`--note is one line of at most ${RESOLUTION_NOTE_CAP} characters`);
    const { recordAnswer } = await import("../core/said-done.ts");
    const { call: r, second, uses, tells, same } = recordAnswer(f, cid, callId, outcome, { by: userInfo().username, note: noteText, use: p.str("use")?.trim() || undefined, vouched: vouchedWords(p, argv.slice(2), { subject: cid, others: [outcome, ...[...readLedger(f, cid).interrupted, ...readLedger(f, cid).calls].flatMap((c) => c.callId ?? [])] }) });
    const call = { ts: r.ts, play: r.play, stage: r.stage, args: r.args, class: r.class };
    if (io.json) {
      io.emit({ command: "client resolve-call", client: cid, callId, resolution: r.resolution, call, ...(same ? { alreadyRecorded: true } : {}), ...(uses ? { uses } : {}), ...(tells ? { tells } : {}) });
      return 0;
    }
    if (same) {
      console.log(`${green("✓")} ${cid}: call ${callId} was already recorded as ${outcome} (${r.resolution.by}, ${r.resolution.ts.slice(0, 10)}), and Greenware goes by that. Nothing was added to the ledger.`);
      if (tells) note(tells);
      return 0;
    }
    console.log(`${green("✓")} ${cid}: recorded call ${callId} (${r.ts} ${r.play ?? "(no play)"} ${r.stage}: clay ${r.args.join(" ")}) as ${outcome} (${r.resolution.by}, ${r.resolution.ts.slice(0, 10)}).`);
    if (second) note(`The answer before it, by ${second.by} on ${second.on}, was "happened"; ${second.words}. It stays in the ledger, and this one counts.`);
    if (tells) note(tells);
    note("gw show and gw doctor no longer list it. The answer is a new line in the client's ledger; the call's own line is unchanged.");
    return 0;
  }
  if (sub === "decisions") {
    const { currentDecisions } = await import("../core/decisions.ts");
    const all = currentDecisions(f, cid);
    if (!all.length) {
      console.log(`${cid} has no decisions yet.`);
      console.log(nextCommand(`gw client decide ${cid} outreach.sequencer "<tool>"`));
      return 0;
    }
    console.log(`${cid} has ${all.length} ${all.length === 1 ? "decision" : "decisions"}; every stage reads them from decisions.md.`);
    console.log("");
    console.log(table(["DECISION", "VALUE", "BY", "ON"], all.map((d) => [d.key, d.note ? `${d.value} (${d.note})` : d.value, dim(d.by), dim(d.at.slice(0, 10))]), { flex: 1 }));
    console.log("");
    note(`Full text: ${shortPath(join(f.root, "clients", cid, "decisions.md"))}`);
    note(`Change one: gw client decide ${cid} <key> "<value>"`);
    return 0;
  }
  if (sub === "precedent") {
    const { forgetPrecedent, isPlayScopedEntry, readAnswers } = await import("../core/requirements.ts");
    for (const key of p.list("forget")) console.log(`${green("✓")} Forgot ${key} (${forgetPrecedent(f, cid, key)} recorded).`);
    const { answers, skipped } = readAnswers(f, cid);
    if (io.json) {
      io.emit({ client: cid, precedent: answers.map((a) => ({ ...a, playScoped: isPlayScopedEntry(a) })), skipped });
      return 0;
    }
    if (p.list("forget").length && !answers.length) return 0;
    if (!answers.length) {
      console.log(`${cid} has no precedent yet.`);
      note("It's recorded when a play's Gate B is approved: its verified client-level requirements, and answers marked standing.");
      console.log(nextCommand(`gw status ${cid}`, "its plays"));
      return 0;
    }
    const legacy = answers.filter(isPlayScopedEntry);
    console.log(`${cid} has ${answers.length} precedent ${answers.length === 1 ? "entry" : "entries"}${legacy.length ? ` (${legacy.length} play-scoped)` : ""}: the client's defaults for Clarify.`);
    console.log("");
    console.log(
      table(
        ["KEY", "ANSWER", "FROM PLAY", ""],
        answers.map((a) => [a.key, a.answer, dim(a.play), isPlayScopedEntry(a) ? yellow("[play-scoped]") : ""]),
        { flex: 1 },
      ),
    );
    for (const l of skipped) console.log(red(`skipped unreadable line ${l}`));
    console.log("");
    if (legacy.length) {
      note(`[play-scoped] entries were recorded for one play, before precedent was limited to client facts. Forget each one that isn't a client default (--forget <key>).`);
      console.log(nextCommand(`gw client precedent ${cid} --forget ${legacy[0]!.key}`));
    } else {
      note(`Sources and evidence: ${shortPath(join(f.root, "clients", cid, "answers.md"))}`);
      note(`Forget one: gw client precedent ${cid} --forget <key>`);
    }
    return 0;
  }
  if (sub === "functions") {
    await runShortlist(f, cid, p.str("model"), p.bool("force"));
    return 0;
  }
  if (sub === "callers") {
    const typed = need(p.positional[1], "function id (t_… or wf_…, from gw client functions)");
    const fn = shownBack(typed, Infinity);
    const { functionCallers } = await import("../core/function-records.ts");
    const { loadCheck } = await import("../core/check.ts");
    const check = loadCheck(f, cid);
    const callers = functionCallers(f, cid, typed, check?.plays ?? [], check?.checkedAt ?? null);
    if (io.json) {
      io.emit({ client: cid, function: fn, callers });
      return 0;
    }
    if (!callers.length) {
      console.log(`No published play of ${cid} calls ${fn}.`);
      note(`Read from each play's Gate B record (function-contracts.json) and the last gw check${check ? ` (${check.checkedAt.slice(0, 10)})` : ", which hasn't run"}.`);
      if (!check) console.log(nextCommand(`gw check ${cid}`, "find calls from plays published before Greenware recorded them"));
      return 0;
    }
    console.log(`${callers.length} published play${callers.length === 1 ? "" : "s"} of ${cid} call${callers.length === 1 ? "s" : ""} ${fn}; re-publishing it changes ${callers.length === 1 ? "it" : "each of them"} on the next run:`);
    const { table } = await import("./format.ts");
    console.log(table(["PLAY", "STATUS", "WORKFLOW", "SEEN"], callers.map((c) => [c.play, c.status, c.workflowId ?? "?", c.source === "gate_b" ? `Gate B record, ${c.at.slice(0, 10)}` : `gw check, ${c.at.slice(0, 10)}`]), { flex: 0 }));
    console.log(nextCommand("gw check " + cid, "after a re-publish: each caller whose function changed since Gate B"));
    return 0;
  }
  if (sub === "gold") {
    const { exportGold, importGoldCsv } = await import("../core/gold.ts");
    const name = need(p.positional[1], "gold name (e.g. closed_won)");
    const limit = p.int("limit");
    const keepContact = p.bool("keep-contact");
    const csv = p.str("csv");
    // Both sources at once: one would be dropped without a word, so refuse before reading either.
    if (csv !== undefined && p.str("audience") !== undefined) throw new UsageError(`pass --audience <audience-id> or --csv <file>, not both (gw client gold ${cid} ${name})`);
    const r = csv
      ? importGoldCsv(f, cid, name, csv, { limit, keepContact })
      : exportGold(f, cid, name, { audienceId: need(p.str("audience"), "--audience <audience-id> (or --csv <file> when the plan has no Audiences)"), limit, keepContact });
    console.log(`Exported ${r.records}${r.total !== null ? ` of ${r.total}` : ""} ${r.entityType} from "${r.audience}" → ${r.path}`);
    console.log("Only the Verify stage reads gold/. Plays name the holdout they need in their spec.");
    return 0;
  }
  if (sub === "suppression") {
    const { listProblems, readSuppressionCsv, SAVED_LIST_DOES, saveSuppressionList, suppressionLists } = await import("../core/suppression.ts");
    if (!p.positional[1]) {
      const lists = suppressionLists(f, cid);
      console.log(lists.length ? lists.join("\n") : `No suppression lists. Add one: gw client suppression ${cid} <name> --csv <file>`);
      const broken = listProblems(f, cid);
      for (const x of broken) console.error(`gw: ${x.text}`);
      return broken.length ? 1 : 0;
    }
    if (p.bool("yes") && !process.stdin.isTTY) throw new UsageError(yesNeedsTerminal(`gw client suppression ${cid} ${p.positional[1]} --csv <file>`));
    const list = readSuppressionCsv(p.positional[1], need(p.str("csv"), "--csv <file>"), { column: p.str("column") });
    console.log(`${list.values.length} ${list.kind}s from ${list.source}${list.skipped ? ` (${list.skipped} ${list.skipped === 1 ? "row has" : "rows have"} no usable ${list.kind}, skipped: ${(list.skippedExamples ?? []).map((x) => JSON.stringify(x)).join(", ")}${list.skipped > (list.skippedExamples?.length ?? 0) ? ", …" : ""})` : ""}, e.g. ${list.values.slice(0, 3).join(", ")}`);
    // A person confirms it at the terminal, knowing what gw does with it.
    if (process.stdin.isTTY) for (const l of wrap(SAVED_LIST_DOES)) console.log(l);
    let ok = p.bool("yes");
    if (!ok && process.stdin.isTTY) {
      const { ttyAsker } = await import("./tty.ts");
      const r = ttyAsker();
      try {
        ok = saidYes(((await r.question(`Save it as ${cid}'s "${list.name}" suppression list? [y/N] › `)) ?? "").trim());
      } finally {
        r.close();
      }
    }
    if (!ok) {
      const why = `a person confirms each suppression list. Ask the user to run this in their own terminal and answer its prompt (don't pass --yes):\n  gw client suppression ${cid} ${p.positional[1]} --csv ${p.str("csv")}`;
      console.error(process.stdin.isTTY ? "Not saved." : `gw: Not saved: ${why}`);
      console.error(`docs: ${docsFor(`Not saved: ${why}`)}`);
      return 1;
    }
    const saved = saveSuppressionList(f, cid, list);
    const { refreshPendingFunctions, releasePlaysWaitingOnLists } = await import("../core/engine.ts");
    const pending = refreshPendingFunctions(f, cid);
    const { playSnapshot } = await import("../core/snapshot.ts");
    const { suppressionListDrift } = await import("../core/suppression.ts");
    const { liveListLines, lostListLines, renderListSaved, sendingNow } = await import("./suppression-save.ts");
    const { playsWithoutLists, withoutListLines } = await import("../core/saved-lists.ts");
    const { listsNow, oldLists } = await import("../core/opt-outs.ts");
    const { lostPlays } = await import("../core/live-lists.ts");
    const live = new Set(oldLists(f, cid).map((x) => x.ref));
    const stalePlays = listPlays(f, cid).filter((pl) => pl.status !== "retired" && !live.has(refString(pl)) && suppressionListDrift(f, pl, playSnapshot(f, pl).snap?.suppressionHashes).includes(list.name));
    console.log(renderListSaved(cid, { name: list.name, kind: list.kind, count: list.values.length, csv: relative(f.root, saved.csv) }, releasePlaysWaitingOnLists(f, cid), stalePlays.filter((x) => !pending.some((y) => refString(y) === refString(x)))));
    for (const x of pending) console.log(`\n${refString(x)}: ${x.statusMessage}`);
    // Only what Clay shows now says whether one of them is stopped, never an earlier pause or check.
    const old = listsNow(f, cid);
    const sending = sendingNow(list.name, old);
    // One whose live steps were just read is told of below, with what they hold.
    for (const l of withoutListLines(list.name, playsWithoutLists(f, cid, list.name).filter((x) => !old.some((y) => y.ref === x.ref)))) console.log(l);
    const ask = sending.length > 0 && process.stdin.isTTY === true;
    for (const l of [...lostListLines(cid, list.name, lostPlays(f, cid), termWidth()), ...liveListLines(list.name, old, termWidth(), ask)]) console.log(l);
    if (ask) {
      const { pauseCommand, pauseThese } = await import("./pause.ts");
      const { ttyAsker } = await import("./tty.ts");
      return pauseThese(sending.map((x) => x.live.play), ttyAsker, (ref) => pauseCommand(f, { json: false, print: (l) => console.log(l), emit: () => {} }, ref, { ask: ttyAsker }));
    }
    return 0;
  }
  if (sub === "icp") return (await import("./client-icp.ts")).icpCommand(f, cid, p, io);
  throw unknownSubcommand("client", sub);
}

function unknownSubcommand(cmd: string, sub: string | undefined, rest: string[] = []): UsageError {
  // `gw client acme status`: the client id came first. Say so, with the command as it should be.
  if (cmd === "client" && sub && !sub.startsWith("-")) {
    const after = rest[rest.indexOf(sub) + 1];
    if (after && subcommands("client").includes(after) && knownClients().includes(sub)) {
      return new UsageError(`"${sub}" is a client: the subcommand goes first. See \`gw client ${after} ${sub}\`.`);
    }
  }
  const removal = cmd === "client" ? removesClient([cmd, ...rest], (word) => knownClients().includes(word)) : null;
  if (removal) return new UsageError(removal);
  const what = sub === undefined || sub.startsWith("-") ? `Missing ${cmd} subcommand` : `Unknown ${cmd} subcommand "${sub}"`;
  const s = sub ? closest(sub, subcommands(cmd)) : null;
  return new UsageError(`${what}.${s ? ` Did you mean \`gw ${cmd} ${s}\`?` : ""} Usage:\n${commandHelp(HELP, [cmd])}`);
}

/** The factory's client ids, for usage hints; empty when there's no factory here. */
function knownClients(): string[] {
  try {
    const root = findFactoryRoot();
    return root ? listClients(loadFactory(root)) : [];
  } catch {
    return [];
  }
}

function unknownCommand(cmd: string, argv: readonly string[]): string {
  const removal = removesClient(argv, (word) => knownClients().includes(word));
  if (removal) return removal;
  // The command `next:` gives, where there is one: "gw new client acme" is gw client add, not gw idea.
  const s = /^gw ((?:client )?[a-z]+)/.exec(otherWordCommand(argv) ?? "")?.[1] ?? suggestCommand(HELP, cmd);
  return `Unknown command "${shownBack(cmd)}".${s ? ` Did you mean \`gw ${s}\`?` : ""} See \`gw --help\`.`;
}

function printCommandHelp(words: string[]): number {
  const h = commandHelp(HELP, words);
  if (!h) throw new UsageError(`No command "${shownBack(words.join(" "))}". See \`gw --help\`.`);
  console.log(h);
  return 0;
}

/** A client as `gw client list` shows it. */
interface ClientRow {
  id: string;
  name: string;
  domain: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  ready: boolean;
  next: string | null;
  plays: Record<string, number>;
  /** Set when a file of the client's can't be read: nothing else about it is known. */
  damaged?: { problem: string };
}

/** A play's or a client's file that is gone, or has a folder or a dead link in its place. */
const LOST_FILE = /is missing, though the rest of the|is a folder where a file should be|is a link to a file that isn't there/;
const NOT_FOUND = /^(No play|Unknown client|No factory|no client|No questions)/i;

/**
 * An error as an exit code, a machine-readable code and one line: 2 for a usage error (unknown flag, bad
 * value, missing or invalid argument), 4 when another process is running the play, 1 for a refused or
 * failed command and for a bug.
 */
function classify(e: unknown): { exit: number; code: string; message: string; details?: Record<string, unknown> } {
  if (e instanceof UsageError) return { exit: 2, code: "usage", message: e.message };
  if (e instanceof PlayBusyError) return { exit: 4, code: e.code, message: e.message, details: { lease: { ...e.lease, pid: knownPid(e.lease.pid) } } };
  if (e instanceof FactoryError) {
    const code = (e as { code?: unknown }).code;
    return { exit: 1, code: typeof code === "string" ? code : NOT_FOUND.test(e.message) ? "not_found" : "refused", message: e.message };
  }
  if (e instanceof z.ZodError) {
    // Input the command validated through a schema (an id, a value): name the field, not the stack.
    return { exit: 2, code: "invalid_input", message: `invalid ${e.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}` };
  }
  const err = e instanceof Error ? e : new Error(String(e));
  const disk = diskProblem(err, [process.env.GW_HOME, process.cwd(), join(homedir(), ".greenware"), tmpdir()]);
  if (disk) return { exit: 1, ...disk };
  return { exit: 1, code: "internal", message: `internal error: ${err.message.split("\n")[0]} (set GW_DEBUG=1 for the stack)` };
}

/** One line on stderr (and with --json the same error as JSON on stdout); returns the exit code. */
function reportError(e: unknown, io: Io): number {
  const c = classify(e);
  c.message = withoutTypedSecrets(c.message, argv);
  const docs = docsFor(c.message, c.code);
  // Added here, not in the message, which other lines quote mid-sentence.
  if (c.exit === 1 && LOST_FILE.test(c.message) && !/\bnext: gw /.test(c.message)) c.message += "\nnext: gw doctor";
  if (c.exit === 2 && !io.json) {
    const [line, ...rest] = usageErrorLines(HELP, c.message, argv, subcommands, knownClients);
    console.error([`gw: ${line}`, ...rest, `docs: ${docs}`].join("\n"));
  } else {
    printLine(2, `gw: ${c.message}`);
    // --json keeps stderr's one `gw:` line and carries the same URL in the object instead.
    if (!io.json) console.error(`docs: ${docs}`);
  }
  if (c.code === "internal" && process.env.GW_DEBUG) console.error((e as Error)?.stack);
  if (io.json) io.emit({ ok: false, error: { code: c.code, message: c.message, ...c.details, docs } });
  // With --json the whole refusal is in the object on stdout too.
  if (wasRead(2) || (io.json && wasRead(1))) refusalPrinted(e);
  return c.exit;
}

// The daily newer-release check runs alongside the command and prints after it (only in a terminal).
const argv = process.argv.slice(2);
const io = makeIo(argv);
const updateNotice = startUpdateNotice(argv);
main(argv, io).then(
  async (code) => {
    await finishUpdateNotice(updateNotice);
    process.exit(code);
  },
  async (e: unknown) => {
    const code = reportError(e, io);
    await finishUpdateNotice(updateNotice);
    process.exit(code);
  },
);
