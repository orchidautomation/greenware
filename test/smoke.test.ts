import { expect, test } from "bun:test";
import { VERSION } from "../src/version.ts";

test("package version is semver", () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});
