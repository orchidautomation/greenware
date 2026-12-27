import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Factory } from "./factory.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { sha256 } from "./fsutil.ts";
import { verifyRecord } from "./integrity.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { personRowInputs, personRowFiles } from "./test-rows.ts";

/**
 * Which `test-rows/*.csv` files are a person's word (ORCHID-739). A stage's agent can write in the play folder, and what
 * it changed there is put back when it ends (guardPersonRows). So Greenware notes each file as a stage starts, outside
 * the play folder, and a file counts as the person's only while it still is that one. A change that showed up after a
 * run nobody saw the end of may be the agent's, so that text never counts.
 */

export const NotedRows = z.object({ play: z.string(), files: z.record(z.string(), z.string()), doubted: z.array(z.string()), open: z.boolean(), mac: z.string().optional() });
type Noted = z.infer<typeof NotedRows>;

const notedPath = (f: Factory, ref: PlayRef) => join(f.root, ".greenware", "person-rows", `${sha256([refString(ref)])}.json`);
const hashOf = (text: string) => sha256([text]);

function load(f: Factory, ref: PlayRef): Noted | null {
  const p = notedPath(f, ref);
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    const parsed = NotedRows.safeParse(raw);
    return verifyRecord(f.root, raw) && parsed.success && parsed.data.play === refString(ref) ? parsed.data : null;
  } catch {
    return null;
  }
}
const save = (f: Factory, ref: PlayRef, { mac, ...noted }: Noted) => void writeSignedRecord(f, notedPath(f, ref), "person-rows.json", noted);

/** As a stage starts: the files it finds are the person's, but for the ones an earlier run may have left. */
export function notePersonRows(f: Factory, ref: PlayRef, files: ReadonlyMap<string, string>): void {
  const before = load(f, ref);
  if (!before && !files.size) return;
  // With no note of an earlier stage, a file that is older than the end of one may be that stage's.
  const ended = Math.max(0, ...loadPlay(f, ref).attempts.flatMap((a) => (a.endedAt ? [Date.parse(a.endedAt)] : [])));
  const doubted = new Set(before?.doubted);
  for (const [name, text] of files) {
    const hash = hashOf(text);
    if (before ? before.open && before.files[name] !== hash : statSync(join(playDir(f, ref), "test-rows", name)).ctimeMs <= ended) doubted.add(hash);
  }
  save(f, ref, { play: refString(ref), files: Object.fromEntries([...files].map(([name, text]) => [name, hashOf(text)])), doubted: [...doubted], open: true });
}

/** Once the stage's changes are undone: what changes after this is a person's again. */
export function closePersonRows(f: Factory, ref: PlayRef): void {
  const noted = load(f, ref);
  if (noted?.open) save(f, ref, { ...noted, open: false });
}

/** The file names whose text is still exactly what the person saved. */
export function personFiles(f: Factory, ref: PlayRef): Map<string, string> {
  const noted = load(f, ref);
  if (!noted) return new Map();
  return new Map([...personRowFiles(playDir(f, ref))].filter(([name, text]) => noted.files[name] === hashOf(text) && !noted.doubted.includes(hashOf(text))));
}

const said = (v: unknown) => (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "").trim());

/** Whether a test row's inputs are, word for word, a row of a file that is still the person's. */
export function personRowTest(f: Factory, ref: PlayRef): (inputs: unknown) => boolean {
  const rows = [...personFiles(f, ref).values()].flatMap(personRowInputs).filter((r) => Object.values(r).some(Boolean));
  return (inputs) => !!inputs && typeof inputs === "object" && !Array.isArray(inputs) && rows.some((row) => {
    const have = inputs as Record<string, unknown>;
    return [...new Set([...Object.keys(row), ...Object.keys(have).map((k) => k.trim())])].every((k) => said(have[k] ?? Object.entries(have).find(([x]) => x.trim() === k)?.[1]) === said(row[k]));
  });
}
