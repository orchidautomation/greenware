/** ORCHID-763: the reader of a cut's conditions says what a plain evaluation says, and never guesses at what it can't read. */
import { expect, test } from "bun:test";
import { outcome, readCut, scopes, tests } from "../src/core/cut-query.ts";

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
      if (some.length > 1) return [`stage ${no ? "not in" : "in"} (${some.map((x) => `"${x}"`).join(", ")})`, (v) => some.includes(v) !== no];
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

test("any text at all is read or left unread, never an error", () => {
  const words = ["count", "from", "people", "where", "and", "or", "not", "in", "(", ")", '"A"', '"', "stage", "account.stage", "opportunities.exists(", "=", "!=", "is", "null", "true", ">", "5", "between", "today()", "-", ",", "limit", "order", "by", "\n", "é", "`"];
  for (let i = 0; i < 5000; i++) {
    const cut = readCut(Array.from({ length: 1 + Math.floor(rnd() * 20) }, () => pick(words)).join(" "));
    for (const s of cut ? scopes(cut) : []) { tests(s.of); outcome(s.of, s.entity, STAGE, "A", true); }
  }
  expect(readCut('count from people where stage = "A')).toBeNull();
});
