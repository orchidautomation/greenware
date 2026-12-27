/**
 * Preloaded into a real `gw` (`bun --preload`): kill -9 at one write to the files that say what a person was shown.
 * GW_TEST_KILL is `<n>` (in place of the nth such write) or `<n>+` (right after it).
 */
import { readFileSync } from "node:fs";

const [n, after] = [Number.parseInt(process.env.GW_TEST_KILL ?? "0", 10), process.env.GW_TEST_KILL?.endsWith("+")];
let seen = 0;
(globalThis as Record<string, unknown>).__killAt = (path: string, write: () => void) => {
  if (!/\.greenware\/gate-(?:preview|review)/.test(path)) return write();
  if (++seen !== n) return write();
  if (after) write();
  process.kill(process.pid, "SIGKILL");
};
Bun.plugin({
  name: "kill",
  setup(build) {
    build.onLoad({ filter: /src\/core\/fsutil\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      const contents = source.replace("  renameSync(tmp, path);\n", "  (globalThis as any).__killAt(path, () => renameSync(tmp, path));\n");
      if (contents === source) throw new Error("writeAtomic no longer ends in that rename");
      return { contents, loader: "ts" };
    });
  },
});
