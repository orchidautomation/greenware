import { CONNECTIONS, oneLineOf, type OpenTodo } from "./open-settings.ts";

/**
 * What a person's to-do brings back (ORCHID-770). The plan declares it: a `setting`, which is the value the workflow
 * reads, or `brings`: "nothing" or "secret". A plan from before that says neither, and no words are read for it: the
 * person is asked when they close the to-do.
 */
export type Brings = "value" | "nothing" | "secret" | "unsaid";

type Asked = Pick<OpenTodo, "what" | "reason" | "setting" | "brings">;

export const appName = (app: string) => app.replace(/-key-pair$/, "").replace(/-/g, "[ -]?");
const clause = (s: string) => oneLineOf(s).replace(/[.\s]+$/, "");

/**
 * Whether a to-do asks for nothing beyond what a read of Clay proves: that the app is connected, or that Clay is logged
 * in. It must be that sentence and no other. Any other text may ask for more, so it stays the person's to confirm.
 */
export function readProvesIt(x: Pick<Asked, "what" | "reason" | "setting">, app: string | null): boolean {
  if (x.setting) return false;
  const said = clause(x.what);
  return app ? new RegExp(`^connect (?:the |your )?${appName(app)}(?: account)?(?: (?:in|to) clay)?$`, "i").test(said) : x.reason === "clay_login" && /^(?:log|sign) in to clay$/i.test(said);
}

export function bringsOf(x: Asked & { engine?: unknown; savedLists?: unknown }): Brings {
  if (x.setting) return "value";
  if (x.brings) return x.brings;
  // The engine's own, or a to-do that is one whole sentence about a connection or a login.
  return x.engine || x.savedLists || readProvesIt(x, null) || CONNECTIONS.some((app) => readProvesIt(x, app)) ? "nothing" : "unsaid";
}

/** What a printed command takes the person's answer with. */
export const ANSWER = "--value '<your answer>'";
/** Where a credential goes. gw records none, whatever the plan says. */
export const SECRET_PLACE = "a password, key or token goes into a connection in Clay (Settings > Connections), never to gw or into chat";
/** Said beside a to-do whose plan doesn't say whether it brings a value back. */
export const UNSAID = `the plan doesn't say whether it brings a value back: if it does, add ${ANSWER}; if not, add --no-value (${SECRET_PLACE})`;
