/** Actions simulated Clay doesn't list, for the tests that build with them. Loaded with `bun --preload` in every `gw` the build starts. */
import { twinCatalog } from "../src/clay/twin.ts";

const input = (name: string, required = false) => ({ name, required, type: "text" });
export const HTTP = "4299091f-3cd3-4d68-b198-0143575f471d";
export const MAIL = "00000000-0000-4000-8000-00000000a11a";
const cat = twinCatalog();
if (!cat.actions.some((a) => a.packageId === HTTP)) {
  cat.actions.push(
    { packageId: HTTP, actionKey: "http-api-v2", displayName: "HTTP API", inputParameters: [input("method", true), input("url", true), input("body")], outputParameters: [] },
    { packageId: MAIL, actionKey: "send-email", displayName: "Send email", inputParameters: [input("to", true), input("subject"), input("body")], outputParameters: [] },
  );
  cat.functions.push({ id: "t_notify", kind: "table_function", name: "notify", source: "custom", inputSchema: { required: ["domain"] }, outputSchema: { type: "object", properties: {} } });
}
