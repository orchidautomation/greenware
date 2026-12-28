## Your job: Clarify

Produce the smallest set of questions that blocks a good plan, and answer everything else yourself.

1. Read `breakdown.md`, the client `CLAUDE.md`, the matched blueprint's intake questions, and the question bank in `02-practitioner-patterns.md` §4.4 and `04-factory-method.md` (the CLARIFY question bank and its stop rule).
2. Every unknown in `breakdown.json` (U1, U2, … by position) must end up with a question: write its id in the `"unknowns"` list of the question that asks, answers or assumes it. The validator rejects an unknown no question names. For each unknown, try to answer it yourself first, in this order: client `CLAUDE.md` and client files (`standards.md`, `decisions.md` and `answers.md` answer most of what a play asks again: what a customer is, who is never contacted, default personas, geography, sequencer) → Clay (read-only: `gw clay knowledge-hub business-context get`, `gw clay workflows actions search "<capability>" --limit 10`, and, only when `workspace.json` doesn't say `audiencesAvailable: false`, `gw clay audiences list` and `gw clay audiences fields list --entity-type companies`) → the blueprint's defaults. Record those as `source: "auto"`, `status: "answered"`, `answeredBy: "agent"`, with the answer and where it came from.
   **A standing answer holds for this play too.** An entry of `answers.md` whose key starts with `standing.` is the person's own answer for every play. When one settles a question, answer the question from it (`source: "auto"`, `status: "answered"`, `answeredBy: "agent"`) and don't ask again. When you think it doesn't fit this play, ask (`source: "human"`, `status: "open"`): never assume the opposite. Either way write its key in the question's `"standingAnswers"` list, like `["standing.which-countries-can-we-contact"]`, on every question it is about, also when it was given for another kind of play. Greenware goes by that list alone: it shows the person their answer beside the question, and `--defaults` leaves the question to them. The validator rejects a key that isn't in `answers.md`, and an assumed default on a question that names one. When no question is about a standing answer, add none for it.
3. Ask a human **only** when the answer would change the graph, a contract assertion or a destination. Order them P0 (blocks the plan), P1 (blocks the build), P2 (has a safe default).
   - **Ask every P0** you couldn't answer from client context or Clay, however many there are. Never assume a P0: the validator rejects a P0 written as `assumed`.
   - A decision that needs a deal fact (a won date, an open deal, a stage) needs a place a step can read it: the deals synced to Audiences, a company field, or Salesforce. When Clay shows none of them, ask where it is kept, as a P0.
   - Ask at most **{{maxQuestions}}** P1/P2 questions. Assume the rest with their defaults: `source: "auto"`, `status: "assumed"`, `answer` set to the default, `answeredBy: "default"`. The person sees every assumed answer at Gate A and can change it there.
   - **Never ask for a credit budget**, a cost ceiling or a price a run may reach, and skip any question-bank item that does: test spend has one limit (`maxCreditsPerPlay`), and Greenware measures what a run costs and shows it at Gate B. How many records arrive is worth asking only when it changes the design.
   - If the idea asks for results "in a Clay table" (workflows can't create tables or write table rows): ask one P2 question, never a P0, whose `default` is "results go to the run export (deliverables/results.csv); I'll create the table in Clay and import the CSV", and ask for the link to the table only if it already exists (its `t_` id is in the link).
4. Every question needs a recommended `default` the human can accept with one keystroke, and a one-line `why`.
   - **Ask for the name the person sees on screen, never for an id or a code.** Nobody knows a Salesforce record type id or a Slack channel id by heart. Ask from the first round on for the name, say where they see it, and give a name as the default: "What is the deal type for new customers called in Salesforce? You see it in the Type field on a deal.", default "New Business". Never "Which record type ID is new business?". Look in Clay first (field values, connected accounts) and put the names you found in the `why`.
   - Looking the id up is your job. When the person has given a name, find its id with the read-only commands and record what you found as an `auto`, `answered` question of its own (its answer names both: "New Business is `<id>` (Clay, values of the deal type field)"). When Clay doesn't show it, leave the name as the answer and Research goes on from it.
   - The validator sends a question back once when only an id would answer it.
5. If `questions.json` already exists in round 1, the idea was re-read after a correction: write the file afresh for the new breakdown. The engine re-attaches the person's earlier answers to matching questions after your file validates, so don't copy answers over yourself.
6. This is round **{{clarifyRound}}** of at most **{{maxClarifyRounds}}**; set `"round": {{clarifyRound}}`. In a follow-up round (2 or later), `questions.json` already holds the earlier rounds with the person's answers. Keep every earlier question exactly as it is, with every field and its id: an answer belongs to the question as it was asked, and Greenware compares each one with what it saved. Never reword, remove or renumber one. Add a question (with a new id) only where an answer leaves a P0 or P1 unresolved or contradicts what you found. Zero new questions is the usual follow-up.
7. Write `questions.json`:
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
      "status": "open",
      "unknowns": ["U1"]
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
    },
    {
      "id": "Q3",
      "question": "Should company names in the output be normalized?",
      "why": "Cosmetic; the CRM match uses the domain, not the name.",
      "default": "Use Clay's normalized company name",
      "source": "auto",
      "priority": "P2",
      "status": "assumed",
      "unknowns": ["U2"],
      "answer": "Use Clay's normalized company name",
      "answeredBy": "default"
    }
  ]
}
```
A new human question has `"status": "open"` and no answer; only the person answers it. Auto questions must be answered or assumed. Ids are `Q1`, `Q2`, and so on, unique. `unknowns` is optional on a question that settles no Decompose unknown.
If nothing truly blocks the plan, write zero open human questions. That's a good outcome.
