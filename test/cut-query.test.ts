/** ORCHID-763: the reader of a cut's conditions says what a plain evaluation says, and never guesses at what it can't read. */
import { expect, test } from "bun:test";
import { outcome, readCut, refusedByClay, scopes, tests } from "../src/core/cut-query.ts";

const STAGE = { entityType: "deals", id: "stage" } as const;
let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;

test("reads any nesting of and, or, not and lists the way a plain evaluation does", () => {
  const values = ["A", "B", "C"];
  const condition = (depth: number): [string, (v: string) => boolean] => {
    const r = rnd();
    if (!depth || r < 0.35) {
      const some = values.filter(() => rnd() < 0.5);
      const no = rnd() < 0.5;
      if (some.length > 1) return [`${no ? pick(["stage not_in", "not stage in", "stage not in"]) : "stage in"} (${some.map((x) => `"${x}"`).join(", ")})`, (v) => some.includes(v) !== no];
      const one = some[0] ?? "A";
      return [`stage ${no ? "!=" : "="} '${one}'`, (v) => (v === one) !== no];
    }
    const [a, f] = condition(depth - 1);
    if (r < 0.5) return [`not (${a})`, (v) => !f(v)];
    const [b, g] = condition(depth - 1);
    return r < 0.75 ? [`(${a}) and (${b})`, (v) => f(v) && g(v)] : [`(${a}) or (${b})`, (v) => f(v) || g(v)];
  };
  for (let i = 0; i < 3000; i++) {
    const [text, holds] = condition(3);
    const deal = scopes(readCut(`count from companies where size > 5 and opportunities.exists(${text})`)!)[1]!;
    for (const v of values) expect([text, v, outcome(deal.of, deal.entity, STAGE, v)]).toEqual([text, v, { t: holds(v), f: !holds(v) }]);
  }
});

test("a query with a `not` after a field is one Clay refuses, and it is told how to write it", () => {
  for (const [where, ...said] of [
    ['industry not in ("a", "b")', "Write industry not_in (…), or not (industry in (…))"],
    ['size > 5 and (account.status NOT IN ("a"))', "Write account.status not_in (…), or not (account.status in (…))"],
    ['opportunities.exists(stage not in ("a") and type not in ("b"))', "Write stage not_in (…)", "Write type not_in (…)"],
    ['"industry" not in ("x")', "Write industry not_in (…), or not (industry in (…))"],
    ['title not contains "CEO"', "not (title contains …)"],
    ...['industry not_in ("a")', 'not industry in ("a")', 'not (industry in ("a"))', "not opportunities.exists(is_won = true) and not in_scope = true", 'name = "x not in y"', "industry is not null", 'a = "1" or not b in ("2")', 'name = "unclosed'].map((x): [string] => [x]),
  ] as Array<[string, ...string[]]>) {
    const found = refusedByClay(`count from companies where ${where}`);
    expect([where, found]).toEqual([where, said.map((x) => expect.stringContaining(x))]);
  }
});

test("any text at all is read or left unread, never an error", () => {
  const words = ["count", "from", "people", "where", "and", "or", "not", "in", "(", ")", '"A"', '"', "stage", "account.stage", "opportunities.exists(", "=", "!=", "is", "null", "not_in", "is_null", "is_not_null", "true", ">", "5", "between", "today()", "-", ",", "limit", "order", "by", "\n", "é", "`"];
  for (let i = 0; i < 5000; i++) {
    const cut = readCut(Array.from({ length: 1 + Math.floor(rnd() * 20) }, () => pick(words)).join(" "));
    for (const s of cut ? scopes(cut) : []) { tests(s.of); outcome(s.of, s.entity, STAGE, "A", true); }
  }
  expect(readCut('count from people where stage = "A')).toBeNull();
});
