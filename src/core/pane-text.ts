import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Factory } from "./factory.ts";
import { writeAtomic } from "./fsutil.ts";
import { type PlayRef, playDirs } from "./play.ts";
import { findSecrets } from "./secrets.ts";
import type { StageId } from "./schemas.ts";

/**
 * What a stage's Herdr pane showed, kept once the pane closes (ORCHID-781). Verify's pane can show holdout rows, which no
 * other stage may read and which can be personal data. So these files are never in the play's folder: they are in the
 * factory's private .greenware folder, which every stage and the maestro are denied (runner/stage-policy.ts) and git
 * leaves out, readable by their owner only, and gone once the play is done (words somebody hadn't sent: after two weeks).
 */
const root = (f: Pick<Factory, "root">) => join(f.root, ".greenware", "panes");
const folder = (ref: PlayRef) => `${ref.client}--${ref.id}`;
export const paneTextDir = (f: Pick<Factory, "root">, ref: PlayRef): string => join(root(f), folder(ref));

/** Kept no longer than this, for a play nobody goes on with. */
const KEEP_MS = 14 * 24 * 60 * 60_000;
/** How long the play's window shows words the person hadn't sent. */
const SHOW_UNSENT_MS = 24 * 60 * 60_000;
const UNSENT = ".unsent.txt";

const names = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** Keep what a stage's pane printed, in place of what its earlier attempts did. Null when there was nothing. */
export function savePaneText(f: Factory, ref: PlayRef, stage: StageId, attempt: number, texts: (string | null | undefined)[]): string | null {
  const kept = [...new Set(texts.map((t) => (t ?? "").split("\n").map((l) => l.trimEnd()).join("\n").trim()).filter(Boolean))];
  if (!kept.length) return null;
  const dir = paneTextDir(f, ref);
  const name = `${stage}-${attempt}.txt`;
  for (const old of names(dir)) if (old !== name && new RegExp(`^${stage}-\\d+\\.txt$`).test(old)) rmSync(join(dir, old), { force: true });
  writeAtomic(join(dir, name), `${kept.join("\n\n")}\n`, 0o600);
  return join(dir, name);
}

/** Keep the words somebody had typed to a stage's agent and not sent. `agent` is its name, one per attempt; `about`, what isn't sure or missing. */
export function saveUnsent(f: Factory, ref: PlayRef, agent: string, words: string, about = ""): void {
  writeAtomic(join(paneTextDir(f, ref), `${agent}${UNSENT}`), `${words}\n${about ? `\n[Greenware: ${about}]\n` : ""}`, 0o600);
}
const ABOUT = /\n\n\[Greenware: (.*)\]$/;

/** One unbroken word, wrapped or not, that mixes letters with digits or symbols: a password or key pasted by itself. */
const couldBeKey = (words: string) => {
  const word = words.replace(/\n\s*/g, "");
  return !/\s/.test(word) && /\p{L}/u.test(word) && /[^\p{L}]/u.test(word);
};

/** The words the person hadn't sent when a stage's pane closed, newest first, with the file each is in (from the factory's folder). Null for words that look like a password or key: only the file has them. */
export function unsentWords(f: Factory, ref: PlayRef, now = Date.now()): { words: string | null; about: string | null; file: string }[] {
  const dir = paneTextDir(f, ref);
  return names(dir)
    .filter((n) => n.endsWith(UNSENT))
    .flatMap((n) => {
      try {
        const at = statSync(join(dir, n)).mtimeMs;
        const text = readFileSync(join(dir, n), "utf8").trim();
        return now - at < SHOW_UNSENT_MS ? [{ at, words: text.replace(ABOUT, ""), about: ABOUT.exec(text)?.[1] ?? null, file: relative(f.root, join(dir, n)) }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.at - a.at)
    .map(({ words, about, file }) => ({ words: findSecrets(words).length || couldBeKey(words) ? null : words, about, file }));
}

/** The play is done with: nobody needs what its panes showed. The person's own words stay until the sweep, as they were told. */
export function dropPaneTexts(f: Pick<Factory, "root">, ref: PlayRef): void {
  const dir = paneTextDir(f, ref);
  for (const name of names(dir)) if (!name.endsWith(UNSENT)) rmSync(join(dir, name), { recursive: true, force: true });
  if (!names(dir).length) rmSync(dir, { recursive: true, force: true });
}

/** Remove the texts of plays that are no longer there, and any older than two weeks. Every stage's start does this. */
export function sweepPaneTexts(f: Pick<Factory, "root">, now = Date.now()): void {
  if (!existsSync(root(f))) return;
  const plays = new Set(playDirs(f as Factory).map(folder));
  for (const name of names(root(f))) {
    const dir = join(root(f), name);
    if (!plays.has(name)) {
      rmSync(dir, { recursive: true, force: true });
      continue;
    }
    for (const file of names(dir)) {
      try {
        if (now - statSync(join(dir, file)).mtimeMs > KEEP_MS) rmSync(join(dir, file), { force: true });
      } catch {
        /* gone already */
      }
    }
  }
}
