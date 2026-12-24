import { twinCatalog } from "../src/clay/twin.ts";

/** Takes app connections out of simulated Clay's workspace, which has the common ones. Call the answer to put them back. */
export function twinWithout(...apps: string[]): () => void {
  const catalog = twinCatalog();
  const all = catalog.appAccounts;
  catalog.appAccounts = all.filter((x) => !apps.includes(x.app));
  return () => { catalog.appAccounts = all; };
}
