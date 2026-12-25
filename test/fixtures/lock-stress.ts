/**
 * One of several processes taking the same lock over and over (test/lock-race.test.ts starts them).
 * lock-stress.ts <lease.ts | twin-store.ts> <folder> <until, epoch ms> [crash]: prints {"took", "overlaps"}; with `crash` it exits while holding.
 */
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [module, root, until, crash] = process.argv.slice(2) as [string, string, string, string?];
const lib = (await import(module)) as Partial<typeof import("../../src/core/lease.ts") & typeof import("../../src/clay/twin-store.ts")>;
const ref = { client: "acme", id: "p1" };
const inside = join(root, "inside");
const count = join(root, "count");
mkdirSync(root, { recursive: true });
let took = 0;
let overlaps = 0;

/** What only one process at a time may do: a file only one can create, and a count that loses an addition if two make one. */
function work(): void {
  let fd: number | null = null;
  try {
    fd = openSync(inside, "wx");
  } catch {
    overlaps++;
  }
  let n = 0;
  try {
    n = Number(readFileSync(count, "utf8"));
  } catch {
    /* the first */
  }
  writeFileSync(count, String(n + 1));
  took++;
  if (fd !== null) {
    closeSync(fd);
    rmSync(inside, { force: true });
  }
}

const end = () => {
  console.log(JSON.stringify({ took, overlaps }));
  process.exit(0);
};
const last = () => crash !== undefined && took >= 5;

while (Date.now() < Number(until)) {
  if (lib.withTwinLock) {
    lib.withTwinLock(join(root, "twin.lock"), () => {
      work();
      if (last()) end();
    });
  } else {
    const lease = lib.acquireLease!({ root } as never, ref, `run-${process.pid}-${took}`);
    if ("busy" in lease) continue;
    work();
    if (last()) end();
    lease.release();
  }
}
end();
