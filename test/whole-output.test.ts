import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

const CLI = resolve(import.meta.dir, "../src/cli/main.ts");
let t: TempFactory;
afterEach(() => t?.cleanup());

/** `gw clay … <redirect>` in a shell, against a fake Clay whose graph answer is `bytes` long. */
function piped(bytes: number, tail: string, body = "cat big.json") {
  t = tempFactory();
  writeFileSync(join(t.f.root, "big.json"), `${JSON.stringify({ workspace: { id: "ws_demo" }, pad: "é".repeat(bytes / 2) })}\n`);
  const bin = fakeClayBin(t.f.root, `      "workflows list") cd "${t.f.root}"; ${body};;\n`);
  const r = spawnSync("bash", ["-c", `"$0" "$1" clay --client acme workflows list ${tail}; echo "exit \${PIPESTATUS[0]}" >&2`, process.execPath, CLI], {
    cwd: t.f.root,
    encoding: "utf8",
    timeout: 40_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GW_CLAY: "live", GW_CLAY_BIN: bin },
  });
  return { out: r.stdout, err: r.stderr };
}

test("a Clay answer over 64 KB arrives whole when the reader starts late (ORCHID-755)", () => {
  const r = piped(2_000_000, "| (sleep 1; cat)");
  expect(r.err).toContain("exit 0");
  expect(r.out.length).toBeGreaterThan(1_000_000);
  expect((JSON.parse(r.out) as { pad: string }).pad).toBe("é".repeat(1_000_000));
}, 60_000);

test("so does a long error, and Clay's exit code is kept", () => {
  const r = piped(400_000, "2>&1 >/dev/null | (sleep 1; wc -c)", "cat big.json >&2; exit 5");
  expect(r.err).toContain("exit 5");
  expect(Number(r.out.trim())).toBeGreaterThan(400_000);
}, 60_000);

test("a reader that stops early ends the command quietly", () => {
  const r = piped(2_000_000, "| head -c 20");
  expect(r.out).toStartWith('{"workspace"');
  expect(r.err.trim()).toBe("exit 0");
}, 60_000);
