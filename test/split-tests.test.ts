import { expect, test } from "bun:test";
import { join } from "node:path";
import { trackedFiles } from "../scripts/ci/select-tests.ts";
import { allTests, splitTests } from "../scripts/ci/split-tests.ts";

const ROOT = join(import.meta.dir, "..");
const sorted = (files: string[]) => [...files].sort();

/** CI's parts together run each test file once, whatever is selected (.github/workflows/ci.yml). */
test("the parts together hold every test file of the repository exactly once", () => {
  const all = allTests(ROOT);
  expect(all).toEqual(expect.arrayContaining(trackedFiles(ROOT).filter((x) => /\.test\.tsx?$/.test(x)).map((x) => `./${x}`)));
  for (const parts of [1, 2, 7, 10, 13]) {
    const split = splitTests(all, parts);
    expect(split).toHaveLength(parts);
    expect(sorted(split.flat())).toEqual(sorted(all));
    expect(split.filter((x) => !x.length)).toEqual([]);
  }
});

test("each part's own run names the same split, and one that would be empty fails instead of running everything", () => {
  const some = ["./test/publish-lists.test.ts", "./test/new-one.test.ts", "./test/idle-views.test.tsx"];
  const part = (which: string, ...files: string[]) => {
    const r = Bun.spawnSync([process.execPath, join(ROOT, "scripts", "ci", "split-tests.ts"), which, ...files], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, files: r.stdout.toString().split("\n").filter(Boolean) };
  };
  const [one, two] = [part("1/2", ...some), part("2/2", ...[...some].reverse())];
  expect([one.code, two.code]).toEqual([0, 0]);
  expect(sorted([...one.files, ...two.files])).toEqual(sorted(some));
  expect(sorted([1, 2, 3].flatMap((n) => part(`${n}/3`, "all").files))).toEqual(sorted(allTests(ROOT)));
  for (const [which, files] of [["4/4", some], ["1/1", []], ["", some], ["3/2", some]] as const) expect([which, part(which, ...files)]).toEqual([which, { code: 1, files: [] }]);
});
