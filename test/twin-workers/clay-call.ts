import { clayx } from "../../src/clay/clayx.ts";
import { loadClient, loadFactory } from "../../src/core/factory.ts";

// One Build-stage Clay call for acme/<play>, in its own process, so a test can kill it mid-call.
const [root, play, ...args] = process.argv.slice(2);
const f = loadFactory(root!);
const r = clayx(args, { factory: f, client: loadClient(f, "acme"), stage: "build", play: { client: "acme", id: play! }, mode: "twin" });
console.log(`exit ${r.exitCode}`);
