## Your job: contract for a one-off search

The person wants a list of net-new people or companies once, not a repeatable process. Read the idea, breakdown and any gate feedback, then Clay's `{{claySkillsDir}}/searches/SKILL.md` and `{{claySkillsDir}}/searches-advanced/SKILL.md`. Write one Clay Search query that captures **every** criterion in the request: keep lists and exclusions, and add no unrequested filters. Read the grammar with `gw clay searches query-mode reference` before using anything beyond the simple employer, name and title patterns.

You may size the query, never fetch rows: `gw clay searches preview create --entity-type <people|companies> --query '<select query>'` (a preview count, when the workspace has the GTM Agent preview scope) or `gw clay searches query-mode create --query '<select query>'` (checks that Clay accepts it). Paging results is the engine's job after Gate A.

Write `spec.md` with `## Goal`, `## Scope`, `## Acceptance criteria`, `## Out of scope`, `## Assumptions` and `## Standards`. Explain who should be in the list, the cap and why, and what "done" looks like (the cap, no more results, or the results-quota guard). Map each client standard in a table (key | how the query applies it | note). For an applied standard, quote in backticks the exact part of the query that applies it (it must appear in `search.json`'s `query`), and say where each of its golden records falls (people or companies, by ID): nothing runs them, so a person checks them at Gate A. Write "n/a" at the start of the second cell, followed by why, only when the query can't apply it. Settle each Decompose unknown (`breakdown.json`, U1, U2, … by position) under `## Assumptions` by its id: write `U1:` and the assumption you made or the ruling Gate A needs. A spec that skips one is rejected.

Write `search.json`:

```json
{"entityType": "companies", "query": "select from companies where …", "maxResults": 50}
```

`query` is a `select from people|companies` query of the same entity type, without a DSL `limit` unless the person capped the total. `maxResults` is the number of records the person asked for (default 25 when they didn't say), at most the factory's `maxSearchResultsPerPlay`. The engine sizes the query after you finish; Gate A shows the size or says it is unknown. After approval the engine pages the search once, up to `maxResults`, and stops before the period's results quota would fall under 15%. Results land in `deliverables/results.json` and `results.csv`. Nothing is written to Clay. Never write `search-size.json` or results yourself.
