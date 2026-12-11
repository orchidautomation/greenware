import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import catalog from "../src/clay/commands.json" with { type: "json" };
import { ClayTwin } from "../src/clay/twin.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

interface Recording {
  version: string;
  commands: Record<string, unknown>;
  probes: { argv: string[]; exit: number; code: string; message: string }[];
}
const read = (file: string) => JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures", "twin", file), "utf8")) as Recording;
const recording = read(`clay-${catalog.version}.json`);
/** Every checked-in recording: the pinned CLI's, and any release the twin models ahead of the pin (ORCHID 573). */
const recordings = readdirSync(join(PACKAGE_ROOT, "fixtures", "twin")).filter((f) => /^clay-\d+\.\d+\.\d+\.json$/.test(f)).map(read);

test("the twin's recording is of the pinned Clay CLI", () => {
  expect(recording.version).toBe(catalog.version);
  expect(recording.probes.length).toBeGreaterThan(50);
  expect(recordings.map((r) => r.version)).toContain("1.32.0");
});

for (const rec of recordings) {
  test(`a twin of Clay ${rec.version} refuses every call that CLI refuses before a request, with its exit code and message`, () => {
    const twin = new ClayTwin(t.f.root, { cliVersion: rec.version });
    const differences = rec.probes.flatMap((probe) => {
      const r = twin.exec(probe.argv, t.f.root);
      const error = r?.stderr ? (JSON.parse(r.stderr) as { error: { code: string; message: string } }).error : undefined;
      return r?.exitCode === probe.exit && error?.code === probe.code && error.message === probe.message
        ? []
        : [`${probe.argv.join(" ")}\n  live: ${probe.exit} ${probe.code}: ${probe.message}\n  twin: ${r?.exitCode} ${error?.code}: ${error?.message}`];
    });
    expect(differences).toEqual([]);
  });
}
