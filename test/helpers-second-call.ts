import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { loadClient, loadFactory } from "../src/core/factory.ts";

/** One more Build call on the same factory, from a process of its own: `<factory root> <args as JSON>`. */
const [root, args] = process.argv.slice(2) as [string, string];
const factory = loadFactory(root);
factory.config.clay = "live";
const r = clayx(JSON.parse(args), { factory, client: loadClient(factory, "acme"), play: { client: "acme", id: "live-draft" }, stage: "build", mode: "live", draftWaitMs: 300 });
writeFileSync(join(root, "other.json"), JSON.stringify({ exitCode: r.exitCode, stderr: r.stderr }));
