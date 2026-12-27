import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCommand, SPECS, SUBCOMMANDS, UsageError } from "../src/cli/args.ts";

const SKILLS = join(import.meta.dir, "..", "claude-plugin", "skills");

function allowedTools(skill: string): string[] {
  const line = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8")
    .split("\n")
    .find((l) => l.startsWith("allowed-tools:"));
  return line ? line.slice("allowed-tools:".length).split(/,\s*(?=\w+(?:\(|,|$))/).map((s) => s.trim()) : [];
}

// The page a person reads before they trust a skill: each row's list, up to its first full stop, is that skill's allowed-tools.
test("the docs' table of what each skill runs without asking is each skill's own allowed-tools", () => {
  const page = readFileSync(join(SKILLS, "..", "..", "docs", "cookbook", "11-claude-code-skills.md"), "utf8");
  const rows = page.split("\n").flatMap((line) => {
    const cells = /^\| `(greenware[\w-]*)` \| .* \| ([^|]*) \|$/.exec(line);
    return cells ? [[cells[1]!, cells[2]!.split(/\. /)[0]!] as const] : [];
  });
  expect(rows.map(([skill]) => skill).sort()).toEqual(readdirSync(SKILLS).sort());
  /** The command without its flags and what may follow it: `Bash(gw inbox --client *)` is `gw inbox`. */
  const command = (x: string) => x.replace(/ (?:\*|--\w).*$/, "");
  for (const [skill, listed] of rows) {
    const named = [...listed.matchAll(/`([^`]+)`|\b(Read|Edit|Write)\b/g)].map((m) => command(m[1] ?? m[2]!));
    const allowed = allowedTools(skill).map((x) => command(/^Bash\((.*)\)$/.exec(x)?.[1] ?? x.replace(/\(.*$/, "")));
    expect([skill, [...new Set(named)].sort()]).toEqual([skill, [...new Set(allowed)].sort()]);
  }
});

test("the two skills that work on a client's CLAUDE.md say the same about editing it", () => {
  const rule = (skill: string) => /Edit `clients\/<id>\/CLAUDE\.md` only for .*? never an edit to this file\./.exec(readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8"))?.[0];
  expect(rule("greenware-client")).toBeString();
  expect(rule("greenware-guide")).toBe(rule("greenware-client")!);
});

test("no skill pre-approves a person-only confirmation: gw client login, suppression or any gw client wildcard", () => {
  for (const skill of readdirSync(SKILLS)) {
    for (const pattern of allowedTools(skill)) {
      expect(pattern, `${skill}: ${pattern}`).not.toMatch(/gw client \*|gw client login|gw client suppression|gw client pin|--yes/);
    }
  }
});

test("no skill pre-approves a gate decision, or a command that needs the user's OK first", () => {
  for (const skill of readdirSync(SKILLS)) {
    for (const pattern of allowedTools(skill)) {
      expect(pattern, `${skill}: ${pattern}`).not.toMatch(/^Bash$|Bash\(gw \*|gw (approve|reject|accept|reopen|todo|retry|run|stop|action)\b/);
    }
  }
});

test("the idea skill reads only plays and index pages unasked, and can't take every default or forget a saved answer", () => {
  const tools = allowedTools("greenware-idea");
  expect(tools.filter((x) => x.startsWith("Read"))).toEqual(["Read(//**/plays/**)", "Read(//**/index/**)"]);
  expect(tools.join(" ")).not.toMatch(/grep|Grep|Glob/);
  for (const skill of readdirSync(SKILLS)) {
    const all = allowedTools(skill).join(" ");
    expect(all, skill).not.toContain("gw client precedent *"); // --forget deletes
    expect(all, skill).not.toContain("gw answer"); // a pattern can't leave out --standing or --defaults after its `*`
  }
});

test("every skill, and the maestro, sends an answer with the print of the question it asked from (ORCHID-764)", () => {
  const texts = [...readdirSync(SKILLS).map((s) => [s, readFileSync(join(SKILLS, s, "SKILL.md"), "utf8")] as const), ["maestro", readFileSync(join(import.meta.dir, "..", "src", "herdr", "maestro.ts"), "utf8").replaceAll("\\`", "`")] as const];
  const answers = texts.flatMap(([name, text]) => [...text.matchAll(/gw answer \S+ Q(?:n|\d|<n>)[^`&]*/g)].map((m) => [name, m[0]] as const));
  expect(new Set(answers.map(([name]) => name))).toEqual(new Set(["greenware-guide", "greenware-idea", "greenware-inbox", "maestro"]));
  expect(answers.filter(([, command]) => !/--expect '?</.test(command))).toEqual([]);
});

test("the client skills keep the safe client subcommands and tell Claude to hand a workspace mismatch to the user", () => {
  for (const skill of ["greenware-client", "greenware-setup"]) {
    const tools = allowedTools(skill);
    expect(tools).toContain("Bash(gw client research *)");
    expect(tools).toContain("Bash(gw client status *)");
    const body = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8");
    expect(body).toContain("Never run `gw client login --yes`");
    expect(body).toContain("in your own terminal");
  }
});

// Every `gw …` a skill (or its docs) tells Claude to run must parse against the CLI's flag spec, so a renamed
// command or flag can't leave a skill telling Claude to run something gw refuses.
const DOCS = [join(import.meta.dir, "..", "docs", "cookbook", "11-claude-code-skills.md"), join(import.meta.dir, "..", "docs", "guides", "claude-code.mdx")];

function gwReferences(text: string): string[] {
  const refs = new Set<string>();
  for (const m of text.matchAll(/`(gw [^`]+)`/g)) for (const one of m[1]!.split(" && ")) if (one.startsWith("gw ")) refs.add(one);
  for (const m of text.matchAll(/Bash\((gw [^)]+)\)/g)) refs.add(m[1]!.replace(/ \*$/, ""));
  return [...refs];
}

/** Shell-like words; quoted text is one word, a `<placeholder>` becomes a plain value, `A|B` its first choice. */
function words(ref: string): string[] {
  return [...ref.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)]
    .map((m) => m[1] ?? m[2] ?? m[3]!)
    .slice(1)
    .map((w) => (/^<[^>]*>$/.test(w) ? "x" : w.replace(/<[^>]*>/g, "x")))
    .map((w) => (!w.startsWith("-") && w.includes("|") ? w.split("|")[0]! : w));
}

/** Why gw would refuse `ref`, or null when it parses. Prose fragments that end on a flag's name (`gw retry --from`) are fine. */
function refusal(ref: string): string | null {
  const [cmd, ...rest] = words(ref);
  if (!cmd || cmd === "clay" || cmd === "help") return null; // gw clay passes its arguments to Clay
  if (SUBCOMMANDS.includes(cmd) && (rest.length === 0 || rest[0] === "*")) return null; // the group itself: `gw client`, `gw client *`
  if (!SPECS[cmd] && !SUBCOMMANDS.includes(cmd)) return `no such command gw ${cmd}`;
  try {
    // As main does: gw action parses only the words before `--`; the rest go to Clay.
    const args = cmd === "action" && rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
    parseCommand(cmd, args, (sub) => new UsageError(`no such subcommand gw ${cmd} ${sub}`));
    return null;
  } catch (e) {
    const message = (e as Error).message;
    return / needs a value /.test(message) && rest.at(-1)?.startsWith("--") ? null : message;
  }
}

test("every gw command a skill or the skills docs names parses against the CLI's flag spec", () => {
  const files = [...readdirSync(SKILLS).map((s) => join(SKILLS, s, "SKILL.md")), ...DOCS];
  const bad: string[] = [];
  let seen = 0;
  for (const file of files) {
    for (const ref of gwReferences(readFileSync(file, "utf8"))) {
      seen++;
      const why = refusal(ref);
      if (why) bad.push(`${file}: \`${ref}\`: ${why}`);
    }
  }
  expect(seen).toBeGreaterThan(100);
  expect(bad).toEqual([]);
});

test("the reference check catches a wrong command, subcommand, flag or argument", () => {
  expect(refusal("gw wait <client>/<play> --timout 60")).toContain("unknown flag --timout");
  expect(refusal("gw aprove acme/x --gate A")).toContain("no such command");
  expect(refusal("gw client login-again acme")).toContain("no such subcommand");
  expect(refusal("gw stop <client>/<play> extra words")).toContain("unexpected argument");
  expect(refusal("gw approve <client>/<play> --gate A|B --detach")).toBeNull();
  expect(refusal("gw retry --from")).toBeNull();
  expect(refusal("gw action <client>/<play> --confirm -- signals resume <td_id>")).toBeNull();
  expect(refusal("gw action <client>/<play> --confrim -- signals resume <td_id>")).toContain("unknown flag --confrim");
  expect(refusal("gw action <client>/<play> signals resume <td_id>")).toContain("unexpected argument");
});

test("skills point at greenware-gates as a command the user types: no agent may start it", () => {
  const gates = readFileSync(join(SKILLS, "greenware-gates", "SKILL.md"), "utf8");
  expect(gates).toContain("disable-model-invocation: true");
  for (const skill of readdirSync(SKILLS).filter((s) => s !== "greenware-gates")) {
    const body = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8");
    for (const line of body.split("\n").filter((l) => l.includes("greenware-gates"))) {
      expect(line, `${skill}: ${line}`).toContain("/greenware-gates");
    }
  }
});

test("the skills docs don't claim a client wildcard the skills don't pre-approve", () => {
  for (const doc of DOCS) expect(readFileSync(doc, "utf8"), doc).not.toContain("`gw client *`");
});

function description(skill: string): string {
  const line = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8").split("\n").find((l) => l.startsWith("description:"));
  return line ? line.slice("description:".length).trim() : "";
}

test("skill descriptions stay within the Agent Skills limit", () => {
  for (const skill of readdirSync(SKILLS)) {
    const d = description(skill);
    expect(d.length, skill).toBeGreaterThan(0);
    expect(d.length, skill).toBeLessThanOrEqual(1024);
  }
});

// Users often have Clay's own skills installed too. Its workflow skills claim "build a Clay workflow" and "route
// inbound leads", and its setup skill runs a raw `clay login`; for a Greenware client both skip the factory
// (no pinned workspace, no ledger, no gates), so the Greenware descriptions say when they win.
test("the Greenware descriptions claim a client's workflows and Clay sign-in over Clay's own skills", () => {
  const idea = description("greenware-idea");
  expect(idea).toContain("instead of Clay's own workflow-building skills");
  for (const surface of ["segment", "search", "signal", "routine"]) expect(idea.toLowerCase()).toContain(surface);
  expect(description("greenware-client")).toContain("not Clay's own CLI sign-in");
  expect(description("greenware-client")).toContain("With no factory yet, use greenware-setup");
});

test("skills carry the tool permissions and Verify/Gate B wording they need", () => {
  expect(allowedTools("greenware-client")).toContain("Write");
  expect(allowedTools("greenware-inbox")).toContain("Bash(gw clay *)");
  const guide = readFileSync(join(SKILLS, "greenware-guide", "SKILL.md"), "utf8");
  expect(guide).not.toContain("approves its own test runs");
  expect(guide).toContain("gw test-data <client>/<play> run --approve <aar_id>");
});

// A play on a client without Audiences waits (status waiting_human) on a suppression list, not on answers. Routing
// it to the inbox shows answered questions; the person has to save the list at their own terminal.
test("the skills route a play waiting on a suppression list to the user's terminal, not to the inbox", () => {
  for (const skill of ["greenware", "greenware-inbox", "greenware-unblock"]) {
    const body = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8");
    expect(body, skill).toContain("`supply_list`");
    expect(body, skill).toContain("in their own terminal");
  }
  for (const skill of ["greenware-client", "greenware-guide"]) {
    const body = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8");
    expect(body, skill).toContain("gw client gold <id> <name> --csv <file>");
    expect(body, skill).toContain("gw client suppression <id> <name> --csv <file>");
  }
  // gw export reads the play's [GREENWARE] result node; a workflow that writes to Audiences has none.
  expect(readFileSync(join(SKILLS, "greenware-unblock", "SKILL.md"), "utf8")).toContain("only when they go to a `[GREENWARE] result` node");
});

// The same skill files are read by Claude Code, Codex and OpenCode, so none may assume which one its reader is.
const ASSUMES_CLAUDE = /\byou(?:'re| are)(?: running)?(?: in| inside)? Claude\b|\bas Claude Code, you\b|\bClaude can(?:'t|not)\b|\bso Claude Code asks\b|: Claude Code asks the user\b/i;

test("no skill assumes its reader is Claude Code", () => {
  for (const wrong of ["you are Claude Code, so this can't happen here", "You're running in Claude Code", "which Claude can't start on its own", "so Claude Code asks the user to allow it"]) {
    expect(wrong).toMatch(ASSUMES_CLAUDE);
  }
  for (const skill of readdirSync(SKILLS)) {
    const lines = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8").split("\n").slice(1);
    for (const line of lines) {
      expect(line, skill).not.toMatch(ASSUMES_CLAUDE);
      // The pre-approved patterns and the plugin's hooks exist only in Claude Code: text that leans on them says so.
      if (!line.startsWith("allowed-tools:") && /allowed-tools|\bhook\b/.test(line)) expect(line, skill).toContain("Claude Code");
    }
  }
  const setup = readFileSync(join(SKILLS, "greenware-setup", "SKILL.md"), "utf8");
  expect(setup.split("\n").find((l) => l.includes("**Claude Code missing:**"))).toContain("https://code.claude.com");
});

// Codex ignores `disable-model-invocation` and reads its own file instead.
test("a skill only a person may start says so to Codex too", () => {
  const personOnly = readdirSync(SKILLS).filter((s) => /^disable-model-invocation: true$/m.test(readFileSync(join(SKILLS, s, "SKILL.md"), "utf8")));
  expect(personOnly).toContain("greenware-gates");
  for (const skill of personOnly) {
    const codex = Bun.YAML.parse(readFileSync(join(SKILLS, skill, "agents", "openai.yaml"), "utf8")) as { policy?: { allow_implicit_invocation?: unknown } };
    expect(codex.policy?.allow_implicit_invocation, skill).toBe(false);
  }
});

// OpenCode 1 ignores both settings and OpenCode 2 still loads a hidden skill by its ID, so the text has to hold too.
test("the gate review stops when the user didn't start it, and every ask-first rule holds without a permission prompt", () => {
  expect(description("greenware-gates")).toContain("only the user can start this skill");
  const gates = readFileSync(join(SKILLS, "greenware-gates", "SKILL.md"), "utf8");
  expect(gates).toContain("**Only the user starts this review.**");
  expect(gates).toContain("Never approve without the user's explicit go-ahead in this conversation");
  expect(readFileSync(join(SKILLS, "greenware-unblock", "SKILL.md"), "utf8")).toContain("Never run them without the user's OK in this conversation");
  for (const skill of ["greenware-gates", "greenware-unblock", "greenware-client", "greenware-setup"]) {
    const rule = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8").split("\n").find((l) => l.includes("pre-approved:"));
    expect(rule, skill).toMatch(/ask the user before .* and wait for their yes, even if your agent would run it without asking/);
  }
});
