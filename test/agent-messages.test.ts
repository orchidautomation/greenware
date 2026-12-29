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
const TAKES_A_FILE_AWAY = new RegExp(
  [
    // "delete the file", "remove the link", "move clients/acme …", "delete golive.md"
    /\b(?:delete|remove|rename|move|erase|empty|clear)\s+(?:the\s+|your\s+|its\s+|that\s+)?(?:file\b|folder\b|link\b|(?:clients|plays)\/|[\w./${}-]*\.(?:md|json|jsonl|csv|js|ts)\b)/,
    // "move it aside", "move the play aside", "move acme's plays out of the factory"
    /\b(?:move|rename)\s+(?:[\w./${}'-]+\s+){1,5}?(?:aside\b|out of (?:the factory|clients|plays)\b)/,
  ].map((x) => x.source).join("|"),
  "i",
);
/**
 * Older messages that do ask for it, by their exact words. They wait for a change of their own: reword one, and take it
 * off here. Never add to this list.
 */
const OLDER_WHOLE = ['"Restore it from git, or move it aside."', '"Restore it from git, or move the play aside."']; // the whole string, not the end of a new one
const OLDER = [
  "delete clients/${clientId}/.clay/ and clayWorkspaceId from clients/${clientId}/client.yaml",
  "restore ${path} from git, or move it aside, then run gw doctor --fix",
  "Move it aside and install the pinned CLI",
  "or move plays/${d.ref} out of plays/, then run gw doctor again",
  "or move the folder to clients/${wrong}",
  "delete clients/${id}/.clay/ and clayWorkspaceId from clients/${id}/client.yaml",
  "(delete that folder to check the Clay CLI again)",
  "Move it aside, then run gw skills link again.",
];
const ANOTHER_COMMAND = /\bgw (?!clay\b)[a-z]+|`clay /;

test("a stage's agent still has no tool that deletes a file or runs another command", () => {
  expect([...STAGE_ALLOWED_TOOLS].sort()).toEqual(["Bash(gw clay *)", "Bash(gw clay:*)", "Bash(gw validate *)", "Bash(gw validate:*)", "Edit", "Glob", "Grep", "Read", "Write"]);
});

test("no message asks an agent to take a file away", () => {
  // An agent that runs gw for a person reads what every part of it prints. Only a person reads these.
  const person = ["fields.yaml can't be read"];
  const files = ["core", "clay", "cli", "herdr", "tui"].flatMap((d) => readdirSync(join(SRC, d)).filter((f) => /\.tsx?$/.test(f)).map((f) => `${d}/${f}`));
  const all = files.flatMap((f) => texts(f, TAKES_A_FILE_AWAY).map((x) => ({ f, x })));
  // Only the exact words are let through, so anything else the same message asks for is still found.
  const rest = (x: string) => (OLDER_WHOLE.includes(x) ? "" : OLDER.reduce((text, old) => text.replaceAll(old, ""), x));
  expect(all.filter(({ x }) => TAKES_A_FILE_AWAY.test(rest(x)) && !person.some((p) => x.includes(p))).map(({ f, x }) => `${f}: ${x}`)).toEqual([]);
  expect(OLDER_WHOLE.filter((old) => !all.some(({ x }) => x === old))).toEqual([]);
  expect(OLDER.filter((old) => !all.some(({ x }) => x.includes(old)))).toEqual([]); // reworded: take it off the list
  for (const asks of ["Restore it from git, or move clients/${id} aside.", "or move the play aside", "Move it aside, and restore the file", "or remove the link and restore the file", "move the folder aside", "move clients/acme and plays/acme out of the factory yourself"]) expect(asks).toMatch(TAKES_A_FILE_AWAY);
  for (const fine of ["move the request out of this node", "The move of acme/p-01 to globex/p-01 was cut short", "Its move to globex/p-01 was cut short"]) expect(fine).not.toMatch(TAKES_A_FILE_AWAY);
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
