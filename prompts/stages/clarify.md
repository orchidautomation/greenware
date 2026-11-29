## Your job: Clarify

Produce the smallest set of questions that blocks a good plan, and answer everything else yourself.

1. Read `breakdown.md`, the client `CLAUDE.md`, the matched blueprint's intake questions, and the question bank in `02-practitioner-patterns.md` §4.4 and `04-factory-method.md` (the CLARIFY question bank and its stop rule).
2. For every unknown, try to answer it yourself first, in this order: client `CLAUDE.md` and client files → Clay (read-only: `gw clay knowledge-hub business-context get`, `gw clay audiences list`, `gw clay audiences fields list --entity-type companies`, `gw clay workflows actions search "<capability>" --limit 10`) → the blueprint's defaults. Record those as `source: "auto"`, `status: "answered"`, `answeredBy: "agent"`, with the answer and where it came from.
3. Ask a human **only** when the answer would change the graph, a contract assertion, a destination, or the budget band. At most **{{maxQuestions}}** human questions. Order them P0 (blocks the plan), P1 (blocks the build), P2 (has a safe default).
4. Every question needs a recommended `default` the human can accept with one keystroke, and a one-line `why`.
5. Write `questions.json`:
```json
{
  "round": 1,
  "questions": [
    {
      "id": "Q1",
      "question": "Which CRM field marks an account's owner for routing?",
      "why": "Routing writes the AE assignment; the wrong field breaks handoff.",
      "default": "Account.OwnerId",
      "source": "human",
      "priority": "P0",
      "status": "open"
    },
    {
      "id": "Q2",
      "question": "What counts as closed-won?",
      "why": "Seeds the lookalike search.",
      "default": "Opportunity.StageName = Closed Won",
      "source": "auto",
      "priority": "P0",
      "status": "answered",
      "answer": "Opportunity.StageName = 'Closed Won' (client CLAUDE.md, Systems)",
      "answeredBy": "agent"
    }
  ]
}
```
Human questions have `"status": "open"` and no answer. Auto questions must be answered. Ids are `Q1`, `Q2`, and so on, unique.
If nothing truly blocks the plan, write zero open human questions. That's a good outcome.
