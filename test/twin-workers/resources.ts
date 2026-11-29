import { addResource } from "../../src/clay/resources.ts";
import { loadClient, loadFactory } from "../../src/core/factory.ts";

const [root, who, startAt] = process.argv.slice(2);
const f = loadFactory(root!);
const client = loadClient(f, "acme");
while (Date.now() < Number(startAt)) {}
for (let i = 0; i < 25; i++) {
  addResource(f, client, { kind: "workflow", id: `wf_${who}_${i}`, name: "w", createdAt: new Date().toISOString(), stage: "build", play: `acme/${who}`, workspaceId: "ws_demo", mode: "twin" });
}
