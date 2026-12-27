/** Sends one saved play to GitHub (core/send-save.ts), started by sendLater in a process of its own: `send-save.ts <factory> <client> <play>`. */
import { loadFactory } from "../core/factory.ts";
import { sendSave } from "../core/send-save.ts";

const [root, client, id] = process.argv.slice(2);
if (root && client && id) sendSave(loadFactory(root), { client, id });
