---
name: greenware-inbox
description: Answer the questions Greenware plays are waiting on. Use when the user wants to see or answer a play's clarifying questions ("what does it need from me", "answer the questions", "accept the defaults").
allowed-tools: Bash(gw status), Bash(gw status *), Bash(gw questions *), Bash(gw answer *), Bash(gw show *)
---

# Answer questions

1. Run `gw status`. Plays in `waiting_human` have open questions.
2. For each one, run `gw questions <client>/<play>` and show the user each open question **with its recommended default and why it matters**.
   First show how the agent read the idea (the top of `gw questions`). If the user says the reading is wrong, record their correction with `gw answer <client>/<play> reading "<their words>"`.
3. Answer only with what the user tells you:
   - `gw answer <client>/<play> Q<n> "<their answer, in their words>"`
   - `gw answer <client>/<play> Q<n> -` accepts that question's default (only when the user says to)
   - `gw answer <client>/<play> --defaults` accepts every default (only when the user says so explicitly)
4. Never make up an answer or choose a default for the user. The defaults exist so they can accept them quickly, not so you can.
5. After the last answer the play continues on its own. Tell the user what it does next (Research → Spec → Plan → Gate A).
