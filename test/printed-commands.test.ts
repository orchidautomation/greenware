/** The commands a refusal prints keep the flags typed with the refused one: a line that drops `--no-run` runs, and spends, what the person held back (ORCHID-747). */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CommandSpec, parseArgs, SPECS } from "../src/cli/args.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance } from "../src/core/engine.ts";
import { clayConfigHome, loadClient } from "../src/core/factory.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadSetup } from "../src/core/setup.ts";
import type { TypedFlag } from "../src/core/typed-flags.ts";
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
    expect(flagsOf(between(said, /To approve exactly [^:]*: /, ". To send it back"))).toEqual(sorted([...becomes(typed), ["as-is"]]));
    // Going back takes a stage's run too, so the other command keeps how this one was to go on, and that its words hold no secret.
    const back = flagsOf(/To send it back with your words: (gw reject .* --comment "Dana's list is right")\./.exec(said)![1]!).map(([name]) => name);
    const shared = flagNames(SPECS.reject!).filter((name) => typed.some(([x]) => x === name));
    expect(back).toEqual(expect.arrayContaining(shared));
  };
  check("A", `--no-run --not-a-secret --max-fanout 5 --expect ${"0".repeat(64)} --waive-gold 'It costs $5 & "more"' --waive-field-budget tok-1 --waive-field-map tok-2 --allow-table source:t_a --allow-table destination:t_b --ack-todo a --ack-todo b --update-audience audseg_1 --update-audience audseg_2`);
  check("A", "--detach");
  check("A", "--json --no-run");

  // An approval that lets the words stand is refused further on, by the hash: its own line under next: holds back too.
  const held = paste(`gw approve ${REF} --gate A ${words} --as-is --no-run --expect ${"0".repeat(64)}`);
  expect([held.code, flagsOf(nextLine(held.out))]).toEqual([1, sorted([["gate", "A"], ["no-run"]])]);
  seen.add("as-is");
  expect(paste(`gw approve ${REF} --gate A --waive-gold "The twin has no holdout data" --no-run`).code).toBe(0);
  await advance(t.f, ref, { runner });
  expect(where(ref)).toBe("gate_b gate");
  check("B", `--accept-unverified "The twin has no holdout data" --accept-failed "The twin has no holdout data" --ack-no-standards --ack-live wf_1 --ack-live wf_2 --no-run`);

  // The reason taken again is written out.
  expect(paste(`gw stop ${REF} --comment "changing the plan"`).code).toBe(0);
  expect(paste(`gw reopen ${REF} --gate A --comment "Cap the list at 10 companies" --no-run`).code).toBe(0);
  await advance(t.f, ref, { runner });
  expect(where(ref)).toBe("gate_a gate");
  check("A", "--reuse-waive-gold --no-run", (typed) => typed.map((x): TypedFlag => (x[0] === "reuse-waive-gold" ? ["waive-gold", "The twin has no holdout data"] : x)));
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
  vague("reject", "A", "--json");
  // A limit approved unseen, with words it doesn't cover: the limit alone, or everything sent back.
  const limit = "Plan limit: cap 25 -> 10";
  const beside = refusal(`gw reject ${REF} --gate A --approve --comment "${limit}; only US" --no-run --not-a-secret`);
  const same: TypedFlag[] = [["gate", "A"], ["no-run"], ["not-a-secret"]];
  expect(flagsOf(between(beside, /To pre-approve the limit alone: /, ". To send"))).toEqual(sorted([...same, ["approve"], ["comment", limit]]));
  expect(flagsOf(between(beside, /To send everything back and review the replan yourself: /, ". To keep"))).toEqual(sorted([...same, ["comment", `${limit}; only US`]]));
  expect(paste(`gw approve ${REF} --gate A --no-run`).code).toBe(0);
  await advance(t.f, ref, { runner });
  // A draft that no longer matches is named by a deeper check, and its command holds back too.
  const [cut] = Object.values(loadSetup(t.f, ref)!.audiences);
  const saved = (JSON.parse(inClay("audiences", "get", cut!)) as { filter: unknown }).filter;
  inClay("audiences", "update", cut!, "--filter", JSON.stringify(cutOver(1)));
  const drifted = refusal(`gw approve ${REF} --gate B --accept-unverified "The twin has no holdout data" --ack-no-standards --no-run`);
  expect(flagsOf(/`(gw reopen .*?)`/.exec(drifted)![1]!)).toEqual([["gate", "A"], ["no-run"]]);
  inClay("audiences", "update", cut!, "--filter", JSON.stringify(saved));
  vague("reject", "B", "--rows row_1,row_2 --no-run");

  // Not at that gate: the command that does work, words and flags kept.
  const elsewhere = paste(`gw reject ${REF} --gate A --comment "Cap the list at 10 companies" --no-run --not-a-secret`);
  expect(elsewhere.code).toBe(1);
  expect(flagsOf(/To change it: (gw .*)/.exec(elsewhere.err)![1]!)).toEqual(sorted([["gate", "B"], ["to", "plan"], ["comment", "Cap the list at 10 companies"], ["no-run"], ["not-a-secret"]]));
  expect(flagsOf(nextLine(elsewhere.out))).toContainEqual(["no-run"]);
  const reopened = refusal(`gw reopen ${REF} --gate B --comment "Cap the list at 10 companies" --detach`);
  expect(flagsOf(/ (gw approve .*), or/.exec(reopened)![1]!)).toContainEqual(["detach"]);
  expect(flagsOf(/, or (gw reject .*)/.exec(reopened)![1]!)).toContainEqual(["detach"]);

  expect(paste(`gw stop ${REF} --comment "changing the plan"`).code).toBe(0);
  vague("reopen", "A", "--approve --as-is --no-run --not-a-secret");
  vague("reopen", "A", "--detach");
  vague("reopen", "A", "--json");
  for (const command of ["reject", "reopen"]) expect([command, [...seen[command]!].sort()]).toEqual([command, flagNames(SPECS[command]!).sort()]);
});
