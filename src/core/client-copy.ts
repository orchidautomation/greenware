import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { z } from "zod";
import { clayConfigHome, clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { readJson, writeJson, writesOnlyIn } from "./fsutil.ts";
import { hostName, pidAlive, procStartTime } from "./lease.ts";

/**
 * A scratch copy of one client's files, to work out what an approval would save before anybody says yes (ORCHID-763).
 * Whatever is a link in the client's folder is a file or folder of its own here, and nothing that runs on the copy may
 * write outside it: a preview that saved for real would be a yes nobody gave.
 */

const Owner = z.object({ pid: z.number().int().positive(), host: z.string(), start: z.string().nullable() });
const OWNER = "preview.json";
/** What `mkdtemp` makes of `preview-<pid>-`. */
const NAME = /^preview-(\d+)-[A-Za-z0-9]{6}$/;

const within = (path: string, folder: string) => path === folder || path.startsWith(folder + sep);
const real = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null; // a link to nothing
  }
};

/** Copy a file or folder as what its links point to. Left out: hidden entries, `login`, links to nothing, and links back to a folder it is in. */
function copyReal(from: string, to: string, login: string | null, inside: readonly string[] = []): void {
  const at = real(from);
  if (!at || (login && within(at, login)) || at.split(sep).includes(".clay")) return;
  if (inside.length && lstatSync(from).isSymbolicLink() && (basename(at).startsWith(".") || (within(at, inside[0]!) && relative(inside[0]!, at).split(sep).some((x) => x.startsWith("."))))) return;
  const stat = statSync(at);
  if (stat.isFile()) {
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(at, to);
  } else if (stat.isDirectory() && !inside.some((x) => within(x, at))) {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(at)) if (!name.startsWith(".")) copyReal(join(at, name), join(to, name), login, [...inside, at]);
  }
}

/** Copies left by a gw that was stopped before it could remove its own: they hold holdouts and suppression lists. One whose process may still run stays. */
export function clearOldCopies(f: Factory): void {
  const scratch = join(f.root, ".greenware");
  if (!existsSync(scratch)) return;
  for (const name of readdirSync(scratch)) {
    const path = join(scratch, name);
    if (!NAME.test(name) || !lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
    try {
      const owner = readJson(join(path, OWNER), Owner);
      const now = pidAlive(owner.pid) ? procStartTime(owner.pid) : null;
      const gone = owner.host === hostName() && String(owner.pid) === NAME.exec(name)![1] && (!pidAlive(owner.pid) || (!!owner.start && !!now && now !== owner.start));
      if (gone) rmSync(path, { recursive: true, force: true });
    } catch {
      // Nobody knows whose it is, or another gw is removing it.
    }
  }
}

/** The client's folder can't be copied, so what a yes would save can't be shown. It says nothing about the words a person typed. */
export class CopyError extends FactoryError {}

/** Runs `work` on a copy of the client, which is gone afterwards. `parts`: folders of this machine's notes under `.greenware` that it reads. */
export function onCopy<T>(f: Factory, clientId: string, parts: readonly string[], work: (copy: Factory) => T): T {
  clearOldCopies(f);
  const from = realpathSync(clientDir(f, clientId));
  const home = clayConfigHome(f, loadClient(f, clientId));
  const login = real(home) ?? home;
  if (within(from, login)) throw new CopyError(`clients/${clientId}/client.yaml keeps the client's Clay login among its other files (clayConfigHome), so gw can't work on a copy of them. Give the login a folder of its own, such as .clay, and sign in again.`);
  const scratch = join(f.root, ".greenware");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, `preview-${process.pid}-`)));
  try {
    writeJson(join(root, OWNER), { pid: process.pid, host: hostName(), start: procStartTime(process.pid) });
    copyReal(from, join(root, "clients", clientId), login);
    for (const part of parts) for (const name of [clientId, `${clientId}.json`]) copyReal(join(scratch, part, name), join(root, ".greenware", part, name), login);
    return writesOnlyIn(root, () => work({ ...f, root }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
