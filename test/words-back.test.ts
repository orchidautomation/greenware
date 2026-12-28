/**
 * Every command that keeps a person's words reads them back as it saved them (ORCHID-764): a shell turns "$500" in
 * double quotes into "00" before gw runs, and until then nothing on screen said so.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(90_000);
let t: TempFactory;
afterEach(() => t?.cleanup());

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
/** A real shell line, `gw` being this checkout. */
function sh(line: string) {
  const env = { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_TWIN_WORKSPACE: "seeded" } as Record<string, string>;
  const p = Bun.spawnSync(["sh", "-c", `gw() { "${process.execPath}" "${MAIN}" "$@"; }; ${line}`], { cwd: t.f.root, env, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

test("approve, reject, reopen and stop print the comment and every reason they saved, and --json has them", () => {
  t = tempFactory();
  sh("gw idea acme 'lookalikes of recent wins, to the AEs' --id w && gw questions acme/w && gw answer acme/w --defaults");
  const change = sh(`gw reject acme/w --gate A --comment 'Q1: US only, over $50M, not the client'\\''s own list'`);
  expect(change.out).toContain("Q1 now: US only, over $50M, not the client's own list (was: US + Canada");
  expect(change.out).toContain("\n  comment: Q1: US only, over $50M, not the client's own list\n");
  const cut = sh(`gw reject acme/w --gate A --comment "Keep it under $50 a run" --json`);
  expect(JSON.parse(cut.out).words).toEqual({ comment: "Keep it under 0 a run" }); // what the shell made of it, for all to see

  const asked = sh(`gw approve acme/w --gate A --comment 'Yes, go ahead' --waive-gold 'It'\\''s a $500 pilot' --no-run`);
  // A reason of their own is shown back first, and the printed command is the yes to it.
  expect(asked.err).toContain(`This is your reason: --waive-gold "It's a $500 pilot".`);
  const yes = sh(/on record: (gw approve .*?)\. To leave it unapproved/.exec(asked.err)![1]!);
  expect(yes.out).toContain("✓ Approved Gate A for acme/w\n  comment: Yes, go ahead\n  waive-gold: It's a $500 pilot\n");
  const stop = sh("gw stop acme/w --comment 'Over $200 already' --json");
  expect(JSON.parse(stop.out).words).toEqual({ comment: "Over $200 already" });
  const reopen = sh("gw reopen acme/w --gate A --comment 'Cap it at $20 a run' --no-run");
  expect(reopen.out).toContain("\n  comment: Cap it at $20 a run\n");
});

test("a comment of several lines is read back line by line, and a decision without words prints none", () => {
  t = tempFactory({ gold: true });
  sh("gw idea acme 'lookalikes of recent wins, to the AEs' --id w && gw questions acme/w && gw answer acme/w --defaults");
  const two = sh("gw reject acme/w --gate A --comment 'Weekly, not daily.\nAnd a $5 cap per company.'");
  expect(two.out).toContain("\n  comment: Weekly, not daily.\n           And a $5 cap per company.\n");
  const plain = sh("gw show acme/w; gw approve acme/w --gate A --no-run");
  expect(plain.code).toBe(0);
  expect(plain.out).not.toContain("comment:");
  expect(plain.out).not.toContain("waive-gold:");
});
