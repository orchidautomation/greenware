/**
 * docs/reference/cli.mdx promises "every gw command and flag". Keep it true: every usage entry in `gw --help`
 * (the HELP text in main.ts) must have its own section in the reference (a `### gw <command>` heading, or a row
 * of the Herdr table) that names every flag the entry takes.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SPECS } from "../src/cli/args.ts";
import { DOCS_BASE, docsFor } from "../src/cli/docs-links.ts";

const ROOT = join(import.meta.dir, "..");
const HELP = readFileSync(join(ROOT, "src", "cli", "main.ts"), "utf8").match(/const HELP = `([\s\S]*?)`;/)![1]!;
const DOC = readFileSync(join(ROOT, "docs", "reference", "cli.mdx"), "utf8");
const TROUBLE = readFileSync(join(ROOT, "docs", "reference", "troubleshooting.mdx"), "utf8");

/** Each `  gw <command> …` usage entry with its continuation lines: the command words and the flags it names. */
function usage(help: string): { command: string; flags: string[] }[] {
  const out: { command: string; text: string }[] = [];
  for (const line of help.split("\n")) {
    const m = line.match(/^ {2}gw (\S.*)$/);
    if (m) {
      // The synopsis ends where the description column starts (two or more spaces).
      const [synopsis, description = ""] = m[1]!.split(/ {2,}/, 2);
      const words: string[] = [];
      for (const w of synopsis!.split(" ")) {
        if (!/^[a-z][a-z|-]*$/.test(w)) break;
        words.push(w);
      }
      out.push({ command: words.join(" "), text: `${synopsis}\n${description}` });
    } else if (out.length && /^ {6,}\S/.test(line)) out.at(-1)!.text += `\n${line}`;
  }
  return out
    .filter((e) => e.command)
    .flatMap((e) => {
      // `gw herdr inbox|gates|idea|client` is four commands with one usage line.
      const [head, last] = [e.command.split(" ").slice(0, -1), e.command.split(" ").at(-1)!];
      // A description that points at another command ("poll gw status --json") names that command's flags.
      const own = e.text.replace(/\bgw [a-z].*$/gm, "");
      const flags = [...new Set([...own.matchAll(/(?<![\w-])(--[a-z][a-z-]*|-[a-zA-Z])\b/g)].map((m) => m[1]!))];
      return last.split("|").map((w) => ({ command: [...head, w].join(" "), flags }));
    });
}

/** The reference's text for one command: its `### gw …` section, else its Herdr table row. */
function section(doc: string, command: string): string | null {
  const lines = doc.split("\n");
  const at = lines.findIndex((l) => /^### /.test(l) && l.slice(4).split(", ").includes(`gw ${command}`));
  if (at >= 0) {
    const end = lines.findIndex((l, i) => i > at && /^#{2,3} /.test(l));
    return lines.slice(at, end < 0 ? undefined : end).join("\n");
  }
  return lines.find((l) => l.startsWith(`| \`gw ${command}\``) || l.startsWith(`| \`gw ${command} `)) ?? null;
}

/** Commands and flags `gw --help` names that the reference doesn't. */
function missing(help: string, doc: string): string[] {
  const gaps: string[] = [];
  for (const { command, flags } of usage(help)) {
    const text = section(doc, command);
    if (text === null) {
      // The plugin's internal hooks get a sentence under the Herdr table, not a row.
      if (!/^herdr (view|open-pane)$/.test(command) || !doc.includes(`\`gw ${command}\``)) gaps.push(`gw ${command}: no section`);
      continue;
    }
    for (const f of flags) if (!text.includes(f)) gaps.push(`gw ${command}: ${f}`);
  }
  return [...new Set(gaps)];
}

test("every command and flag in gw --help is documented in its own section of docs/reference/cli.mdx", () => {
  expect(usage(HELP).length).toBeGreaterThan(40);
  expect(missing(HELP, DOC)).toEqual([]);
});

test("the check catches a flag or command the reference leaves out", () => {
  const help = "Usage:\n  gw logs <client>/<play> [--tail]\n  gw frobnicate [--x]\n  gw herdr view                     internal\n";
  expect(missing(help, DOC)).toEqual(["gw logs: --tail", "gw frobnicate: no section"]);
  // A flag named only in another command's section doesn't count for this one.
  expect(missing("Usage:\n  gw wait <client>/<play> [--fix]\n", DOC)).toEqual(["gw wait: --fix"]);
});

/** Each usage entry in the help text, with its continuation lines: the words a command starts with, and its text. */
function helpEntries(help: string): { words: string[]; text: string }[] {
  const out: { words: string[]; text: string }[] = [];
  for (const line of help.split("\n")) {
    const m = line.match(/^ {2}gw (\S.*)$/);
    if (m) {
      const synopsis = m[1]!.split(/ {2,}/)[0]!;
      const words: string[] = [];
      for (const w of synopsis.split(" ")) {
        if (!/^[a-z][a-z|-]*$/.test(w)) break;
        words.push(w);
      }
      out.push({ words, text: line });
    } else if (out.length && /^ {6,}\S/.test(line)) out.at(-1)!.text += `\n${line}`;
    else if (out.length && line.trim() === "") out.push({ words: [], text: "" });
  }
  return out.filter((e) => e.words.length);
}

/** The help text for a command, including its subcommand entries (`inbox` also picks up `inbox ack|snooze`). */
function helpFor(help: string, command: string): string {
  const want = command.split(" ");
  return helpEntries(help)
    .filter((e) => want.every((w, i) => e.words[i] === w || e.words[i]?.split("|").includes(w)))
    .map((e) => e.text)
    .join("\n");
}

/** The reference's sections and table rows for a command, including its subcommand headings. */
function docFor(doc: string, command: string): string {
  const want = command.split(" ");
  const lines = doc.split("\n");
  const parts: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^### (.*)$/.exec(lines[i]!);
    if (!m) continue;
    const heads = m[1]!.split(", ").map((h) => h.replace(/^gw /, "").split(" "));
    if (!heads.some((h) => want.every((w, j) => h[j] === w))) continue;
    const end = lines.findIndex((l, k) => k > i && /^#{2,3} /.test(l));
    parts.push(lines.slice(i, end < 0 ? undefined : end).join("\n"));
  }
  if (parts.length) return parts.join("\n");
  return lines.find((l) => l.startsWith(`| \`gw ${command}\``) || l.startsWith(`| \`gw ${command} `)) ?? "";
}

interface SpecLike {
  boolean?: readonly string[];
  value?: readonly string[];
  int?: readonly string[];
  repeatable?: readonly string[];
  short?: Readonly<Record<string, string>>;
}

/** Every SPECS flag the help text or reference leaves out; the spec is the source of truth. */
function undocumented(specs: Readonly<Record<string, SpecLike>>, help: string, doc: string, internal: ReadonlySet<string>): string[] {
  const gaps: string[] = [];
  for (const [command, spec] of Object.entries(specs)) {
    if (internal.has(command)) continue;
    const h = helpFor(help, command);
    const d = docFor(doc, command);
    if (!h) gaps.push(`gw ${command}: no help entry`);
    if (!d) gaps.push(`gw ${command}: no reference section`);
    const shorts = spec.short ?? {};
    const names = [...(spec.boolean ?? []), ...(spec.value ?? []), ...(spec.int ?? []), ...(spec.repeatable ?? [])];
    for (const f of names) {
      const short = Object.entries(shorts).find(([, long]) => long === f)?.[0];
      const spellings = [`--${f}`, ...(short ? [`-${short}`] : [])];
      if (h && !spellings.some((s) => h.includes(s))) gaps.push(`gw ${command}: ${spellings.join("/")} not in help`);
      if (d && !spellings.some((s) => d.includes(s))) gaps.push(`gw ${command}: ${spellings.join("/")} not in the reference`);
    }
    for (const s of Object.keys(shorts)) {
      if (h && !h.includes(`-${s}`)) gaps.push(`gw ${command}: -${s} not in help`);
      if (d && !d.includes(`-${s}`)) gaps.push(`gw ${command}: -${s} not in the reference`);
    }
  }
  return gaps;
}

/** Every command the CLI knows: the help entries, their subcommands, and the pre-parse help/clay commands. */
function knownCommands(help: string): Set<string> {
  const known = new Set<string>(["help", "clay", "clay-read"]);
  for (const e of helpEntries(help)) {
    known.add(e.words[0]!);
    known.add(e.words.join(" "));
    const last = e.words.at(-1)!;
    if (last.includes("|")) for (const w of last.split("|")) known.add([...e.words.slice(0, -1), w].join(" "));
  }
  for (const k of Object.keys(SPECS)) known.add(k);
  return known;
}

/** Backticked `gw …` commands in the troubleshooting reference that the CLI does not have. */
function badDocCommands(doc: string, known: Set<string>): string[] {
  const subcommands = ["client", "herdr", "blueprint", "todo"];
  const bad = new Set<string>();
  for (const m of doc.matchAll(/`(gw [^`]+)`/g)) {
    const body = m[1]!.slice(3).trim();
    if (/^-/.test(body)) continue; // gw --help, gw -V
    const words = body.split(/\s+/).map((w) => w.replace(/[.,:;)]+$/, ""));
    const first = words[0]!;
    if (/^[<[{]/.test(first)) continue;
    // A typo shown as a typo (`gw stauts` → "Did you mean …?") is deliberately not a command.
    if (doc.slice((m.index ?? 0) + m[0].length).startsWith(" →")) continue;
    if (!known.has(first)) {
      bad.add(`gw ${first}`);
      continue;
    }
    // A three-word command (`client audience list`) makes its first two words a known group.
    const group = (w: string) => known.has(`${first} ${w}`) || [...known].some((k) => k.startsWith(`${first} ${w} `));
    if (subcommands.includes(first) && words[1] && /^[a-z][a-z-]*$/.test(words[1]!) && !group(words[1]!)) bad.add(`gw ${first} ${words[1]}`);
  }
  return [...bad].sort();
}

/**
 * The anchor the docs site gives a heading: lowercase, punctuation removed, spaces to hyphens, underscores kept. Outside
 * code it reads `--` as a dash, which goes too, and it ends no anchor in a hyphen.
 */
function headingSlug(heading: string): string {
  const text = heading.split(/(`[^`]*`)/).map((part) => (part.startsWith("`") ? part : part.replace(/--+/g, ""))).join("");
  return text.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-").replace(/-+$/, "");
}

// Heading and id as `blume build` wrote them to dist/client/reference/troubleshooting/index.html.
test.each([
  ['"--from takes a play that waits for you to say which client it is for"', "from-takes-a-play-that-waits-for-you-to-say-which-client-it-is-for"],
  ['"--from … would undo an approved gate"', "from--would-undo-an-approved-gate"],
  ['"Nothing was approved: --… could mean a wait, a limit or a no"', "nothing-was-approved--could-mean-a-wait-a-limit-or-a-no"],
  ['"Unknown client …. Did you mean …?"', "unknown-client--did-you-mean"],
  ['"No permission to use …"', "no-permission-to-use"],
  ["`Gate B: no client standards apply — approve with --ack-no-standards`", "gate-b-no-client-standards-apply--approve-with---ack-no-standards"],
  ["`clay_version_mismatch`, or `gw doctor` says the Clay CLI must be 1.39.0", "clay_version_mismatch-or-gw-doctor-says-the-clay-cli-must-be-1390"],
])("a heading's anchor is the one the site builds: %s", (heading, id) => expect(headingSlug(heading)).toBe(id));

test("every anchor in the error docs map, and every link inside the troubleshooting page, is a heading's", () => {
  const anchors = new Set([...TROUBLE.matchAll(/^#{2,4} (.*)$/gm)].map((m) => headingSlug(m[1]!)));
  const map = readFileSync(join(ROOT, "src", "cli", "docs-links.ts"), "utf8");
  const named = [...map.matchAll(/, "([a-z0-9_-]+)"\],?$/gm), ...TROUBLE.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]!);
  expect(named.length).toBeGreaterThan(100);
  expect(named.filter((a) => !anchors.has(a))).toEqual([]);
});

test("the troubleshooting index lists every entry that names an exit code, under that code", () => {
  const index = TROUBLE.slice(TROUBLE.indexOf("## Find your message"), TROUBLE.indexOf("\n## Setup"));
  for (const [, heading, code] of TROUBLE.matchAll(/^### (.*\(exit (\d+)\).*)$/gm)) {
    expect(index.split("\n").find((l) => l.startsWith(`| \`${code}\` |`)), heading).toContain(`(#${headingSlug(heading!)})`);
  }
});

/** The plugin's internal hooks get a sentence, not a usage entry and a reference section. */
const INTERNAL_HELP = new Set(["herdr view", "herdr open-pane"]);

test("every command and flag SPECS accepts is documented in its help entry and docs/reference/cli.mdx", () => {
  expect(Object.keys(SPECS).length).toBeGreaterThan(40);
  expect(undocumented(SPECS, HELP, DOC, INTERNAL_HELP)).toEqual([]);
});

test("the SPECS check catches a flag accepted but undocumented", () => {
  const fake = { frobnicate: { boolean: ["hidden"] } };
  const help = "Usage:\n  gw frobnicate [--shown]\n";
  const doc = "### gw frobnicate\n\n```bash\ngw frobnicate [--shown]\n```\n";
  expect(undocumented(fake, help, doc, new Set())).toEqual(["gw frobnicate: --hidden not in help", "gw frobnicate: --hidden not in the reference"]);
  expect(undocumented(fake, "Usage:\n  gw frobnicate [--shown] [--hidden]\n", "### gw frobnicate\n\n```bash\ngw frobnicate [--shown] [--hidden]\n```\n", new Set())).toEqual([]);
});

test("troubleshooting names only commands the CLI has", () => {
  expect(badDocCommands(TROUBLE, knownCommands(HELP))).toEqual([]);
});

test("the troubleshooting scan catches a command that does not exist", () => {
  expect(badDocCommands("Run `gw next` and `gw client stauts`; the typo example `gw stauts` → \"Did you mean `gw status`?\"", knownCommands(HELP))).toEqual(["gw client stauts", "gw next"]);
});

test("every troubleshooting anchor the error docs map names is a real heading", () => {
  const anchors = new Set([...TROUBLE.matchAll(/^#{2,3} (.*)$/gm)].map((m) => headingSlug(m[1]!)));
  const messages = [
    "No factory yet. Run `gw start` to set one up.",
    'Unknown client "../acme": that isn\'t a valid client id. Client ids are lowercase letters, digits and dashes.',
    "factory.yaml in /tmp/factory is invalid: bad key",
    'GW_CLAY must be one of live, twin; got "twin"',
    "Clay unavailable: rate limited",
    "workspace_unpinned: only reads are allowed",
    "workspace check failed: mismatch",
    "workspace_check_unavailable",
    "Clay session expired; run gw client login acme",
    "workspace.json can't be used: hand-written key",
    "acme has no standards.proposed.json",
    "acme/p is not waiting at Gate A",
    "--from build would undo an approved gate",
    "the draft changed after Gate B",
    "the publish may have been accepted by Clay",
    "setup.json failed signature verification (edited by hand?)",
    "no build loop left",
    "attempt 2 failed with the same errors as attempt 1",
    "The contract names no pathNode for A2",
    'contract.json: A4 names pathNode "Run output: held", which no row of plan.md\'s "## Graph" table names. Give the node',
    "golive.md can't be applied as written",
    "busy",
    "Gate A needs gold data",
    "Gate A needs your yes to one more thing, so nothing was approved.",
    "Gate A needs your yes to 3 more things, so nothing was approved.",
    "a newer research proposal is waiting",
    'Nothing was approved: "yes but only US" isn\'t a plain yes, and approving starts Build right away.',
    'Nothing was approved: "1: yes, once legal signs" asks for a wait, which an approval can\'t keep, and approving starts Build right away.',
    "Gate A has decisions only you can make: the planner's questions in needs-ruling.md. Nothing was approved.",
    'Nothing was approved: "1: ?" doesn\'t say what you decide, so question 1 still needs your decision, and approving starts Build right away.',
    'Nothing was approved: --accept-unverified "once Sam is back" could mean a wait, a limit or a no, and approving publishes the draft right away.',
    'Nothing was approved or sent back: --approve covers the Plan limit line only, and "only US" isn\'t part of it.',
    'Cannot approve the plan: golive.md line 5 sets the run mode to "production" at go-live, but the live-run check asks for "live"',
    `Gate B: A2 is a holdout whose gold data was missing at Gate A, so it didn't pass.`,
    "Nothing was approved: an audience cut has become empty since you were shown the counts: source x: 0 records.",
    "Approving a gate is a person's to decide, so nothing was changed: it requires a person at the terminal.",
    "acme/p may already be published: Publish was sent to Clay.",
    "only published.json says which workflow acme/p runs, because it has no signed snapshot. Nothing was changed.",
    "published.json names wf_a, but Publish's receipt names wf_b, so Greenware can't tell which one is live.",
    "acme/p can't be resumed: acme/p: an opt-out list changed since it went live. Nothing was started",
    `"not quite right" doesn't say what to change.`,
    'The comment needs more than an acknowledgement (got "ok"): say what you decide.',
    "--waive-gold must be real text, so nothing was recorded. Replace <the user's reason> with your reason.",
    `Q1 stays open: "idk" isn't an answer, so nothing was recorded.`,
    "setup.json isn't valid JSON (cut short, or edited by hand?), so the engine ignores it and Gate A no longer counts.",
    "Verify needs an engine-signed snapshot",
    "acme/p: approvals/A.json is empty, cut short or not JSON, so Gate A counts as not approved.",
    "acme/p is running Build; reopen is for blocked, manual or stopped plays.",
    "This play is finished; to change it, start a new one: gw idea acme",
    "gw bench never touches a live Clay workspace, and this factory runs Clay live (clay: live in factory.yaml, or GW_CLAY=live).",
    'gw bench runs the measured stages with the headless or scripted runner, not "herdr": a Herdr pane waits for a person.',
    "This bench would start about 16 stage agents on your Claude login (2 plays), above the 10 that run without asking. Rerun with --yes.",
    "/tmp/f/benchmarks/x/suite.yaml doesn't match its schema (start: Invalid option). Fix it by hand.",
    'plays[0] (lookalikes): recording "builtin:nope" isn\'t bundled with Greenware.',
    'start: "build" isn\'t a stage of plays[0] (seg)\'s segment pipeline.',
    'No benchmark suite "nope": /tmp/f/benchmarks/nope/suite.yaml doesn\'t exist.',
  ];
  for (const message of messages) {
    const url = docsFor(message);
    expect(url.startsWith(`${DOCS_BASE}#`)).toBe(true);
    expect(anchors.has(url.slice(DOCS_BASE.length + 1))).toBe(true);
  }
  expect(docsFor("unknown flag --x", "usage")).toBe(`${DOCS_BASE}#a-mistyped-command-or-flag`);
  expect(docsFor(`Everything after the # would be lost, so nothing was done: "x".`, "usage")).toBe(`${DOCS_BASE}#everything-after-the--would-be-lost-so-nothing-was-done`);
  expect(anchors.has("everything-after-the--would-be-lost-so-nothing-was-done")).toBe(true);
  expect(anchors.has("a-mistyped-command-or-flag")).toBe(true);
  expect(docsFor("No gw command removes a client. Taking one out …", "usage")).toBe(`${DOCS_BASE}#no-gw-command-removes-a-client`);
  expect(anchors.has("no-gw-command-removes-a-client")).toBe(true);
  expect(docsFor("something with no entry")).toBe(DOCS_BASE);
});

// The docs site knows only these; any other component passes `blume validate` and then fails its build. A callout is `:::caution`.
test("the docs use only components the docs site has", () => {
  const pages = readdirSync(join(ROOT, "docs"), { recursive: true, encoding: "utf8" }).filter((p) => p.endsWith(".mdx"));
  const used = pages.flatMap((p) => {
    const text = readFileSync(join(ROOT, "docs", p), "utf8").replace(/^( *)(`{3,}|~{3,})[\s\S]*?^\1\2/gm, "").replace(/`[^`\n]*`/g, "");
    return [...text.matchAll(/<([A-Z][A-Za-z]*)/g)].map((m) => `${p}: ${m[1]}`);
  });
  expect(used.filter((x) => !/: (?:Card|CardGroup)$/.test(x))).toEqual([]);
  expect(pages.length).toBeGreaterThan(5);
});
