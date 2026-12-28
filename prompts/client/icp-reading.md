Say how you read the client's customer profile. A play filters companies by it, so a market read wrongly sends outreach to companies the client ruled out, and an example read as a limit hides every other customer from every play. gw checks your reading against the words, and a person compares every line of it with the client's own before anything uses it.

The words to read: {{words}}

The names to use: `{{factsDir}}/clay-names.json` holds the industries and countries the client's companies have in Clay.

Write one entry for each thing the client wants or rules out:
- `quote`: the words that say it, copied exactly from one line. Quote each kind (industry, country, size) by itself, and no word twice: "Retail companies in the US, not Canada" is three (`Retail companies`, `in the US`, `not Canada`). A list of one kind is one quote with every name it means: "Retail and software companies in the US or Canada" is two (`Retail and software companies`, `in the US or Canada`).
- `means`:
  - `target`: it names a size, country or industry the client wants.
  - `never`: it rules something out or puts it off, in any words or signs: "exclude", "not a fit", "none", "we lose in Canada", "Canada is a stretch", "maybe later", ❌, a line struck through.
- `industries`, `countries`: for a target, every name from `clay-names.json` that the quote means; a country may also be one the file doesn't have. For a `never`, only names it rules out as a whole: "no residential builders" doesn't rule out Construction.
- `size`: the number of employees, as the quote gives it ("50-500", "200+", "under 20"). Never work one out from words or from revenue.
- `about`: when the market has no name in `clay-names.json`, which of `industries`, `countries` or `size` it is about. Don't pick a name that is only close: a person is asked instead.

An example is no limit. "Strong fits include music companies, revenue teams and firms that run events" names some of who buys, and rules nobody out:
- gw takes a limit only from a sentence it understands whole. When one item of a list has no name in `clay-names.json`, or says something no size, country or industry can, none of that sentence is a limit, and a person is asked about all of it. That is the right outcome: never leave an item out, or stretch a name over it, to get the rest through.
- In such a list, quote each item by itself, the ones without a name too, as a `target` with `about`. Never quote the words that make it an example ("include", "such as", "like", "e.g.", "especially") as part of a target.

gw makes one filter of all your targets, so they have to describe one group of companies. "Retail companies and companies in the US", or a list of segments that each have their own industry, country or size, is more than one. Quote what each says all the same, and never leave one out to make the rest fit. gw takes your targets for one group only when it can see that they are: no kind is quoted twice, and either one phrase ties them with "in" or "with" ("retail companies in the US with 50-500 employees") or each kind stands under a label that is its name and nothing else ("Industry", "Country"), with nothing else said beside them. A comma, a slash or "or" between two kinds may start another group. Otherwise it asks the person about all of it. So when a list of one kind runs over several lines, quote each line: the person is asked, and that is right.

A US state is no country. Quote it as a `target` with `about: ["countries"]` and no `countries`, "Georgia" too unless the client's words say it is the country.

Before you write a target, read its whole line, the headings and bullets above it, the lines nested under it and the lines after it:
- Account for every "no" and every word or sign of doubt with a `never` that quotes it, even one that rules out no market ("They have no in-house IT team"). A target is refused while one near it isn't accounted for.
- When a "no" stands apart from what it is about ("We don't sell to these.", "Avoid" at the head of a column, 👎), quote the "no" and give the `industries`, `countries` or `size` it means. Those are never targets.
- Leave out everything else (buyers, technology, revenue, signals, descriptions). In a sentence of its own, gw keeps it in words. Beside a target in the same sentence, gw asks the person about the whole sentence.

When you aren't sure whether the client wants a market or rules it out, say `never`.

Shape: `{"clauses":[{"quote":"Retail companies","means":"target","industries":["Retail"]},{"quote":"in the US","means":"target","countries":["United States"]},{"quote":"with 50-500 employees","means":"target","size":"50-500"},{"quote":"Exclude dropshippers","means":"never","about":["industries"]}]}`
