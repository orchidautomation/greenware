/**
 * A copy of the files Gate A approved, kept in the play's own scratch folder (ORCHID-795). A published play is never
 * planned again, so when one of them is damaged and git has no copy either, nothing else could finish the play. The copy
 * is put back only when the files with it give exactly the hash the person approved, so a copy anybody changed is no use.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeSignedRecord } from "./artifacts.ts";
import { withVerdicts } from "./checks.ts";
import type { Factory } from "./factory.ts";
import { moveAsIs, nowIso, readJson, writeAtomic } from "./fsutil.ts";
import { contractDefinitions, gateArtifacts, gateHash, isGateApproved, loadApproval } from "./gates.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { appendEvent, playDir, readEvents, refString } from "./play.ts";
import { Contract, type PlayState, Verification } from "./schemas.ts";
import { reportHash } from "./verify-evidence.ts";

export const ApprovedCopy = z.object({ hash: z.string(), files: z.record(z.string(), z.string()) });
const KEPT = ".greenware/approved";
const copyPath = (dir: string) => join(dir, KEPT, "A.json");
const text = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};
const approvedNames = (play: PlayState): string[] => gateArtifacts(play.deliverable, "A", !!play.workbook).map((x) => x.replace(/\?$/, ""));

/** Written just before the approval it belongs to. Without that approval its hash matches nothing. */
export function keepApproved(f: Factory, play: PlayState, hash: string): void {
  const dir = playDir(f, play);
  const files = approvedNames(play).filter((x) => existsSync(join(dir, x))).flatMap((x) => {
    const bytes = readFileSync(join(dir, x));
    const whole = bytes.toString("utf8");
    return Buffer.from(whole).equals(bytes) ? [[x, whole]] : []; // one that isn't UTF-8 couldn't be put back as it was
  });
  writeSignedRecord(f, copyPath(dir), "approved copy", { hash, files: Object.fromEntries(files) });
}

/** The copy of what this play's Gate A approval signed. Null when there is none, as for a play an older gw approved. */
function copyOf(dir: string, approved: string | undefined, root?: string): z.infer<typeof ApprovedCopy> | null {
  const raw = text(copyPath(dir));
  if (!raw || !approved) return null;
  try {
    const record = JSON.parse(raw);
    const copy = ApprovedCopy.parse(record);
    return copy.hash === approved && (root === undefined || verifyRecord(root, record)) ? copy : null;
  } catch {
    return null;
  }
}

/**
 * The contract as Gate A approved it, with the verdicts Verify gave since. Null when those can't be told: a report changed
 * since gw accepted it, and since Gate B approved it, could turn a failed check into a passed one.
 */
function contractNow(f: Factory, play: PlayState, approved: string): string | null {
  try {
    if (!(play.verifiedReportHash && play.verifiedReportHash === reportHash(f, play)) && !isGateApproved(f, play, "B")) return null;
    const verdicts = readJson(join(playDir(f, play), "verification.json"), Verification);
    return `${JSON.stringify(withVerdicts(Contract.parse(JSON.parse(approved)), verdicts), null, 2)}\n`;
  } catch {
    return null;
  }
}

/** What the approval's hash leaves out of a contract and a person should know changed: its play, and which answers a check tests. */
function alsoChanged(was: string | null, now: string): string[] {
  type Raw = { play?: unknown; assertions?: { id?: unknown; answers?: unknown }[] };
  try {
    const [a, b] = [JSON.parse(was ?? "null") as Raw | null, JSON.parse(now) as Raw];
    if (!a || !Array.isArray(a.assertions)) return [];
    const said = (x: unknown) => (x === undefined ? "none" : Array.isArray(x) && x.length ? x.join(", ") : JSON.stringify(x)).slice(0, 80);
    const other = (what: string, x: unknown, y: unknown) => (canonical(x ?? null) === canonical(y ?? null) ? [] : [`${what} (it said ${said(x)}, and now ${said(y)})`]);
    return [...other("play", a.play, b.play), ...b.assertions!.flatMap((y) => {
      const x = a.assertions!.find((z) => z?.id === y.id);
      return x ? other(`answers of ${y.id}`, x.answers, y.answers) : [];
    })];
  } catch {
    return [];
  }
}

/** What has to be written so that the play's files are again those Gate A approved. Null when nothing has to be or the copy can't do it. A string: why it isn't done although the copy is good. */
function toPutBack(f: Factory, play: PlayState): Record<string, string> | string | null {
  const dir = playDir(f, play);
  if ((play.stage !== "document" && !existsSync(join(dir, "published.json"))) || play.status === "done" || play.status === "retired") return null;
  const approval = loadApproval(f, play, "A");
  const copy = approval?.decision === "approved" ? copyOf(dir, approval.artifactHash, f.root) : null;
  if (!copy) return null;
  const same = (name: string) => {
    const now = text(join(dir, name));
    if (name !== "contract.json" || now === null) return now === copy.files[name];
    try {
      return contractDefinitions(now) === contractDefinitions(copy.files[name]!);
    } catch {
      return false;
    }
  };
  const back = Object.fromEntries(approvedNames(play).filter((x) => copy.files[x] !== undefined && !same(x)).map((x) => [x, copy.files[x]!]));
  if (!Object.keys(back).length) return null;
  try {
    // Nothing of the play is touched unless the whole set is what was signed.
    if (gateHash(f, play, "A", false, back) !== copy.hash) return null;
  } catch {
    return null;
  }
  if (back["contract.json"] !== undefined) {
    const whole = contractNow(f, play, back["contract.json"]);
    if (whole === null) return `contract.json isn't what Gate A approved any more, and gw doesn't put its copy back, because Verify's verdicts can't be told: verification.json or snapshot.json is damaged, or changed since gw accepted the report. Nothing was changed. Restore contract.json, or those two, from git or a backup, then gw retry ${refString(play)}`;
    back["contract.json"] = whole;
  }
  return back;
}

/** Files moved aside that no event names yet: gw was killed before it wrote one. */
function untold(f: Factory, play: PlayState): string[] {
  const at = join(playDir(f, play), KEPT, "replaced");
  if (!existsSync(at)) return [];
  const told = new Set(readEvents(f, play).flatMap((e) => (e.data.putBack as { kept?: string[] } | undefined)?.kept ?? []));
  return readdirSync(at).sort().map((x) => `${KEPT}/replaced/${x}`).filter((x) => !told.has(x));
}

/**
 * Puts back what a published play lacks of the files Gate A approved. What is there instead is moved aside as it is, never
 * read and written again: it may be unreadable, no text, or a folder. Returns why nothing was put back when that has to stop
 * the play. `say`: told what was put back.
 */
export function putBackApproved(f: Factory, play: PlayState, say?: (line: string) => void): string | null {
  const dir = playDir(f, play);
  const found = toPutBack(f, play);
  if (typeof found === "string") return found;
  const back = found ?? {};
  const names = Object.keys(back);
  const at = nowIso().replace(/[:.]/g, "-");
  const differs = back["contract.json"] === undefined ? [] : alsoChanged(text(join(dir, "contract.json")), back["contract.json"]);
  const moved: [name: string, aside: string][] = [];
  const written: string[] = [];
  try {
    for (const name of names) {
      if (!lstatSync(join(dir, name), { throwIfNoEntry: false })) continue; // only what isn't there leaves nothing to keep
      let aside = `${KEPT}/replaced/${at}-${name}`;
      for (let n = 2; lstatSync(join(dir, aside), { throwIfNoEntry: false }); n++) aside = `${KEPT}/replaced/${at}.${n}-${name}`;
      moveAsIs(join(dir, name), join(dir, aside));
      moved.push([name, aside]);
    }
    for (const name of names) {
      writeAtomic(join(dir, name), back[name]!);
      written.push(name);
    }
  } catch (e) {
    const left = moved.filter(([name, aside]) => {
      try {
        if (written.includes(name)) rmSync(join(dir, name));
        moveAsIs(join(dir, aside), join(dir, name));
        return false;
      } catch {
        return true;
      }
    });
    for (const name of written) if (!moved.some(([x]) => x === name)) rmSync(join(dir, name), { force: true });
    return `Greenware couldn't put back ${names.join(", ")} as Gate A approved ${names.length === 1 ? "it" : "them"}: ${(e as Error).message}. ${left.length ? `What was there is now in ${left.map(([, aside]) => aside).join(", ")} in the play's folder` : "Nothing was changed"}. Make sure your user may write in plays/${refString(play)} and in ${KEPT} there, or restore the damaged file from git or a backup, then gw retry ${refString(play)}`;
  }
  const kept = untold(f, play);
  const files = [...new Set([...names, ...kept.map((x) => x.replace(/^.*?Z(\.\d+)?-/, ""))])];
  if (!files.length || files.some((x) => !existsSync(join(dir, x)))) return null;
  const data = { putBack: { files, kept, ...(differs.length ? { differs } : {}) } };
  appendEvent(f, play, "note", data, play.stage);
  say?.(putBackLine(data)!);
  return null;
}

/** What a person is told of the files put back, from an event's data. Null for any other event. */
export function putBackLine(data: Record<string, unknown> | undefined): string | null {
  const put = data?.putBack as { files: string[]; kept: string[]; differs?: string[] } | undefined;
  if (!put) return null;
  return `Put back ${put.files.join(", ")} as Gate A approved ${put.files.length === 1 ? "it" : "them"}, from the copy kept then.${put.kept.length ? ` What was there is in ${put.kept.join(", ")} in the play's folder.` : ""}${put.differs?.length ? ` In contract.json this changed with it: ${put.differs.join("; ")}.` : ""}`;
}

/** For a message about a damaged file, where only the play's folder is known: whether there is a copy of what was approved. Without a name: of any. */
export function hasApprovedCopy(dir: string, name?: string): boolean {
  try {
    const { artifactHash, decision } = JSON.parse(readFileSync(join(dir, "approvals", "A.json"), "utf8")) as { artifactHash?: string; decision?: string };
    return decision === "approved" && (name === undefined ? copyOf(dir, artifactHash) !== null : copyOf(dir, artifactHash)?.files[name] !== undefined);
  } catch {
    return false;
  }
}
