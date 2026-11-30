/**
 * The twin walkthroughs in the docs are the first thing a new user types. Run the commands as written, in a
 * throwaway factory, so a docs change that Gate A would refuse (a bare approval with no holdout data) fails here.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

/** Words of one shell line: double quotes group, a `#` outside quotes starts a comment. */
function words(line: string): string[] {
  const out: string[] = [];
  let cur: string | null = null;
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') {
      quoted = !quoted;
      cur ??= "";
    } else if (!quoted && ch === "#") break;
    else if (!quoted && /\s/.test(ch)) {
      if (cur !== null) out.push(cur);
      cur = null;
    } else cur = (cur ?? "") + ch;
  }
  if (cur !== null) out.push(cur);
  return out;
}

function walkthrough(doc: string, heading: string): string[][] {
  const text = readFileSync(join(import.meta.dir, "..", doc), "utf8");
  const section = text.slice(text.indexOf(heading));
  const block = /```bash\n([\s\S]*?)\n```/.exec(section)![1]!;
  return block.split("\n").map(words).filter((w) => w.length);
}

test("docs/install.mdx's step-by-step twin walkthrough runs as written, through both gates", () => {
  root = mkdtempSync(join(tmpdir(), "gw-walk-"));
  // A new user's shell, not the test preload's: the preload seeds every twin workspace, which hid a walkthrough
  // that Gate A refuses on the empty workspace a user actually gets. Only what the doc exports is set.
  const env: Record<string, string | undefined> = { ...process.env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" };
  delete env.GW_TWIN_WORKSPACE;
  const steps = walkthrough("docs/install.mdx", "## Step by step in twin mode");
  expect(steps.length).toBeGreaterThan(8);
  for (const [bin, ...args] of steps) {
    if (bin === "cd") continue;
    if (bin === "export") {
      for (const a of args) env[a.slice(0, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
      continue;
    }
    expect(bin).toBe("gw");
    const argv = args[0] === "init" ? ["init", root, ...args.slice(2)] : args;
    const r = Bun.spawnSync(["bun", MAIN, ...argv], { env, cwd: root });
    expect(r.exitCode, `gw ${args.join(" ")}\n${r.stdout}${r.stderr}`).toBe(0);
  }
  expect(Bun.spawnSync(["bun", MAIN, "show", "acme/lookalikes-01"], { env, cwd: root }).stdout.toString()).toContain("done");
}, 120_000);
