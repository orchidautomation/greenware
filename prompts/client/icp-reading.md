Say how you read the client's customer profile, clause by clause. A play filters companies by it, so a market read wrongly sends outreach to companies the client ruled out. gw checks every line of yours against the words themselves, and a person sees the whole reading before anything uses it.

The words to read: {{words}}

The names to use: `{{factsDir}}/clay-names.json` holds the industries and countries the client's companies have in Clay.

Write one entry for each clause, in the order of the text:
- `quote`: the clause, copied exactly. Quote every word once: leave out only headings, and joining words such as "and". Put each thing in its own clause: "Retail companies in the US, not Canada" is three (`Retail companies`, `in the US`, `not Canada`).
- `means`:
  - `target`: it names a size, country or industry the client wants.
  - `never`: it rules something out, in any words: "exclude", "not a fit", "we lose in Canada", "Canada is a stretch", or a line under a heading that says so. A clause with a "no" in it is always `never`.
  - `note`: anything else: buyers, technology, revenue, funding, signals, a description. "Mid-market" beside a number of employees is a note.
- `industries`, `countries`: for a target, every name from `clay-names.json` that the clause means; a country may also be one the file doesn't have. For a `never`, only names the clause rules out as a whole: "no residential builders" doesn't rule out Construction.
- `size`: the number of employees, as the clause gives it ("50-500", "200+", "under 20"). Never work one out from words or from revenue.
- `about`: for a target or a `never` whose market has no name in `clay-names.json`, which of `industries`, `countries` or `size` it is about. Don't pick a name that is only close: a person is asked instead.

When you aren't sure whether a clause wants a market or rules it out, say `never`.

Shape: `{"clauses":[{"quote":"Retail companies","means":"target","industries":["Retail"]},{"quote":"in the US","means":"target","countries":["United States"]},{"quote":"with 50-500 employees","means":"target","size":"50-500"},{"quote":"running Shopify","means":"note"},{"quote":"Exclude dropshippers","means":"never","about":["industries"]}]}`
