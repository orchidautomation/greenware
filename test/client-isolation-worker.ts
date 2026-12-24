/**
 * One of several processes changing one client's files at once (test/client-isolation.test.ts): waits for the shared
 * start time, then records a standard, a decision, a field mapping and an acknowledgement, `rounds` times.
 */
import { decide } from "../src/core/decisions.ts";
import { loadFactory } from "../src/core/factory.ts";
import { acknowledge } from "../src/core/inbox-acks.ts";
import type { InboxItem } from "../src/core/inbox.ts";
import { setStandard } from "../src/core/standards.ts";

const [root, who, startAt, rounds] = process.argv.slice(2);
const f = loadFactory(root!);
while (Date.now() < Number(startAt)) {}
for (let i = 0; i < Number(rounds); i++) {
  setStandard(f, "acme", { key: `rule.${who}${i}`, rule: `Rule ${who}${i} must hold`, by: who });
  decide(f, "acme", { key: `choice.${who}${i}`, value: `value ${who}${i}`, by: who });
  decide(f, "acme", { key: `fields.concept_${who}${i}`, value: "none", by: who });
  acknowledge(f, { client: "acme", key: `item-${who}${i}`, title: "a failed run" } as InboxItem, "Fixed overnight by the CRM team", { by: who });
}
