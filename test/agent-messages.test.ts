/**
 * What Greenware tells a stage's agent to do, the agent can do. Its tools are Read, Write, Edit, Glob, Grep and `gw clay`
 * (STAGE_ALLOWED_TOOLS): no delete, no rename, no other command. An error that asks for one fails every retry the same
 * way (ORCHID-739). A text search over the source, so it catches the plain cases and not every wording.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { STAGE_ALLOWED_TOOLS } from "../src/runner/headless.ts";

const SRC = join(import.meta.dir, "../src");
/** Every string and template in a source file that has the words anywhere. */
function texts(path: string, wanted: RegExp): string[] {
  const out: string[] = [];
  const walk = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) out.push(n.getText());
    ts.forEachChild(n, walk);
  };
  // Parsing is the slow part, and most files hold no such words at all.
  const source = readFileSync(join(SRC, path), "utf8");
  if (wanted.test(source)) walk(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true));
  return out;
}
const TAKES_A_FILE_AWAY = /\b(?:delete|remove|rename|move|erase|empty|clear)\s+(?:the\s+|your\s+|its\s+|that\s+)?(?:file\b|folder\b|[\w./${}-]*\.(?:md|json|jsonl|csv|js|ts)\b)/i;
const ANOTHER_COMMAND = /\bgw (?!clay\b)[a-z]+|`clay /;

test("a stage's agent still has no tool that deletes a file or runs another command", () => {
  expect([...STAGE_ALLOWED_TOOLS].sort()).toEqual(["Bash(gw clay *)", "Bash(gw clay:*)", "Edit", "Glob", "Grep", "Read", "Write"]);
});

test("no message asks an agent to take a file away", () => {
  // Only a person reads these.
  const person = ["fields.yaml can't be read"];
  const files = ["core", "clay"].flatMap((d) => readdirSync(join(SRC, d)).filter((f) => f.endsWith(".ts")).map((f) => `${d}/${f}`));
  const found = files.flatMap((f) => texts(f, TAKES_A_FILE_AWAY).filter((x) => TAKES_A_FILE_AWAY.test(x) && !person.some((p) => x.includes(p))).map((x) => `${f}: ${x}`));
  expect(found).toEqual([]);
  expect("Move the question into decisions and delete the file").toMatch(TAKES_A_FILE_AWAY);
  expect("or delete golive.md when nothing changes").toMatch(TAKES_A_FILE_AWAY);
});

test("a check on an agent's files names a command it can't run only as something a person does", () => {
  const checks = ["validate", "artifacts", "open-settings", "test-rows", "audience-resolution", "contract-plan", "plan-graph", "made-guard", "draft-reach", "gate-decisions"].map((f) => `core/${f}.ts`);
  // Neither is an instruction to run one: where a factory list comes from, and what the handoff must print.
  const quoted = ["(origin list, from gw client suppression:", "must give table destination"];
  const found = checks.flatMap((f) => texts(f, ANOTHER_COMMAND).filter((x) => ANOTHER_COMMAND.test(x) && !/\bperson\b/.test(x) && !quoted.some((q) => x.includes(q))).map((x) => `${f}: ${x}`));
  expect(found).toEqual([]);
});
