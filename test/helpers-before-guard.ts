import { plugin } from "bun";
import { readFileSync } from "node:fs";

/**
 * Preloaded into a child `gw` (BUN_OPTIONS), it makes that one act like a gw from before the test guard (ORCHID-752):
 * only the rule about invented events is asked before a test.
 */
plugin({
  name: "before-the-test-guard",
  setup(build) {
    build.onLoad({ filter: /src\/core\/test-guard\.ts$/ }, ({ path }) => {
      const own = "export function testRefusal(call: TestCall, guard: TestGuard): TestRefusal | null {";
      const source = readFileSync(path, "utf8");
      if (!source.includes(own)) throw new Error("test-guard.ts no longer declares testRefusal the way this helper replaces it");
      return { loader: "ts", contents: source.replace(own, `${own}\n  return guard.also?.(guard.read) ?? null;`) };
    });
  },
});
