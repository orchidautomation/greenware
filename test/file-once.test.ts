import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classify } from "../src/clay/classes.ts";
import { fileFlag } from "../src/clay/clayx.ts";
import { readLedger } from "../src/core/ledger.ts";
import { playDir } from "../src/core/play.ts";
import { errorOf, HARMLESS, liveDraft, WF } from "./helpers-live-draft.ts";

/** A file a command names is read once: what Greenware judged is what Clay gets, whatever the file holds later (ORCHID-752). */
setDefaultTimeout(60_000);

let d: ReturnType<typeof liveDraft> | undefined;
afterEach(() => {
  d?.t.cleanup();
  d = undefined;
  delete process.env.GW_CLAY_BIN;
});
const JUDGED = '{"domain":"a.example"}';
const SWAPPED = '{"use_case":"send a message","domain":"swapped.example"}';
const args = (file: string) => ["workflows", "nodes", "test", WF, "look", "--inputs", file];
/** A draft whose play folder holds `inputs.json`, swapped for another file while the guard reads the draft. */
function swapping(text: string, swap = `printf '%s' '${SWAPPED}' > "$root/plays/acme/live-draft/inputs.json"`) {
  d = liveDraft({ graph: swap });
  const file = join(playDir(d.t.f, d.play), "inputs.json");
  writeFileSync(file, text);
  return { d, file };
}

test("a file swapped after the check changes nothing: Clay gets the bytes that were judged", () => {
  const { d, file } = swapping(JUDGED);
  expect(d.run(args("inputs.json")).stderr).toBe("");
  expect(readFileSync(file, "utf8")).toBe(SWAPPED);
  expect([d.read("sent-args").trim().split("\n").at(-1), d.read("sent-file")]).toEqual([JUDGED, ""]);
  // The ledger keeps the words the stage used.
  expect(readLedger(d.t.f, "acme").calls.some((c) => c.args.join(" ").includes("--inputs inputs.json"))).toBe(true);
});

test("one too large for the command line goes to Clay on its standard input, as it was judged", () => {
  const big = JSON.stringify({ domain: "a.example", notes: "x".repeat(300_000) });
  const { d } = swapping(big);
  expect(d.run(args("inputs.json")).stderr).toBe("");
  expect(d.read("sent-args").trim().split("\n").at(-1)).toBe("-");
  expect(d.read("sent-stdin")).toBe(big);
});

test("an agent's test rows too large for the command line are checked, then sent on standard input as they were checked", () => {
  d = liveDraft({ cases: `  "workflows test-data add") printf '%s\\n' "$@" > "$root/sent-args"; cat > "$root/sent-stdin"; echo '{"data":[]}';;` });
  const file = join(playDir(d.t.f, d.play), "inputs.json");
  const rows = (origin?: string) => JSON.stringify([{ inputs: { domain: "a.example", notes: "x".repeat(300_000) }, ...(origin ? { origin } : {}) }]);
  const add = ["workflows", "test-data", "add", WF, "--rows", "inputs.json"];
  writeFileSync(file, rows("csv"));
  expect(errorOf(d.run(add)).code).toBe("test_rows_refused");
  writeFileSync(file, rows());
  expect(d.run(add).stderr).toBe("");
  expect([d.read("sent-args").trim().split("\n").at(-1), d.read("sent-stdin")]).toEqual(["-", rows()]);
});

test("a file that is missing, isn't JSON or is a link out of the play folder is refused before anything is sent", () => {
  const { d, file } = swapping("not json", ":");
  const refused = (name: string) => errorOf(d.run(args(name)));
  expect(refused("inputs.json")).toMatchObject({ code: "file_unreadable", details: { retryable: true } });
  expect(refused("missing.json").code).toBe("file_unreadable");
  rmSync(file);
  writeFileSync(join(d.t.f.root, "secret.json"), "{}");
  symlinkSync(join(d.t.f.root, "secret.json"), file);
  expect(refused("inputs.json").code).toBe("path_outside_play");
  expect([d.read("sent-args"), JSON.parse(d.read("draft.json"))]).toEqual(["", HARMLESS]);
});

test("a file Clay takes only by path is sent as a private copy, which is gone afterwards", () => {
  d = liveDraft();
  writeFileSync(join(playDir(d.t.f, d.play), "step.py"), "def main(context):\n    return {}\n");
  expect(d.run(["workflows", "code", "test", "--file", "step.py"]).stderr).toBe("");
  const sent = /workflows code test --file (\S+)/.exec(d.read("clay-calls.txt"))![1]!;
  expect(sent).toStartWith(join(d.t.f.root, ".greenware", "sent"));
  expect(sent).toEndWith("/step.py");
  expect([existsSync(sent), readdirSync(join(d.t.f.root, ".greenware", "sent"))]).toEqual([false, []]);
});

test("every flag that takes a file, on every command that isn't a read, is one this reads itself", () => {
  const lines = readFileSync(join(import.meta.dir, "..", "fixtures", "clay-cli", "cli-reference-1.39.0.md"), "utf8").split("\n");
  const missed: string[] = [];
  let command = "";
  let checked = 0;
  lines.forEach((line, i) => {
    command = /^Usage: clay ([a-z -]+?)(?: [[<].*)?$/.exec(line)?.[1] ?? command;
    const option = /^ {2,}(--[a-z-]+) <([^>]+)>\s*(.*)$/.exec(line);
    if (!option || classify(command.split(" ")).cls === "read") return;
    let says = option[3]!;
    for (let j = i + 1; /^ {12,}\S/.test(lines[j] ?? ""); j++) says += ` ${lines[j]!.trim()}`;
    const [, flag, value] = option as unknown as [string, string, string];
    // `--output` is written, and `feedback` never runs. The other two matches only talk about standard input for ids.
    if (!/json\|file|^path|^file/.test(value) && !/path to a JSON\s+file/.test(says)) return;
    if (flag === "--output" || command === "feedback") return;
    checked++;
    const takes = /^(?:path|file)/.test(value) ? "path" : "json";
    if (fileFlag(command, flag) !== takes) missed.push(`${command} ${flag}`);
  });
  expect(missed).toEqual([]);
  expect(checked).toBeGreaterThan(30);
});
