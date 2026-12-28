/** The commands a refusal prints keep the flags typed with the refused one: a line that drops `--no-run` runs, and spends, what the person held back (ORCHID-747). */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CommandSpec, parseArgs, SPECS } from "../src/cli/args.ts";
import { sameWordsAgain } from "../src/cli/shell.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance } from "../src/core/engine.ts";
import { clayConfigHome, loadClient } from "../src/core/factory.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { openReview } from "../src/core/gates.ts";
import { acceptAllDefaults, loadQuestions, questionsPrint } from "../src/core/questions.ts";
import { loadSetup } from "../src/core/setup.ts";
import { saveSuppressionList } from "../src/core/suppression.ts";
import { canVouch, type TypedFlag } from "../src/core/typed-flags.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());

const REF = "acme/line";
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const runner = new ScriptedRunner("lookalikes");

async function atGateA(): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "line" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(where(ref)).toBe("gate_a gate");
  return ref;
}
const where = (ref: PlayRef) => { const { stage, status } = loadPlay(t.f, ref); return `${stage} ${status}`; };

const cutOver = (employees: number) => ({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "employees", dataPath: ["employees"], operator: "GreaterThan", value: employees, entityType: "ACCOUNT" }] });
/** What the client's simulated Clay answers, outside clayx: what a person does in Clay. */
function inClay(...args: string[]): string {
  const c = loadClient(t.f, "acme");
  const r = new ClayTwin(t.f.root, { workspaceName: `${c.name} (twin)`, configHome: clayConfigHome(t.f, c) }).exec(args, t.f.root, "lookalikes")!;
  expect(r.exitCode).toBe(0);
  return r.stdout;
}

/** Runs a line in a shell, as a person pastes it. */
function paste(line: string, gw = `bun ${JSON.stringify(MAIN)}`) {
  const r = Bun.spawnSync(["bash", "-c", `gw() { ${gw} "$@"; }\n${line}`], { env: { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "80", NO_COLOR: "1" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
/** The flags a shell passes on for this line, sorted. */
function flagsOf(line: string): TypedFlag[] {
  const [command, , ...argv] = paste(line, "printf '%s\\n'").out.trimEnd().split("\n");
  return sorted(parseArgs(command!, SPECS[command!]!, argv).typed);
}
/** The hash of the plan and the saved opt-out lists as they are, which a printed Gate A approval is bound to: a plan that changes before it is pasted is refused. */
const asItIs = (ref: PlayRef): TypedFlag => ["expect", openReview(t.f, ref, "A").hash];
const sorted = (flags: readonly TypedFlag[]) => [...flags].sort((a, b) => a.join(" ").localeCompare(b.join(" ")));
const flagNames = (spec: CommandSpec) => [...(spec.boolean ?? []), ...(spec.value ?? []), ...(spec.int ?? []), ...(spec.repeatable ?? [])];
/** The message of a refusal, on stderr or in its JSON. */
function refusal(line: string): string {
  const r = paste(line);
  expect([line, r.code]).toEqual([line, 1]);
  return line.includes("--json") ? JSON.parse(r.out).error.message : r.err;
}
const between = (text: string, from: RegExp, to: string) => { const after = text.slice(from.exec(text)!.index + from.exec(text)![0].length); return after.slice(0, after.indexOf(to)); };
/** The command under `next:`, on however many lines it takes. */
const nextLine = (out: string) => /→ (gw (?:.*\\\n)*.*)/.exec(out)![1]!;

test("the approval a refusal prints keeps every flag gw approve takes, one added later included", async () => {
  const ref = await atGateA();
  const seen = new Set<string>();
  const words = `--comment "Dana's list is right"`;
  /** Approves with words gw won't take as a yes, and compares the approval and the rejection it prints with what was typed. */
  const check = (gate: "A" | "B", flags: string, becomes: (typed: TypedFlag[]) => TypedFlag[] = (x) => x) => {
    const line = `gw approve ${REF} --gate ${gate} ${words} ${flags}`;
    const said = refusal(line);
    const typed = flagsOf(line);
    for (const [name] of typed) seen.add(name);
    expect(flagsOf(between(said, /To approve exactly [^:]*: /, ". To send it back"))).toEqual(sorted([...becomes(typed), ...(gate === "A" && !typed.some(([x]) => x === "expect") ? [asItIs(ref)] : []), ["as-is"]]));
    // Going back takes a stage's run too, so the other command keeps how this one was to go on, and that its words hold no secret.
    const back = flagsOf(/To send it back with your words: (gw reject .* --comment "Dana's list is right")\./.exec(said)![1]!).map(([name]) => name);
    // But not --expect: an approval's is the hash of the plan, and a rejection's the print of the questions.
    const shared = flagNames(SPECS.reject!).filter((name) => name !== "expect" && typed.some(([x]) => x === name));
    expect(back).toEqual(expect.arrayContaining(shared));
    expect(back).not.toContain("expect");
  };
  /** The code that says yes to reasons of the person's own, from the refusal that shows them back. */
  const confirmed = (gate: "A" | "B", flags: string) => /--expect [0-9a-f]{64} --confirm \w+/.exec(refusal(`gw approve ${REF} --gate ${gate} ${flags} --no-run`))![0];
  const cost = `--waive-gold 'It costs $5 & "more"'`;
  check("A", `--no-run --not-a-secret --max-fanout 5 ${confirmed("A", cost)} ${cost} --waive-field-budget tok-1 --waive-field-map tok-2 --allow-table source:t_a --allow-table destination:t_b --ack-todo a --ack-todo b --update-audience audseg_1 --update-audience audseg_2`);
  check("A", "--detach");
  check("A", "--json --no-run");

  // An approval that lets the words stand is refused further on, by the hash: its own line under next: holds back too.
  const held = paste(`gw approve ${REF} --gate A ${words} --as-is --no-run --expect ${"0".repeat(64)}`);
  expect([held.code, flagsOf(nextLine(held.out))]).toEqual([1, sorted([["gate", "A"], ["comment", "<your rulings on the list above>"], ["no-run"], asItIs(ref)])]);
  // It approves the list it just printed. A yes to something on the old one isn't carried over.
  const moved = refusal(`gw approve ${REF} --gate A --no-run --max-fanout 5 --ack-todo a --allow-table source:t_a --expect ${"0".repeat(64)}`);
  expect(flagsOf(between(moved, /this says yes to each: /, "\n"))).toEqual(sorted([["gate", "A"], ["max-fanout", "5"], ["no-run"], asItIs(ref)]));
  seen.add("as-is");
  expect(paste(`gw approve ${REF} --gate A --waive-gold "Going ahead without past results" --no-run`).code).toBe(0);
  await advance(t.f, ref, { runner });
  expect(where(ref)).toBe("gate_b gate");
  const twice = `--accept-unverified "The twin has no holdout data" --accept-failed "The twin has no holdout data" --ack-no-standards --ack-live wf_1 --ack-live wf_2`;
  check("B", `${twice} ${confirmed("B", twice)} --no-run`);

  // The reason taken again is written out.
  expect(paste(`gw stop ${REF} --comment "changing the plan"`).code).toBe(0);
  expect(paste(`gw reopen ${REF} --gate A --comment "Cap the list at 10 companies" --no-run`).code).toBe(0);
  await advance(t.f, ref, { runner });
  expect(where(ref)).toBe("gate_a gate");
  saveSuppressionList(t.f, "acme", { name: "dnc", kind: "domain", values: ["listed.example"], skipped: 0, source: "dnc.csv" });
  check("A", "--reuse-waive-gold --no-run --without-list dnc", (typed) => typed.map((x): TypedFlag => (x[0] === "reuse-waive-gold" ? ["waive-gold", "Going ahead without past results"] : x)));
  expect([...seen].sort()).toEqual(flagNames(SPECS.approve!).sort());
});

test("a printed approval that holds back the run leaves the play ready for Build when it is pasted", async () => {
  const ref = await atGateA();
  // A saved list this plan changes.
  const { id } = JSON.parse(inClay("audiences", "create", "--entity-type", "companies", "--name", "Big", "--description", "x", "--filter", JSON.stringify(cutOver(900)))) as { id: string };
  const path = join(playDir(t.f, ref), "prereqs.json");
  const prereqs = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...prereqs, audiences: [...prereqs.audiences, { id, entityType: "companies", name: "Big", description: "x", role: "suppression", query: "count from companies where employees > 200", filter: cutOver(200) }] }));

  const words = paste(`gw approve ${REF} --gate A --comment "Dana's list is right" --no-run`);
  const asIs = between(words.err, /To approve exactly [^:]*: /, ". To send it back");
  const list = paste(asIs);
  expect([list.code, list.err]).toEqual([1, expect.stringContaining("won't change a saved audience")]);
  const line = nextLine(list.out);
  expect(line).toContain(`--update-audience ${id}`);
  const pasted = paste(line);
  expect([pasted.code, where(ref)]).toEqual([0, "build ready"]);
});

test("--not-a-secret never covers words still to write: a key put in the blank is refused, not saved", async () => {
  const ref = await atGateA();
  writeFileSync(join(playDir(t.f, ref), "needs-ruling.md"), "1. Who owns the logins?\n2. Which AE field?\n");
  const words = "1: password: rotated weekly by IT, so Dana owns them";
  const said = refusal(`gw approve ${REF} --gate A --comment "${words}" --no-run --not-a-secret`);
  const line = /To approve, [^:]*: (gw approve .*?)\. To send|To approve, [^:]*: (gw approve .*?)\. Change any/.exec(said)!.slice(1).find(Boolean)!;
  expect(flagsOf(line)).toEqual(sorted([["gate", "A"], ["comment", `${words}; 2: <your ruling>`], ["no-run"], asItIs(ref)]));
  const key = "Zk4417otterQ9";
  const pasted = paste(line.replace("<your ruling>", `api_key: ${key}`));
  expect([pasted.code, where(ref)]).toEqual([1, "gate_a gate"]);
  const kept = readdirSync(t.f.root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && readFileSync(join(e.parentPath, e.name), "utf8").includes(key));
  expect(kept.map((e) => e.name)).toEqual([]);
  // With every word there to read, the person's say goes along.
  const whole = `${words}; 2: owner; Dana's list is right`;
  const full = refusal(`gw approve ${REF} --gate A --comment "${whole}" --no-run --not-a-secret`);
  expect(flagsOf(between(full, /To approve exactly [^:]*: /, ". To send it back"))).toEqual(sorted([["gate", "A"], ["comment", whole], ["no-run"], ["not-a-secret"], ["as-is"], asItIs(ref)]));

  // No --gate: the words of a rejection are still to write, those of an approval aren't.
  const gateless = (line: string) => paste(line).err.split("next: ")[1]!.split("\n")[0]!;
  expect(flagsOf(gateless(`gw reject ${REF} --no-run --not-a-secret`))).toEqual(sorted([["gate", "A"], ["no-run"], ["comment", "<what to change>"]]));
  expect(flagsOf(gateless(`gw reject ${REF} --comment "only US" --not-a-secret`))).toEqual(sorted([["gate", "A"], ["comment", "only US"], ["not-a-secret"]]));
});

test("every blank gw prints after a flag, or as a ruling or an answer, is one nobody has vouched for", () => {
  const src = join(import.meta.dir, "..", "src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((n) => /\.tsx?$/.test(n));
  const blanks = new Set(files.flatMap((n) =>
    [...readFileSync(join(src, n), "utf8").matchAll(/--[a-z][a-z-]*[ =](?:"[^"`\n]*<[^"`\n]*"|"(?:…|\.{3})"|<[^>`\n]+>)|: <your [^>]+>/g)].map(([x]) => x)));
  for (const known of ['--comment "<what is wrong>"', '--comment "<rulings>"', '--comment "<why>"', '--waive-gold "<reason>"', ": <your ruling>", ": <your answer>"]) expect([...blanks]).toContain(known);
  expect([...blanks].filter((x) => canVouch(x))).toEqual([]);
  expect([canVouch(undefined), canVouch(' --gate A --comment "Dana owns them… for now, if under < 10 accounts"')]).toEqual([false, true]);
});

test("the line gw prints back for words that look like a secret keeps every flag, and its blanks are only what was already typed", () => {
  const vouching = Object.entries(SPECS).filter(([name, spec]) => name !== "idea" && spec.boolean?.includes("not-a-secret"));
  // A command that newly takes the flag is added here once its printed line has been read.
  expect(vouching.map(([name]) => name).sort()).toEqual(["accept", "answer", "approve", "client approve", "client decide", "client read-only", "client resolve-call", "client standard", "client standards", "inbox", "reject", "reopen", "stop", "todo done"]);
  for (const [name, spec] of vouching) {
    const names = flagNames(spec);
    const typed = names.filter((x) => x !== "not-a-secret").flatMap((x) => (spec.boolean!.includes(x) ? [`--${x}`] : [`--${x}`, "hunter 22"]));
    const line = sameWordsAgain(name, spec, ["acme/line", ...typed], { subject: REF });
    expect([name, [...line.matchAll(/ --([a-z-]+)/g)].map(([, x]) => x!).sort()]).toEqual([name, names.sort()]);
    expect([name, line.replace(/"<the same [a-z -]+>"/g, "")]).toEqual([name, expect.not.stringMatching(/[<>…]|hunter/)]);
  }
});

test("a rejection or reopening gw prints in place of the refused one keeps its flags, and vouches for no word still to write", async () => {
  const ref = await atGateA();
  const seen: Record<string, Set<string>> = { reject: new Set(), reopen: new Set() };
  /** Sends back words that don't say what is wrong, and compares the same command it asks for with what was typed. */
  const vague = (command: "reject" | "reopen", gate: "A" | "B", flags: string) => {
    const line = `gw ${command} ${REF} --gate ${gate} --comment "not quite right" ${flags}`;
    const typed = flagsOf(line);
    for (const [name] of typed) seen[command]!.add(name);
    const again = refusal(line).split("\n")[0]!.split("in the same command: ")[1]!;
    expect(flagsOf(again)).toEqual(sorted(typed.flatMap((x): TypedFlag[] => (x[0] === "not-a-secret" ? [] : x[0] === "comment" ? [["comment", "<what is wrong>"]] : [x]))));
  };
  vague("reject", "A", "--to research --no-run --not-a-secret");
  vague("reject", "A", "--approve --as-is --detach");
  const print = questionsPrint(loadQuestions(t.f, ref))!;
  vague("reject", "A", `--to research --expect ${print}`);
  vague("reject", "A", "--json");
  // A limit approved unseen, with words it doesn't cover: the limit alone, or everything sent back.
  const limit = "Plan limit: cap 25 -> 10";
  const beside = refusal(`gw reject ${REF} --gate A --approve --comment "${limit}; only US" --no-run --not-a-secret`);
  const same: TypedFlag[] = [["gate", "A"], ["no-run"], ["not-a-secret"]];
  expect(flagsOf(between(beside, /To pre-approve the limit alone: /, ". To send"))).toEqual(sorted([...same, ["approve"], ["comment", limit]]));
  expect(flagsOf(between(beside, /To send everything back and review the replan yourself: /, ". To keep"))).toEqual(sorted([...same, ["comment", `${limit}; only US`]]));
  saveSuppressionList(t.f, "acme", { name: "dnc", kind: "domain", values: ["listed.example"], skipped: 0, source: "dnc.csv" });
  vague("reject", "A", "--no-run --without-list dnc");
  paste(`gw show ${REF}`);
  expect(paste(`gw approve ${REF} --gate A --no-run --without-list dnc`).code).toBe(0);
  await advance(t.f, ref, { runner });
  // A draft that no longer matches is named by a deeper check, and its command holds back too.
  const [cut] = Object.values(loadSetup(t.f, ref)!.audiences);
  const saved = (JSON.parse(inClay("audiences", "get", cut!)) as { filter: unknown }).filter;
  inClay("audiences", "update", cut!, "--filter", JSON.stringify(cutOver(1)));
  const drifted = refusal(`gw approve ${REF} --gate B --ack-no-standards --no-run`);
  expect(flagsOf(/`(gw reopen .*?)`/.exec(drifted)![1]!)).toEqual([["gate", "A"], ["no-run"]]);
  inClay("audiences", "update", cut!, "--filter", JSON.stringify(saved));
  // So does the rejection a finding with no ruling asks for, whose reason is still to write.
  const now = loadPlay(t.f, ref);
  savePlay(t.f, { ...now, unruled: [{ stage: "verify", finding: "F1", findingText: "One row has no owner", snapshotId: null }] });
  const unruled = refusal(`gw approve ${REF} --gate B --no-run --not-a-secret`);
  expect(flagsOf(/for your ruling on it: (gw reject .*)/.exec(unruled)![1]!)).toEqual(sorted([["gate", "B"], ["to", "verify"], ["no-run"], ["comment", "<why>"]]));
  savePlay(t.f, { ...loadPlay(t.f, ref), unruled: undefined });
  vague("reject", "B", "--rows row_1,row_2 --no-run");

  // Not at that gate: the command that does work, words and flags kept.
  const elsewhere = paste(`gw reject ${REF} --gate A --comment "Cap the list at 10 companies" --no-run --not-a-secret`);
  expect(elsewhere.code).toBe(1);
  expect(flagsOf(/To change it: (gw .*)/.exec(elsewhere.err)![1]!)).toEqual(sorted([["gate", "B"], ["to", "plan"], ["comment", "Cap the list at 10 companies"], ["no-run"], ["not-a-secret"]]));
  // Answers go back to Gate A, which asks again which questions they were read from.
  const answers = refusal(`gw reject ${REF} --gate A --to research --expect ${print} --comment "Q1: US only" --no-run`);
  expect(flagsOf(/ && (gw reopen .*)/.exec(answers)![1]!)).toEqual(sorted([["gate", "A"], ["expect", print], ["comment", "Q1: US only"], ["no-run"]]));
  // The review comes first, and showing it runs nothing.
  expect(nextLine(elsewhere.out)).toBe(`gw show ${REF}`);
  const reopened = refusal(`gw reopen ${REF} --gate B --comment "Cap the list at 10 companies" --detach`);
  expect(flagsOf(/ (gw approve .*), or/.exec(reopened)![1]!)).toContainEqual(["detach"]);
  expect(flagsOf(/, or (gw reject .*)/.exec(reopened)![1]!)).toContainEqual(["detach"]);

  expect(paste(`gw stop ${REF} --comment "changing the plan"`).code).toBe(0);
  vague("reopen", "A", "--approve --as-is --no-run --not-a-secret");
  vague("reopen", "A", `--detach --expect ${print}`);
  vague("reopen", "A", "--looked 3f9a1c --json");
  for (const command of ["reject", "reopen"]) expect([command, [...seen[command]!].sort()]).toEqual([command, flagNames(SPECS[command]!).sort()]);
});
