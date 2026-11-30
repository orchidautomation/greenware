import { loadFactory } from "../../src/core/factory.ts";
import { decideGate } from "../../src/core/gates.ts";

const [root, id, startAt] = process.argv.slice(2);
const f = loadFactory(root!);
while (Date.now() < Number(startAt)) {}
try {
  decideGate(f, { client: "acme", id: id! }, { gate: "A", decision: "approved" });
  console.log("approved");
} catch (e) {
  console.log("failed: " + (e as Error).message.slice(0, 200));
}
