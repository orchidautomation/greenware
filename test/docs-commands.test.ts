/**
 * Every `gw …` command a page shows must be one this gw takes. test/cli-docs.test.ts checks that the reference
 * documents every flag; this checks the other direction, everywhere: each command in the README, the docs, the plugin
 * skills and the examples goes through the CLI's own parser (src/cli/args.ts), and an unknown command, an unknown flag
 * or, in a block people copy, an extra argument fails. The walkthrough tests then run some of those blocks.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parseCommand, SUBCOMMANDS, UsageError } from "../src/cli/args.ts";
import { commandNames } from "../src/cli/help.ts";

const ROOT = join(import.meta.dir, "..");
const HELP = readFileSync(join(import.meta.dir, "..", "src", "cli", "main.ts"), "utf8").match(/const HELP = `([\s\S]*?)`;/)![1]!;
/** Dispatched before the parser, so SPECS has no entry: their arguments are free (`clay` passes them to Clay). */
const PRE_PARSE = ["help", "clay", "clay-read"];
const COMMANDS = new Set([...commandNames(HELP), ...PRE_PARSE]);

/** Written out in full, two folders deep, so scripts/ci/select-tests.ts runs this test when any of them changes. */
const FILES = [
  join(import.meta.dir, "..", "README.md"),
  join(import.meta.dir, "..", "docs", "index.mdx"),
  join(import.meta.dir, "..", "docs", "install.mdx"),
  join(import.meta.dir, "..", "docs", "concepts.mdx"),
  join(import.meta.dir, "..", "docs", "background"),
  join(import.meta.dir, "..", "docs", "cookbook"),
  join(import.meta.dir, "..", "docs", "guides"),
  join(import.meta.dir, "..", "docs", "reference"),
  join(import.meta.dir, "..", "claude-plugin", "skills"),
  join(import.meta.dir, "..", "examples", "README.md"),
  join(import.meta.dir, "..", "examples", "automation"),
  join(import.meta.dir, "..", "examples", "claude-code"),
  join(import.meta.dir, "..", "examples", "client"),
  join(import.meta.dir, "..", "examples", "factory"),
  join(import.meta.dir, "..", "examples", "herdr"),
  join(import.meta.dir, "..", "examples", "ideas"),
].flatMap(walk);

function walk(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).sort().flatMap((n) => walk(join(path, n))).filter((f) => /\.(mdx?|sh|ya?ml|txt|toml)$/.test(f));
}

/**
 * `shell`: something people copy and run. `output`: what a command prints, or prose around one, where a sentence like
 * "gw now uses it" is not a command. `inline`: one backticked span.
 */
type Kind = "shell" | "output" | "inline";
interface Chunk { text: string; line: number; kind: Kind }
interface Found { line: number; words: string[]; kind: Kind; /** gw is the command here, not a word in a sentence. */ certain: boolean }

/** A Markdown page's fenced blocks and backticked spans. */
function chunks(markdown: string): Chunk[] {
  const out: Chunk[] = [];
  let prose = "";
  let fence: { mark: string; kind: Kind; line: number; body: string[] } | null = null;
  markdown.split("\n").forEach((text, i) => {
    const mark = /^\s*(?:>\s*)?(`{3,}|~{3,})\s*([\w-]*)/.exec(text);
    if (fence) {
      if (mark && !mark[2] && mark[1]!.startsWith(fence.mark)) {
        out.push({ text: fence.body.join("\n"), line: fence.line, kind: fence.kind });
        fence = null;
      } else fence.body.push(text);
      prose += "\n";
    } else if (mark) {
      fence = { mark: mark[1]!, kind: /^(ba|z)?sh$|^shell$|^ya?ml$/.test(mark[2]!) ? "shell" : "output", line: i + 2, body: [] };
      prose += "\n";
    } else prose += `${text}\n`;
  });
  for (const m of prose.matchAll(/(?<!`)(`{1,2})(?!`)(.+?)(?<!`)\1(?!`)/g)) {
    // A typo shown as a typo (`gw stauts` → "Did you mean …?") is deliberately not a command.
    if (prose.slice(m.index + m[0].length).startsWith(" →")) continue;
    out.push({ text: m[2]!.trim(), line: prose.slice(0, m.index).split("\n").length, kind: "inline" });
  }
  return out;
}

/** The words of the command that starts at `at`: up to an unquoted separator, comment or line end. `\` joins lines. */
function commandWords(text: string, at: number, kind: Kind): string[] {
  const words: string[] = [];
  let cur: string | null = null;
  let i = at;
  const end = () => {
    if (cur !== null) words.push(cur);
    cur = null;
  };
  for (; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && text[i + 1] === "\n") {
      end();
      i++;
    } else if (ch === "\\" && text[i + 1] === "'") {
      cur = (cur ?? "") + "'"; // the apostrophe in 'don'\\''t'
      i++;
    } else if (ch === '"' || (ch === "'" && (cur === null || kind === "shell"))) {
      const close = text.indexOf(ch, i + 1);
      if (close < 0) break; // it closes a string the command sits in: sh -c 'gw run'
      cur = (cur ?? "") + text.slice(i + 1, close);
      i = close;
    } else if (ch === "<") {
      const placeholder = /^<[^<>\n]+>/.exec(text.slice(i));
      if (!placeholder) break;
      cur = (cur ?? "") + placeholder[0];
      i += placeholder[0].length - 1;
    } else if (ch === "\n" || ch === "`" || ch === ")" || ch === ";" || ch === "&" || ch === "|" || ch === ">" || (ch === "#" && cur === null)) {
      // `A|B` and `[--no-run | --detach]` list choices; anything else ends the command.
      const before = text.slice(at, i);
      const choice = ch === "|" && text[i + 1] !== "|" && (/[\w>\]]$/.test(before) && /^[\w<[-]/.test(text.slice(i + 1)) || before.split("[").length > before.split("]").length);
      if (!choice) {
        if (ch === ">" && cur !== null && /^\d$/.test(cur)) cur = null; // 2>file
        break;
      }
      cur = (cur ?? "") + ch;
    } else if (/\s/.test(ch)) {
      end();
      if (/^\s\(?gw /.test(text.slice(i, i + 5))) break; // "gw client pin acme (or gw client add …)": the next command
    } else cur = (cur ?? "") + ch;
  }
  end();
  return words;
}

const GW = /(?<![\w.\-/~])(?:[$~]?[\w$./{}-]*\/bin\/)?gw[ \t]+(?=[a-z<-])/g;
/** What may stand between a separator and `gw` with gw still the command: a prompt, variables, shell keywords. */
const LEAD = /^\s*(?:(?:\$|next:|→|or|do|then|else|time|!|\{|run:|-)\s+)*(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)*$/;

function commands({ text, line, kind }: Chunk): Found[] {
  const out: Found[] = [];
  for (const m of text.matchAll(GW)) {
    const lead = text.slice(0, m.index).split(/\n|;|&&|\|\|?|\(|`/).at(-1)!;
    const printed = /(?:^|\s)(?:\$|→|next:)\s+$/.test(lead);
    const comment = kind === "shell" && /(?:^|\s)#/.test(text.slice(text.lastIndexOf("\n", m.index) + 1, m.index));
    out.push({
      line: line + text.slice(0, m.index).split("\n").length - 1,
      words: commandWords(text, m.index + m[0].length, kind),
      kind: comment ? "output" : kind,
      certain: LEAD.test(lead) && !comment && (kind !== "output" || printed),
    });
  }
  return out;
}

/** What gw would refuse about a command, or null. */
function problem({ words, kind, certain }: Found): string | null {
  const [cmd = "", ...rest] = words.map((w) => (/[.,:]$/.test(w) && !/\.\.\.$/.test(w) ? w.slice(0, -1) : w));
  if (!/^[a-z][a-z-]*$/.test(cmd)) return null; // gw --version, gw <command>
  if (!COMMANDS.has(cmd)) return certain ? `gw ${cmd}: unknown command` : null;
  if (PRE_PARSE.includes(cmd)) return null;
  // `gw client` alone names the family; `gw client standards|decisions` is two commands with one spelling.
  if (SUBCOMMANDS.includes(cmd) && (!rest[0] || !/^[a-z][a-z|-]*$/.test(rest[0]))) return null;
  const alternatives = SUBCOMMANDS.includes(cmd) ? rest[0]!.split("|") : [null];
  for (const sub of alternatives) {
    let argv = sub === null ? rest : [sub, ...rest.slice(1)];
    if (argv.includes("--help") || argv.includes("-h")) continue;
    if (cmd === "action" && argv.includes("--")) argv = argv.slice(0, argv.indexOf("--"));
    // Reference notation (`[--json]`, `[--no-run | --detach]`, `…`): the parser gets its flags without the brackets.
    const notation = argv.some((w) => /^\[|\]$|…$|^\.\.\.$|\|--?[a-z]/.test(w));
    if (notation) argv = argv.flatMap((w) => w.split(/[[\]]|\|(?=-)/)).filter((w) => w && !/^(\||…|\.+)$/.test(w));
    try {
      parseCommand(cmd, argv, (s) => new UsageError(`unknown subcommand ${s}`));
    } catch (e) {
      if (!(e instanceof UsageError)) throw e;
      const what = e.message;
      // A page may name a flag without its value, or a family of commands; it may not name what doesn't exist.
      if (/^unknown (?:flag|subcommand)/.test(what) && (certain || kind !== "output" || /^unknown flag/.test(what))) return `gw ${[cmd, sub].filter(Boolean).join(" ")}: ${what.replace(/ (?:for gw .*|\(.*)$/, "")}`;
      if (/^unexpected argument/.test(what) && kind === "shell" && certain && !notation) return `gw ${[cmd, sub].filter(Boolean).join(" ")}: ${what.replace(/ for gw .*$/, "")}`;
    }
  }
  return null;
}

function violations(name: string, text: string): { at: string; problem: string }[] {
  const parts: Chunk[] = /\.mdx?$/.test(name) ? chunks(text) : [{ text, line: 1, kind: /\.(sh|ya?ml|txt)$/.test(name) ? "shell" : "output" }];
  return parts.flatMap(commands).flatMap((c) => {
    const p = problem(c);
    return p ? [{ at: `${name}:${c.line}`, problem: p }] : [];
  });
}

test("every gw command in the README, docs, plugin skills and examples is one this gw takes", () => {
  const found = FILES.flatMap((f) => violations(relative(ROOT, f), readFileSync(f, "utf8")));
  expect(found.map((v) => `${v.at} ${v.problem}`)).toEqual([]);
});

/**
 * Where a person's words stand in a command: double quotes there let the shell change them ("over $50M" is saved as
 * "over 0M") and run what is in backticks (ORCHID-764). A script's own "$variable" is fine.
 */
const WORDS_IN_DOUBLE_QUOTES = [
  /--(?:comment|waive-gold|accept-unverified|accept-failed|waive-field-budget|reason|rule|note|value|name|golden)[ =]"(?!\$[\w{(])/,
  /\bgw (?:idea|client add) (?:[^\s"'`]+ )*"(?!\$[\w{(])/,
  /\bgw answer \S+ (?:Q\w+|Q?<[^>]*>|reading) (?:-- )?"(?!\$[\w{(])/,
  /\bgw client decide \S+ (?:[\w.-]|<[^>]*>)+ "(?!\$[\w{(])/,
];

/** The commands a page gives someone to type. What gw itself printed is quoted as it printed it. */
function doubleQuoted(name: string, text: string): string[] {
  const parts: Chunk[] = /\.mdx?$/.test(name) ? chunks(text) : [{ text, line: 1, kind: "shell" }];
  return parts.flatMap(({ text, line, kind }) =>
    text.split("\n").flatMap((l, i) => {
      const typed = kind === "shell" ? !/^\s*#/.test(l) : kind === "inline" ? /^(gw |--|…)/.test(l) : /^\s*(\$|Claude:) /.test(l);
      return typed && WORDS_IN_DOUBLE_QUOTES.some((r) => r.test(l)) ? [`${name}:${line + i} ${l.trim()}`] : [];
    }),
  );
}

test("no page, skill, example, help text or agent brief puts a person's words in double quotes", () => {
  expect(FILES.flatMap((f) => doubleQuoted(relative(ROOT, f), readFileSync(f, "utf8")))).toEqual([]);
  expect(doubleQuoted("gw help", HELP)).toEqual([]);
  const brief = readFileSync(join(import.meta.dir, "..", "src", "herdr", "maestro.ts"), "utf8");
  expect(doubleQuoted("maestro.ts", brief)).toEqual([]);
});

test("every skill that passes a person's words on says how to quote them", () => {
  const skills = FILES.filter((f) => f.includes(join("claude-plugin", "skills")) && /'<(their|the user|the ask|value|reason)/.test(readFileSync(f, "utf8")));
  expect(skills.length).toBeGreaterThan(5);
  for (const f of skills) expect(readFileSync(f, "utf8"), f).toContain("in single quotes, with an apostrophe written as `'\\''`");
});

test("the quoting check finds double quotes in a block, a span and a transcript, and leaves printed output and variables", () => {
  const found = (body: string) => doubleQuoted("page.md", body).length;
  expect(found('`gw answer <client>/<play> Q<n> "<their words>"`')).toBe(1);
  expect(found('`gw answer acme/p1 reading "a segment"`, `--waive-gold "<reason>"`, `gw idea acme "over $50M"`')).toBe(3);
  expect(found('```bash\ngw reject acme/p1 --gate A \\\n  --comment "over $50M"\ngw client decide acme outreach.sequencer "x"\n```')).toBe(2);
  expect(found('```txt\n$ gw answer acme/p1 Q1 "x"\nnext: gw answer acme/p1 Q2 "<your answer>"\n```')).toBe(1);
  expect(found("`gw answer acme/p1 Q1 'don'\\''t'`")).toBe(0);
  expect(found('```bash\ngw idea "$client" "$idea"\ngw client decide "$c" a.b --note "$when"\n```')).toBe(0);
});

const inMarkdown = (body: string) => violations("page.md", body).map((v) => v.problem);

test("the scan catches commands and flags gw doesn't have, in blocks, continued lines and backticks", () => {
  expect(inMarkdown("Run `gw stauts` or `gw show acme/p1 --jsn`.")).toEqual(["gw stauts: unknown command", "gw show: unknown flag --jsn"]);
  expect(inMarkdown('```bash\ncd ~/factory && gw nope\ngw client standard acme a.b \\\n  --rule "x" \\\n  --goldn "y"   # why\n```')).toEqual([
    "gw nope: unknown command",
    "gw client standard: unknown flag --goldn",
  ]);
  expect(inMarkdown("```bash\nfor r in $(gw status --jsonl); do gw retry $r; done\ngw status acme extra\n```")).toEqual(["gw status: unknown flag --jsonl", 'gw status: unexpected argument "extra"']);
  expect(inMarkdown("```txt\nnext: gw client stauts acme\n  → gw approve acme/p1 --gte A\n```")).toEqual(["gw client stauts: unknown subcommand stauts", "gw approve: unknown flag --gte"]);
  expect(inMarkdown("`gw approve <client>/<play> [--no-run | --detatch] [--json]`")).toEqual(["gw approve: unknown flag --detatch"]);
  expect(violations("crontab.txt", "0 6 * * *  GW_HOME=$HOME/factory $HOME/.local/bin/gw check --al > /dev/null").map((v) => v.problem)).toEqual(["gw check: unknown flag --al"]);
});

test("the scan leaves sentences, placeholders, quoted text and Clay's own flags alone", () => {
  expect(inMarkdown('```txt\n  gw now uses it from any folder.\nrun gw client pin acme (or gw client add acme --workspace-id <id>), then gw retry acme/p1\n```')).toEqual([]);
  expect(inMarkdown('`gw answer acme/p1 Q1 "no --outbound"`, `gw client gold <id> <name> --csv <file>|--audience <id>`, `gw client gold --audience`, `gw <command> --help`')).toEqual([]);
  expect(inMarkdown("```bash\ngw clay --client acme audiences list --filter x\ngw action acme/p1 --confirm -- signals pause td_1 --anything\ngw check --all --json > /dev/null 2>&1\n```")).toEqual([]);
  expect(inMarkdown('`gw stauts` → "Did you mean `gw status`?"')).toEqual([]);
});
