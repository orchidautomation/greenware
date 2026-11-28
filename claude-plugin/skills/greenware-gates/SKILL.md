---
name: greenware-gates
description: Review a Greenware play waiting at Gate A (spec, contract and plan) or Gate B (verified draft before publishing), and record the human's approve or reject decision. Only the user can approve; invoke it explicitly.
disable-model-invocation: true
allowed-tools: Bash(gw status), Bash(gw status *), Bash(gw show *), Bash(gw approve *), Bash(gw reject *), Bash(gw accept *), Bash(gw reopen *), Read
---

# Review a gate

Gates are human decisions. You prepare the review; the user decides.

1. Run `gw status` and pick the play at a gate (status `gate`). Run `gw show <client>/<play>` for its folder.
2. **Gate A** (before anything is built): read `spec.md`, `contract.json`, `plan.md`, `requirements.json` and `prereqs.json`. Summarize:
   - the goal, and the graph (nodes and branches, including where suppression and approvals sit)
   - the **audience plan** (`## Audiences`: source, suppression and output cuts, whether each is reused or new, and expected counts)
   - **function reuse** and the **standards** mapping
   - the requirements: count verified, inferred, guesses and blocked. Every **blocked** requirement and every guess needs the user's yes or an answer; quote the recommendation.
   - each contract assertion, the cost estimate (per run and per month, data plus action credits), the prerequisites the engine will create, `golive.md` if present, and `needs-ruling.md` if present.

   Flag anything vague, unverified or expensive.
3. **Gate B** (before publishing): read `verification.md`, `audit.md`, `snapshot.json` and `contract.json`. Summarize the verdict for each assertion. Call out every **unverified** or failed one plainly, and say that approving publishes exactly snapshot `<id>` (sequences are not launched).
4. Ask the user to approve or reject. Then run exactly one of:
   - `gw approve <client>/<play> --gate A|B`
   - `gw approve <client>/<play> --gate A --comment "<the user's rulings, in their words>"`: required when `needs-ruling.md` exists or a requirement is blocked (plain approve is refused). The rulings go to Build. "As recommended" counts only if the user said it.
   - `gw reject <client>/<play> --gate A|B --comment "<what to change, in the user's words>"`
   - `gw reject <client>/<play> --gate A --comment "<the ruling>" --approve`: the user's ruling changes the plan and they want the replan approved on it, unless the planner raises something new.
5. Never approve without the user's explicit go-ahead in this conversation.

## When Verify or Audit stops for the user (status manual)
- The user accepts the finding: `gw accept <client>/<play> --comment "<their words>"`. The play continues and the acceptance shows at Gate B.
- The user gives a ruling that changes the plan or contract: `gw reopen <client>/<play> --gate A --comment "<the ruling>" --approve`. The play replans, and the ruling approves it unless the planner writes needs-ruling.md.
