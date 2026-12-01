/**
 * Greenware's Herdr key bindings: how they sit against what a person's Herdr config already binds, and where
 * a key acts. Herdr keeps the first binding of a key and disables later ones, so a Greenware key that collides
 * with another plugin's (herdr-projects binds prefix+a) silently does nothing. Nothing here edits the config.
 */
import { type Factory, FactoryError, listClients } from "../core/factory.ts";
import { listPlays, loadPlay, parseRef, refString } from "../core/play.ts";
import { UsageError } from "../core/fsutil.ts";

export interface GreenwareKey {
  key: string;
  action: string;
  description: string;
}

// prefix+g is Herdr's goto, so gates sit on y. prefix+a is herdr-projects' popup, so the inbox sits on u.
// scripts/install.sh carries the same list; test/herdr-keys.test.ts keeps the two in step.
export const GREENWARE_KEYS: readonly GreenwareKey[] = [
  { key: "prefix+i", action: "idea", description: "new idea" },
  { key: "prefix+u", action: "inbox", description: "answer questions" },
  { key: "prefix+y", action: "gates", description: "review gates" },
  { key: "prefix+m", action: "board", description: "board" },
];

export interface Binding {
  key: string;
  /** `keys.command[n]` for a command binding, `keys.<name>` for a built-in action. */
  where: string;
  /** The plugin action a command binding runs, when it has one. */
  command?: string;
}

const unquote = (v: string): string | undefined => /^"([^"]*)"/.exec(v.trim())?.[1];

/** Every key binding in a Herdr config.toml, in file order: `[keys]` actions and `[[keys.command]]` entries. */
export function configBindings(text: string): Binding[] {
  const out: Binding[] = [];
  let table = "";
  let commandIndex = -1;
  let current: Binding | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const header = /^\[\[?\s*([^\]]+?)\s*\]\]?/.exec(line);
    if (header) {
      table = header[1]!;
      current = undefined;
      if (line.startsWith("[[") && table === "keys.command") commandIndex++;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, name, value] = kv;
    const str = unquote(value!);
    if (table === "keys" && str) out.push({ key: str, where: `keys.${name}` });
    else if (table === "keys.command") {
      if (!current) {
        current = { key: "", where: `keys.command[${commandIndex}]` };
        out.push(current);
      }
      if (name === "key" && str) current.key = str;
      if (name === "command" && str) current.command = str;
    }
  }
  return out.filter((b) => b.key);
}

const isGreenware = (b: Binding) => b.command?.startsWith("greenware.") ?? false;

/** Keys something other than Greenware already binds, with what binds them. */
export function takenKeys(text: string): Map<string, Binding> {
  const taken = new Map<string, Binding>();
  for (const b of configBindings(text)) if (!isGreenware(b) && !taken.has(b.key)) taken.set(b.key, b);
  return taken;
}

/** Greenware bindings Herdr disables because an earlier binding already holds the key. */
export function shadowedGreenwareKeys(text: string): { binding: Binding; by: Binding }[] {
  const first = new Map<string, Binding>();
  const out: { binding: Binding; by: Binding }[] = [];
  for (const b of configBindings(text)) {
    const holder = first.get(b.key);
    if (!holder) first.set(b.key, b);
    else if (isGreenware(b) && holder !== b) out.push({ binding: b, by: holder });
  }
  return out;
}

/** The TOML for Greenware's keys, leaving out any key in `taken`. */
export function keysSnippet(taken: ReadonlySet<string> = new Set()): string {
  return GREENWARE_KEYS.filter((k) => !taken.has(k.key))
    .map((k) => `[[keys.command]]\nkey = "${k.key}"\ntype = "plugin_action"\ncommand = "greenware.${k.action}"\ndescription = "Greenware: ${k.description}"`)
    .join("\n\n");
}


/**
 * Where a key was pressed, from the context Herdr hands a plugin action (HERDR_PLUGIN_CONTEXT_JSON, Herdr's
 * PluginInvocationContext). Null when there is none (a terminal, an older Herdr) or it doesn't parse.
 */
export interface KeyContext {
  workspaceId?: string;
  workspaceLabel?: string;
  tabId?: string;
  tabLabel?: string;
}

export function keyContext(env: Record<string, string | undefined> = process.env): KeyContext | null {
  let ctx: Record<string, unknown>;
  try {
    ctx = JSON.parse(env.HERDR_PLUGIN_CONTEXT_JSON ?? "null") as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!ctx || typeof ctx !== "object") return null;
  const str = (k: string) => (typeof ctx[k] === "string" && ctx[k] ? (ctx[k] as string) : undefined);
  return { workspaceId: str("workspace_id"), workspaceLabel: str("workspace_label"), tabId: str("tab_id"), tabLabel: str("tab_label") };
}

/** What a key acts on: one play (its tab), one client (its gw:<client> workspace), or the whole factory. */
export type KeyScope = { kind: "factory" } | { kind: "client"; client: string } | { kind: "play"; client: string; play: string };

export const FACTORY: KeyScope = { kind: "factory" };

/** The env var `open-pane` hands a popup its scope in (`acme` or `acme/la-01`); unset or empty is the factory. */
export const SCOPE_ENV = "GW_HERDR_SCOPE";

/** A scope as text: "" (factory), "acme", "acme/la-01". */
export function scopeText(s: KeyScope): string {
  return s.kind === "factory" ? "" : s.kind === "client" ? s.client : s.play;
}

/** The client a scope belongs to, if any. */
export const scopeClient = (s: KeyScope): string | undefined => (s.kind === "factory" ? undefined : s.client);

/**
 * Where a key was pressed, as a scope. A play's tab is matched on the ids Greenware recorded when it opened the tab.
 * Herdr ids repeat across sessions ("w1:t2" exists in every one), so the labels Herdr reports must agree too
 * (workspace gw:<client>, tab <play id>): a same-numbered tab in another session is not that play's. A gw:<client>
 * workspace is that client. Anything else, or no context, is the whole factory.
 */
export function keyScope(f: Factory, ctx: KeyContext | null): KeyScope {
  if (!ctx) return FACTORY;
  const labelClient = /^gw:(.+)$/.exec(ctx.workspaceLabel ?? "")?.[1];
  const client = labelClient && listClients(f).includes(labelClient) ? labelClient : undefined;
  if (ctx.tabId) {
    const play = listPlays(f, client).find(
      (p) =>
        p.herdr.tabId === ctx.tabId &&
        (!ctx.workspaceId || p.herdr.workspaceId === ctx.workspaceId) &&
        (!ctx.workspaceLabel || ctx.workspaceLabel === `gw:${p.client}`) &&
        (!ctx.tabLabel || ctx.tabLabel === p.id),
    );
    if (play) return { kind: "play", client: play.client, play: refString(play) };
  }
  return client ? { kind: "client", client } : FACTORY;
}

/** A scope a person or `open-pane` typed (`acme`, `acme/la-01`, or nothing), checked against the factory. */
export function parseScope(f: Factory, text: string | undefined): KeyScope {
  const t = (text ?? "").trim();
  if (!t) return FACTORY;
  if (t.includes("/")) {
    const play = loadPlay(f, parseRef(t)); // an unknown play is an error, not the whole factory
    return { kind: "play", client: play.client, play: refString(play) };
  }
  if (!listClients(f).includes(t)) throw new UsageError(`No client ${t}. Scope a popup to a client id or <client>/<play> (gw client list).`);
  return { kind: "client", client: t };
}

/** The popup's scope from GW_HERDR_SCOPE; a scope that no longer resolves (play removed) falls back to the factory, said once. */
export function envScope(f: Factory, env: Record<string, string | undefined> = process.env): { scope: KeyScope; note?: string } {
  const text = env[SCOPE_ENV];
  try {
    return { scope: parseScope(f, text) };
  } catch (e) {
    if (!(e instanceof FactoryError) && !(e instanceof UsageError)) throw e;
    return { scope: FACTORY, note: `${text} isn't in this factory any more, so this covers every play.` };
  }
}
