import { ClayTwin } from "../../src/clay/twin.ts";

const [root, who, startAt] = process.argv.slice(2);
const twin = new ClayTwin(root!);
while (Date.now() < Number(startAt)) {}
let failed = 0;
for (let i = 0; i < 25; i++) {
  const r = twin.exec(["audiences", "fields", "create", "--entity-type", "companies", "--name", `field ${who} ${i}`], process.cwd());
  if (r?.exitCode !== 0) failed++;
}
process.exit(failed ? 1 : 0);
