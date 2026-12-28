/**
 * What an answer to one of the plan's decisions is (ORCHID-775): an option by its name, the recommendation, or the
 * person's own words, which gw shows back before they count. One table, through `gw approve`, the popup and the board:
 * each must end the same way.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { renderDecisions } from "../src/core/gate-decisions.ts";
import { loadApproval, reviewGate, ruledAtGateA, setAside } from "../src/core/gates.ts";
import { loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { linesOf } from "../src/core/reasons.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { App } from "../src/tui/App.tsx";
import { factoryAtGateA, type TempFactory } from "./helpers.ts";

setDefaultTimeout(110_000);
const REF: PlayRef = { client: "acme", id: "p-01" };

const DECISIONS = [
  { id: "watch-scope", question: "Who is watched?", recommended: "everyone", options: [
    { id: "everyone", action: "approve", what: "Everyone at customer accounts" },
    { id: "three-accounts", action: "approve", what: "Only three named accounts" },
    { id: "champions", action: "later", what: "Load the champion list, then only champions" },
    { id: "after-legal", action: "wait", what: "Legal signs the EU basis" },
    { id: "dont-ship", action: "reject", what: "Drop the whole idea" },
    { id: "territory", action: "replan", what: "Watch one territory" },
  ] },
  { id: "send-days", question: "When does it send?", recommended: "weekdays", options: [{ id: "weekdays", action: "approve", what: "Monday to Friday" }] },
];
const EVERYONE = "everyone (Everyone at customer accounts)";
const WEEKDAYS = "weekdays (Monday to Friday)";

/** Questions a yes answers, and not with the recommendation: the first plan doesn't say what a yes means, the second says it is the other option. */
const YES_NO = [
  { id: "mail-customers", question: "Email existing customers too?", recommended: "keep-out", options: [
    { id: "keep-out", action: "approve", what: "Keep customers out" },
    { id: "email-too", action: "approve", what: "Email them the same sequence" },
  ] },
  { id: "pause-replies", question: "Pause when they reply?", recommended: "keep-going", yes: "pause-it", options: [
    { id: "keep-going", action: "approve", what: "Send every touch" },
    { id: "pause-it", action: "approve", what: "Pause the sequence when they reply" },
  ] },
];
const PAUSE = "pause-it (Pause the sequence when they reply)";
const YES_MAIL = 'too? yes → "Keep customers out" (the recommended option, `keep-out`)';
const YES_PAUSE = 'reply? yes → "Pause the sequence when they reply" (not the recommended option, `pause-it`)';
/** What each plain yes comes to, and what has to be shown back first. */
const YES: [answer: string, one: string, two: string, back: string[]][] = [
  ["1: yes; 2: yes", "as recommended: Keep customers out", PAUSE, [YES_MAIL, YES_PAUSE]],
  ["1: go ahead; 2: pause-it", "as recommended: Keep customers out", PAUSE, [YES_MAIL]],
  ["1: email-too; 2: yes", "email-too (Email them the same sequence)", PAUSE, [YES_PAUSE]],
  ["1 as recommended; 2: as recommended", "as recommended: Keep customers out", "as recommended: Send every touch", []],
  ["all as recommended", "as recommended: Keep customers out", "as recommended: Send every touch", []],
  ...["yes to all", "yes to both", "ok to all"].map((x): (typeof YES)[number] => [x, "as recommended: Keep customers out", "as recommended: Send every touch", ["too? → as recommended: Keep customers out", "reply? → as recommended: Send every touch"]]),
  ["1: email-too; yes to the rest", "email-too (Email them the same sequence)", "as recommended: Send every touch", ["reply? → as recommended: Send every touch"]],
];
/** A yes that is the recommendation, in the plan's own word. */
const YES_PLAIN = [{ ...DECISIONS[0]!, yes: "everyone" }, { ...DECISIONS[1]!, yes: "weekdays" }];

/** A recommendation whose text could mean a condition, and is only what the workflow does. */
const DOUBTED = [{ id: "send-when", question: "When is it sent?", recommended: "verified", options: [
  { id: "verified", action: "approve", what: "Send only after the lead has a verified email" },
  { id: "at-once", action: "approve", what: "Send at once" },
] }, DECISIONS[1]!];
const VERIFIED = "Send only after the lead has a verified email";
const DOUBTS: [answer: string, one: string][] = [["all as recommended", `as recommended: ${VERIFIED}`], ["1: verified; 2: weekdays", `verified (${VERIFIED})`]];

/** Two different answers to one question: none of them counts, let stand or not, and each is quoted. */
const TWICE: [answer: string, ...quoted: string[]][] = [
  ["1: no, stop here; 1: everyone; 2: weekdays", "1: no, stop here", "1: everyone"],
  ["1: wait for legal; 1: everyone; 2: weekdays", "1: wait for legal", "1: everyone"],
  ["1: everyone; 1: none of it; 2: weekdays", "1: everyone", "1: none of it"],
  ["1: everyone; 2: wait for legal; 2: yes", "2: wait for legal", "2: yes"],
  ["1-2: go ahead; 2: every day", "1-2: go ahead", "2: every day"],
  ["all as recommended; 2: wait", "all as recommended", "2: wait"],
];

/** Answers that approve: what Build is told on each decision. */
const BUILDS: [answer: string, one: string, two: string][] = [
  ["1: everyone; 2: weekdays", EVERYONE, WEEKDAYS],
  ['1: "Three-Accounts"; 2: (`weekdays`)', "three-accounts (Only three named accounts)", WEEKDAYS],
  ["watch-scope: *EVERYONE*,; send-days: weekdays.", EVERYONE, WEEKDAYS],
  ["1: as recommended; 2: as recommended", "as recommended: Everyone at customer accounts", "as recommended: Monday to Friday"],
  ["1-2 as recommended", "as recommended: Everyone at customer accounts", "as recommended: Monday to Friday"],
  ["1: yes, as recommended; 2: weekdays", "as recommended: Everyone at customer accounts", WEEKDAYS],
  ["all as recommended", "as recommended: Everyone at customer accounts", "as recommended: Monday to Friday"],
  ["1: champions; 2: weekdays", "champions, after go-live (Load the champion list, then only champions). This version, as recommended: Everyone at customer accounts", WEEKDAYS],
  // The same answer twice is one answer, and a pick stands beside the rest.
  ["1: everyone; 1: Everyone.; 2: weekdays", EVERYONE, WEEKDAYS],
  ["1: three-accounts; rest as recommended", "three-accounts (Only three named accounts)", "as recommended: Monday to Friday"],
];
/** Answers in the person's own words: shown back, and right only once they say so. */
const SHOWN: [answer: string, one: string, two: string][] = [
  ["1: only the CFO; 2: weekdays", "only the CFO", WEEKDAYS],
  // The plan doesn't say what a yes means here, so the person sees which option it would take.
  ["1: yes; 2: weekdays", "as recommended: Everyone at customer accounts", WEEKDAYS],
  // One option alone can still say the opposite of what was asked.
  ["1: everyone; 2: yes", EVERYONE, "as recommended: Monday to Friday"],
  ["1-2: go ahead", "as recommended: Everyone at customer accounts", "as recommended: Monday to Friday"],
  ["1: no way; 2: weekdays", "no way", WEEKDAYS],
  ["1: none of it; 2: weekdays", "none of it", WEEKDAYS],
  ["1: no, it isn't; 2: weekdays", "no, it isn't", WEEKDAYS],
  ["1: hold; 2: weekdays", "hold", WEEKDAYS],
  ["1: you decide; 2: weekdays", "you decide", WEEKDAYS],
  ["1: everyone but the CFO; 2: weekdays", "everyone but the CFO", WEEKDAYS],
  // An option of the other decision is nothing here: each decision is judged on its own.
  ["1: weekdays; 2: weekdays", "weekdays", WEEKDAYS],
  ["1-2: weekdays", "weekdays", WEEKDAYS],
  ["1, 2: everyone", EVERYONE, "everyone"],
  // "territory" sends the plan back only where it is an option, or the whole answer.
  ["1: everyone; 2: every territory", EVERYONE, "every territory"],
];
/** Answers that name an option this version can't give: refused on every surface, `--as-is` or not, with what does it. */
const WAIT = "waits here until that is done";
const STOP = "stops here: gw stop acme/p-01";
const BACK = "sends the plan back: gw reject acme/p-01 --gate A";
const REFUSED: [answer: string, says: string][] = [
  ["1-2: after-legal", WAIT],
  ["1 and 2: dont-ship", STOP],
  ["1, 2: territory", BACK],
  ["1: `after-legal`; 2: weekdays", WAIT],
  ['1: "territory"; 2: weekdays', BACK],
  ["1: (dont-ship); 2: weekdays", STOP],
  ["1: *dont-ship*; 2: weekdays", STOP],
  ["1: dont-ship,; 2: weekdays", STOP],
  ["1: dont-ship please; 2: weekdays", STOP],
  ["1: please don't ship; 2: weekdays", STOP],
  ["1: everyone, after legal; 2: weekdays", WAIT],
  ["1: everyone; 2: dont-ship", STOP],
  ["1: everyone; 2: weekdays; 3: dont-ship", STOP],
];

let t: TempFactory;
const made: string[] = [];
function plan(decisions: object[]): void {
  const p = join(playDir(t.f, REF), "prereqs.json");
  writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), decisions }));
  renderDecisions(playDir(t.f, REF), "workflow");
}
beforeAll(async () => {
  t = await factoryAtGateA();
  plan(DECISIONS);
});
afterAll(() => {
  t?.cleanup();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
/** The same play at Gate A, in a factory of its own. */
function copy(): Factory {
  const root = mkdtempSync(join(tmpdir(), "gw-answers-"));
  made.push(root);
  cpSync(t.f.root, root, { recursive: true });
  return loadFactory(root);
}

/** How it ended: what was said on the way, and what Build is told on each decision (null while the gate is open). */
interface End { said: string; ruled: [string, string] | null; comment?: string }
function end(f: Factory, said: string): End {
  const play = loadPlay(f, REF);
  const signed = existsSync(join(playDir(f, REF), "approvals", "A.json"));
  expect(signed).toBe(play.stage !== "gate_a");
  const ruled = signed ? ruledAtGateA(f, play) : null;
  return { said: said.replace(/\s+/g, " "), ruled: ruled && [ruled.get("1")!, ruled.get("2")!], comment: signed ? linesOf(loadApproval(f, REF, "A")!.comment!).join("\n") : undefined };
}
/** What the person types after the answer: approve with it, or let it stand as is. */
type Then = "approve" | "as is";
const SURFACES = {
  "gw approve": async (answer: string, then: Then) => {
    const f = copy();
    reviewGate(f, REF, "A"); // read with gw show
    const env = { ...process.env, GREENWARE_STATE_DIR: join(f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", NO_COLOR: "1" };
    const run = Bun.spawn(["bun", join(import.meta.dir, "../src/cli/main.ts"), "approve", "acme/p-01", "--gate", "A", "--no-run", "--comment", answer, ...(then === "as is" ? ["--as-is"] : [])], { cwd: f.root, env, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return end(f, out + err);
  },
  popup: async (...replies: string[]) => {
    const f = copy();
    const keys = [...replies, "c"];
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      await gatesPopup(f, { asker: { question: async (q) => (lines.push(q), keys.shift() ?? null), close() {} } });
    } finally {
      console.log = log;
    }
    return end(f, lines.join(" "));
  },
  board: async (...replies: string[]) => {
    const f = copy();
    const s = await testRender(() => <App factory={f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 230, height: 110 });
    let said = "";
    const draw = async () => {
      for (let i = 0; i < 3; i++) await s.renderOnce();
      said += ` ${s.captureCharFrame()}`;
    };
    try {
      await draw();
      s.mockInput.pressKey("a");
      await draw();
      for (const text of replies) {
        await s.mockInput.typeText(text);
        s.mockInput.pressEnter();
        await draw();
      }
    } finally {
      s.renderer.destroy();
    }
    return end(f, said);
  },
};

/** Every row on one surface, a few at a time where it is a process of its own. */
async function each<T>(surface: string, rows: readonly T[], check: (row: T) => Promise<void>): Promise<void> {
  const size = surface === "gw approve" ? 3 : 1;
  for (let i = 0; i < rows.length; i += size) await Promise.all(rows.slice(i, i + size).map(check));
}

for (const [surface, run] of Object.entries(SURFACES)) {
  test(`${surface}: an option by its name, or the recommendation, approves with what it says`, () =>
    each(surface, BUILDS, async ([answer, one, two]) => {
      expect([answer, (await run(answer, "approve")).ruled]).toEqual([answer, [one, two]]);
    }));

  test(`${surface}: the person's own words are shown back, and approve only as is`, () =>
    each(surface, SHOWN, async ([answer, one, two]) => {
      const shown = await run(answer, "approve");
      expect([answer, shown.ruled]).toEqual([answer, null]);
      expect([answer, shown.said]).toEqual([answer, expect.stringContaining("Build would be told exactly this")]);
      expect([answer, (await run(answer, "as is")).ruled]).toEqual([answer, [one, two]]);
    }));

  test(`${surface}: a plain yes counts at once only where it is the recommendation, and is shown in the option's own words`, async () => {
    try {
      plan(YES_NO);
      await each(surface, YES, async ([answer, one, two, back]) => {
        const first = await run(answer, "approve");
        expect([answer, first.ruled]).toEqual([answer, back.length ? null : [one, two]]);
        for (const x of back) expect([answer, first.said]).toEqual([answer, expect.stringContaining(x)]);
        if (back.length) expect([answer, (await run(answer, "as is")).ruled]).toEqual([answer, [one, two]]);
      });
      plan(YES_PLAIN);
      const { said, ruled } = await run("1: yes; 2: yes", "approve");
      expect(ruled).toEqual(["as recommended: Everyone at customer accounts", "as recommended: Monday to Friday"]);
      expect(said).toContain("1. Who is watched? → as recommended: Everyone at customer accounts");
      expect((await run("yes to all", "approve")).ruled).toEqual(["as recommended: Everyone at customer accounts", "as recommended: Monday to Friday"]);
    } finally {
      plan(DECISIONS);
    }
  });

  test(`${surface}: a recommendation whose text could mean a condition is shown once, and builds when confirmed`, async () => {
    plan(DOUBTED);
    try {
      await each(surface, DOUBTS, async ([answer, one]) => {
        const first = await run(answer, "approve");
        expect([answer, first.ruled]).toEqual([answer, null]);
        expect([answer, first.said]).toEqual([answer, expect.stringContaining(`${one} (this builds this version, whatever its text says)`)]);
        expect([answer, (await run(answer, "as is")).ruled?.[0]]).toEqual([answer, one]);
      });
      expect((await run("1: at-once; 2: weekdays", "approve")).ruled).toEqual(["at-once (Send at once)", WEEKDAYS]);
    } finally {
      plan(DECISIONS);
    }
  });

  test(`${surface}: two different answers to one question are refused, as is or not, with both quoted`, () =>
    each(surface, TWICE, async ([answer, first, second]) => {
      for (const then of ["approve", "as is"] as const) {
        const { said, ruled } = await run(answer, then);
        expect([answer, then, ruled]).toEqual([answer, then, null]);
        expect([answer, then, said]).toEqual([answer, then, expect.stringContaining(`"${first}" and "${second}" are different answers to question ${second!.slice(0, 1)} (give one)`)]);
      }
    }));

  test(`${surface}: an option this version can't give is refused, as is or not, with what does it`, () =>
    each(surface, REFUSED, async ([answer, says]) => {
      for (const then of ["approve", "as is"] as const) {
        const { said, ruled } = await run(answer, then);
        expect([answer, then, ruled]).toEqual([answer, then, null]);
        expect([answer, then, said]).toEqual([answer, then, expect.stringContaining(says)]);
      }
    }));
}

test("the popup and the board take the same replies after words are shown back, and record the same approval", async () => {
  const chat = "Bob in finance wants a copy";
  const rows: [replies: string[], comment: string | undefined][] = [
    // Another answer replaces the one shown back, which stays on record; a yes or approve alone doesn't.
    [["1: none of it; 2: weekdays", "1: everyone", "approve"], `2: weekdays\n1: everyone\n${setAside("1: none of it")}`],
    [["1: none of it; 2: weekdays", "yes", "approve"], undefined],
    [["1: none of it; 2: weekdays", "1: only the CFO", "as is"], `2: weekdays\n1: only the CFO\n${setAside("1: none of it")}`],
    [["1: none of it; 2: weekdays", "1: dont-ship", "as is"], undefined],
    // One of two answers shown back is replaced; the other still waits to be confirmed.
    [["1: none of it; 2: every day", "1: everyone", "approve"], undefined],
    [["1: none of it; 2: every day", "1: everyone", "as is"], `2: every day\n1: everyone\n${setAside("1: none of it")}`],
    // One part of a range, and one of the rulings that held.
    [["1-2: go ahead", "2: weekdays", "as is"], `1: go ahead\n2: weekdays\n${setAside("2: go ahead")}`],
    [["1: everyone; 2: weekdays", "1: three-accounts", "approve"], `2: weekdays\n1: three-accounts\n${setAside("1: everyone")}`],
    // Two answers at once: neither counted, the next one does, and nothing typed is lost.
    [["1: no, stop here; 1: everyone; 2: weekdays", "1: three-accounts", "approve"], `2: weekdays\n1: three-accounts\n${setAside("1: no, stop here\n1: everyone")}`],
    [["1: no, stop here; 1: everyone; 2: weekdays", "1: only the CFO", "as is"], `2: weekdays\n1: only the CFO\n${setAside("1: no, stop here\n1: everyone")}`],
    [["1: no, stop here; 1: everyone; 2: weekdays", "as is"], undefined],
    // Words that answer nothing: on record as typed, or as set aside.
    [[`all as recommended; ${chat}`, "as is"], `all as recommended\n${chat}`],
    [[`all as recommended; ${chat}`, "approve"], `all as recommended\n${setAside(chat)}`],
    [[`2: weekdays; ${chat}`, "1: everyone", "approve"], `2: weekdays\n1: everyone\n${setAside(chat)}`],
  ];
  for (const [replies, comment] of rows) {
    const [popup, board] = [await SURFACES.popup(...replies), await SURFACES.board(...replies)];
    expect([replies, popup.comment]).toEqual([replies, comment]);
    expect([replies, board.comment, board.ruled]).toEqual([replies, popup.comment, popup.ruled]);
  }
  // The popup asks for the answers itself once approve is typed alone: another answer replaces the one shown back there too.
  expect((await SURFACES.popup("approve", "1: none of it; 2: weekdays", "1: everyone")).comment).toBe(`2: weekdays\n1: everyone\n${setAside("1: none of it")}`);
  expect((await SURFACES.popup("approve", "1: none of it; 2: weekdays", "as is")).comment).toBe("1: none of it\n2: weekdays");
});

test("a yes to all typed after approve is shown back like any other, in the popup and on the board", async () => {
  plan(YES_NO);
  try {
    for (const surface of ["popup", "board"] as const) for (const replies of [["approve, yes to all"], ["approve yes to both"], ["approve", "yes to all"], ["approve", "approve, yes to all"]]) {
      const run = SURFACES[surface] as (...replies: string[]) => Promise<End>;
      // `approve` alone never counts for words that wait to be confirmed.
      const first = await run(...replies, "approve");
      expect([surface, replies, first.ruled]).toEqual([surface, replies, null]);
      expect([surface, replies, first.said]).toEqual([surface, replies, expect.stringContaining("Build would be told exactly this")]);
      expect([surface, replies, (await run(...replies, "as is")).ruled]).toEqual([surface, replies, ["as recommended: Keep customers out", "as recommended: Send every touch"]]);
    }
  } finally {
    plan(DECISIONS);
  }
});

test("the popup and the board say what each yes picks before approve is typed", async () => {
  plan([YES_PLAIN[0]!, YES_NO[1]!]);
  try {
    const chat = "Bob in finance wants a copy";
    for (const surface of ["popup", "board"] as const) {
      const run = SURFACES[surface];
      // Taken as they are, beside words that are nothing, and beside a yes that is shown back.
      for (const typed of ["1: yes; 2: pause-it", `1: yes; 2: pause-it; ${chat}`, "1: yes; 2: yes"]) {
        const { said, ruled } = await run(typed);
        expect([surface, typed, ruled]).toEqual([surface, typed, null]);
        expect([surface, typed, said]).toEqual([surface, typed, expect.stringContaining("1. Who is watched? → as recommended: Everyone at customer accounts")]);
        expect([surface, typed, said]).toEqual([surface, typed, expect.stringContaining("Pause the sequence when they reply")]);
      }
      // Nothing typed before is lost from the screen either.
      expect((await run("1: only the CFO; 2: pause-it", "1: everyone")).said).toContain('Replaced, and only on record: "1: only the CFO"');
    }
  } finally {
    plan(DECISIONS);
  }
});

test("the command gw prints after showing answers back approves as pasted, and is refused once the plan has changed", () => {
  const f = copy();
  const env = { ...process.env, GREENWARE_STATE_DIR: join(f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", NO_COLOR: "1" };
  const gw = (args: string) => Bun.spawnSync(["sh", "-c", `bun ${join(import.meta.dir, "../src/cli/main.ts")} ${args} --no-run`], { cwd: f.root, env }).stderr.toString().replace(/\s+/g, " ");
  const printed = /To approve [^:]*: gw (approve .*? --as-is)\./.exec(gw('approve acme/p-01 --gate A --comment "1: only the CFO; 2: weekdays"'))![1]!;
  expect(printed).toMatch(/ --expect [0-9a-f]{64} --no-run --as-is$/);
  const file = join(playDir(f, REF), "prereqs.json");
  const was = readFileSync(file, "utf8");
  writeFileSync(file, was.replace("Monday to Friday", "Every day"));
  expect(gw(printed)).toContain("Gate A changed since you reviewed it");
  expect(loadPlay(f, REF).stage).toBe("gate_a");
  writeFileSync(file, was);
  gw(printed);
  expect(loadPlay(f, REF).stage).toBe("build");
});
