/**
 * Every command gw prints as a next step works when it is pasted (ORCHID-759).
 *
 * This reads gw's own source for the text it prints: each string that is a `gw …` command (a `next`, `command` or
 * `fix`, an argument of nextLine, a returned suggestion) and each one quoted in backticks inside a sentence. Every
 * variant of it is split the way a shell would and parsed with gw's own argument parser. So a suggestion with a flag
 * that doesn't exist, prose after the command, or an unquoted `|` fails here, wherever it is added.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import ts from "typescript";
import { type Parsed, parseCommand, SPECS, SUBCOMMANDS, UsageError } from "../src/cli/args.ts";
import { canFollow } from "../src/core/comments.ts";

const ROOT = join(import.meta.dir, "..");

/** Commands that hand their arguments on, or take none worth parsing: they have no flag spec. */
const NO_SPEC = new Set(["clay", "clay-read", "help", "--help"]);
const COMMANDS = new Set([...Object.keys(SPECS).map((k) => k.split(" ")[0]!), ...NO_SPEC]);

/** Text that starts with "gw <command>" and is a sentence, not a suggestion, where its place in the code doesn't say so. */
const PROSE = [
  "gw retry reads the workflow before publishing again",
  // Continued by the sentence around them: "Run gw retry x/y --from build for a fresh loop budget, and …".
  "gw retry 1/1 to run 1 again",
  "gw retry 1/1 --from build for a fresh loop budget",
  "gw received 1", // a signal, in the reason a run stopped
  "gw couldn't match this step to the plan", // a planned step without a sentence, at Gate B
  "gw published nothing now", // what Publish says beside a live version it did not make
  "gw check, 1", // a table heading
  "gw bench: replayed play without holdouts",
  "gw test-data add --signal-event", // names the flag, in a stage prompt
  // Sentences about what gw read in a client's stated profile.
  "gw can't",
  "gw couldn't tell",
  "gw couldn't read the draft",
  "gw doesn't know",
  "gw published nothing now",
  "gw reads no size",
];

// ---- What the source prints ----

interface Suggestion {
  at: string;
  text: string;
}

const files = [...new Glob("src/**/*.{ts,tsx}").scanSync(ROOT)].filter((p) => !/src\/clay\/twin/.test(p)).sort();
const sources = files.map((p) => ts.createSourceFile(p, readFileSync(join(ROOT, p), "utf8"), ts.ScriptTarget.Latest, true));

/** Functions by name, for a suggestion built with a helper (`acceptFlags(…)`). */
const helpers = new Map<string, ts.FunctionDeclaration>();
for (const sf of sources) for (const s of sf.statements) if (ts.isFunctionDeclaration(s) && s.name) helpers.set(s.name.text, s);

/** What stands for a value only known at run time. A number, so it also passes where a flag takes one. */
const VALUE = "1";
const MAX_VARIANTS = 256;

const product = (a: string[], b: string[]) => [...new Set(a.flatMap((x) => b.map((y) => x + y)))].slice(0, MAX_VARIANTS);

/** The nearest `const name = …` a use can see. */
function initializer(use: ts.Identifier): ts.Expression | undefined {
  for (let scope: ts.Node | undefined = use.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isCaseClause(scope)) continue;
    for (const s of scope.statements) {
      if (!ts.isVariableStatement(s)) continue;
      const d = s.declarationList.declarations.find((x) => ts.isIdentifier(x.name) && x.name.text === use.text);
      if (d) return d.initializer;
    }
  }
  return undefined;
}

/** Every text an expression can be, as far as the source says; VALUE for the rest. */
function variants(e: ts.Expression, depth = 0): string[] {
  if (depth > 8) return [VALUE];
  const go = (x: ts.Expression) => variants(x, depth + 1);
  if (ts.isStringLiteralLike(e)) return [e.text];
  if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) return go(e.expression);
  if (ts.isTemplateExpression(e)) return e.templateSpans.reduce((acc, s) => product(product(acc, go(s.expression)), [s.literal.text]), [e.head.text]);
  if (ts.isConditionalExpression(e)) return [...new Set([...go(e.whenTrue), ...go(e.whenFalse)])];
  if (ts.isBinaryExpression(e)) {
    const op = e.operatorToken.kind;
    if (op === ts.SyntaxKind.PlusToken) return product(go(e.left), go(e.right));
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) return [...new Set([...go(e.left), ...go(e.right)])];
    return [VALUE];
  }
  if (ts.isIdentifier(e)) {
    const init = initializer(e);
    return init ? go(init) : [VALUE];
  }
  if (ts.isCallExpression(e)) {
    // `xs.map((x) => ` --flag ${x}`).join("")`: none of them, or one.
    if (ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "join") {
      const map = e.expression.expression;
      // `[a ? "--one" : null, b ? "--two" : null].filter(Boolean).join(" ")`: each, and all of them.
      const list = ts.isIdentifier(map) ? initializer(map) : map;
      const array = list && ts.isCallExpression(list) && ts.isPropertyAccessExpression(list.expression) && list.expression.name.text === "filter" ? list.expression.expression : list;
      if (array && ts.isArrayLiteralExpression(array)) {
        const each = array.elements.map((x) => go(x).filter((v) => v !== VALUE));
        const all = each.reduce((acc, x) => (x.length ? product(acc.map((a) => (a ? `${a} ` : a)), x) : acc), [""]);
        return [...new Set([...each.flat(), ...all])];
      }
      const fn = ts.isCallExpression(map) && ts.isPropertyAccessExpression(map.expression) && map.expression.name.text === "map" ? map.arguments[0] : undefined;
      if (fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return ["", ...go(fn.body)];
    }
    const fn = ts.isIdentifier(e.expression) ? helpers.get(e.expression.text) : undefined;
    const last = fn?.body?.statements.at(-1);
    if (last && ts.isReturnStatement(last) && last.expression && (ts.isTemplateExpression(last.expression) || ts.isConditionalExpression(last.expression))) return go(last.expression);
  }
  return [VALUE];
}

/** Places whose text is a message about a command, not one to run: errors, stderr sentences, comparisons, styled titles. */
function isMessage(e: ts.Node): boolean {
  const p = e.parent;
  if (ts.isNewExpression(p)) return true;
  if (ts.isPropertyAssignment(p)) return ["message", "by", "acceptUnverified"].includes(p.name.getText());
  if (ts.isCallExpression(p)) return /^console\.(error|log)$|^(bold|yellow|note)$|\.(startsWith|includes)$/.test(p.expression.getText());
  return ts.isConditionalExpression(p) || ts.isBinaryExpression(p) || ts.isParenthesizedExpression(p) ? isMessage(p) : false;
}

function suggestions(): Suggestion[] {
  const out = new Map<string, Suggestion>();
  const add = (sf: ts.SourceFile, n: ts.Node, text: string) => {
    if (!out.has(text)) out.set(text, { at: `${sf.fileName}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`, text });
  };
  for (const sf of sources) {
    const visit = (n: ts.Node, inside: boolean): void => {
      const text = ts.isStringLiteralLike(n) || ts.isTemplateExpression(n) || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken);
      if (text && !inside) {
        for (const v of variants(n as ts.Expression)) {
          const word = v.match(/^gw ([a-z-]+)/)?.[1];
          if (word && !isMessage(n)) add(sf, n, v);
          // A flag list in a sentence ("`gw approve --a/--b`") names flags; a command to paste has none of those.
          if (!word || isMessage(n)) for (const m of v.matchAll(/`(gw [a-z][^`\n]*)`/g)) add(sf, n, m[1]!);
        }
      }
      ts.forEachChild(n, (c) => visit(c, inside || (text && !ts.isTemplateSpan(c) && ts.isBinaryExpression(n))));
    };
    visit(sf, false);
  }
  return [...out.values()].filter((s) => !PROSE.some((p) => s.text.startsWith(p)));
}

// ---- What a shell and gw make of it ----

/** The commands in a pasted line, each as its arguments. Throws on what a shell would do something else with. */
function shell(line: string): string[][] {
  const commands: string[][] = [[]];
  let word: string | null = null;
  const end = () => {
    if (word !== null) commands.at(-1)!.push(word);
    word = null;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "#" && word === null) break;
    if (/\s/.test(c)) end();
    else if (c === "'" || c === '"') {
      const from = i + 1;
      word ??= "";
      for (i++; line[i] !== c; i++) {
        if (i >= line.length) throw new Error(`a ${c} that never closes`);
        if (c === '"' && /[`$]/.test(line[i]!)) throw new Error("something the shell expands inside double quotes");
        if (c === '"' && line[i] === "\\") i++;
      }
      word += line.slice(from, i);
    } else if (c === "<") {
      // `<name>` is a blank the person fills in. One with a space in it becomes two arguments once filled in.
      const blank = line.slice(i).match(/^<[^\s<>]+>/)?.[0];
      if (!blank) throw new Error(`an unquoted "<"`);
      word = (word ?? "") + blank;
      i += blank.length - 1;
    } else if (c === ";" || line.startsWith("&&", i)) {
      end();
      commands.push([]);
      if (c === "&") i++;
    } else if (/[|&>()$`*?]/.test(c)) throw new Error(`an unquoted "${c}"`);
    else word = (word ?? "") + c;
  }
  end();
  return commands.filter((x) => x.length);
}

/** Why a suggestion fails when pasted, or null. `each` sees what gw makes of every command in it. */
function broken(text: string, each: (p: Parsed) => void = () => {}): string | null {
  try {
    for (const [program, command, ...args] of shell(text)) {
      if (program !== "gw") continue;
      if (command === undefined || !COMMANDS.has(command)) return `gw has no command "${command}"`;
      if (NO_SPEC.has(command) || args.includes("--help")) continue;
      if (SUBCOMMANDS.includes(command) && args[0] === VALUE) continue; // "gw client ${sub} …": known only at run time
      // `gw action … -- clay …` hands on what follows the `--`.
      const own = command === "action" && args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
      each(parseCommand(command, own, (sub) => new UsageError(`gw ${command} has no "${sub ?? ""}"`)));
    }
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

test("the check itself: what a shell and gw's parser accept, and what they don't", () => {
  for (const ok of [
    'gw approve acme/p --gate A --comment "ship <it>"',
    "gw doctor --fix   # installs the pinned Clay CLI (and more)",
    "gw client gold acme wins --csv <crm-export.csv>",
    "gw client precedent acme --forget a; gw client precedent acme --forget b",
    "gw clay --client acme workflows get wf_1",
  ])
    expect([ok, broken(ok)]).toEqual([ok, null]);
  for (const bad of [
    "gw doctor --fix installs the pinned Clay CLI",
    "gw doctor --fix (installs the pinned Clay CLI)",
    "gw approve acme/p --gait A",
    "gw aprove acme/p",
    "gw client lgin acme",
    "gw logs acme/p -n lots",
    "gw client resolve-call acme c1 happened|did-not-happen",
    "gw client gold acme wins --audience <audience id>",
    'gw reopen acme/p --gate A --comment "never closed',
    "gw retry acme/p, then wait",
  ])
    expect([bad, broken(bad)]).not.toEqual([bad, null]);
});

test("every command gw prints as a next step is one gw accepts as pasted", () => {
  const all = suggestions();
  // The collector still sees the source: these come from a property, a helper, a call and a sentence.
  const texts = all.map((s) => s.text);
  for (const seen of ["gw run 1/1 --detach", "gw doctor", "gw client login 1", "gw start"]) expect(texts).toContain(seen);
  expect(all.length).toBeGreaterThan(150);

  const failures = all.flatMap(({ at, text }) => {
    const why = broken(text);
    return why ? [`${at}  ${text}\n    ${why}`] : [];
  });
  expect(failures).toEqual([]);
});

test("what gw says after a command (`# why`) is on the list its parser reads, so it pastes back and is never left off", () => {
  const WITH: Record<string, [command: number, comment: number]> = { nextLine: [0, 1], nextCommand: [0, 1], commented: [0, 1], finish: [1, 3] };
  const seen: string[] = [];
  const failures: string[] = [];
  const check = (sf: ts.SourceFile, n: ts.Node, command?: ts.Expression, comment?: ts.Expression) => {
    if (!command || !comment) return;
    const at = `${sf.fileName}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
    // A comment only known at run time (the name of a readiness step) is left off when it isn't on the list.
    for (const why of variants(comment).filter((x) => x && x !== VALUE)) {
      seen.push(why);
      for (const line of variants(command)) if (!canFollow(line, why)) failures.push(`${at}  ${line}   # ${why}`);
    }
  };
  for (const sf of sources) {
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && Object.hasOwn(WITH, n.expression.text)) {
        const [command, comment] = WITH[n.expression.text]!;
        check(sf, n, n.arguments[command], n.arguments[comment]);
      }
      if (ts.isObjectLiteralExpression(n)) {
        const of = (name: string) => n.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === name)?.initializer;
        check(sf, n, of("command"), of("hint"));
      }
      // Written into the command itself, a comment would pass neither the list nor this test.
      if ((ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) && variants(n).some((v) => /^gw .* # /.test(v))) failures.push(`${sf.fileName}: ${n.getText()}`);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  expect(seen.length).toBeGreaterThan(50);
  expect(failures).toEqual([]);
});

test("a blank gw prints for a person to fill in, pasted as it is, is refused before the command does anything", () => {
  const taken: string[] = [];
  let blanks = 0;
  for (const { at, text } of suggestions()) {
    // A play that has to exist says so itself, and what follows gw clay, gw help or a -- is not gw's to read.
    const own = text.replace(/ -- .*/, "").replace(/<client>\/<play>|\/<play>/g, "");
    if (!/<[^<>]*>|…|\.\.\./.test(own) || /^gw (clay|help) /.test(own)) continue;
    blanks++;
    const why = broken(text, (p) => p.refuseBlanks());
    if (!why?.includes("must be real text")) taken.push(`${at.replace(`${ROOT}/`, "")}  ${text}    ${why}`);
  }
  expect(blanks).toBeGreaterThan(60);
  expect(taken).toEqual([]);
});
