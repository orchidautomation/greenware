/**
 * Greenware's Herdr key bindings, and how they sit against what a person's Herdr config already binds.
 * Herdr keeps the first binding of a key and disables later ones, so a Greenware key that collides with
 * another plugin's (herdr-projects binds prefix+a) silently does nothing. Nothing here edits the config.
 */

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

