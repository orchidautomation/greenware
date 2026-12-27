/**
 * A copy of the files Gate A approved, kept in the play's own scratch folder (ORCHID-795). A published play is never
 * planned again, so when one of them is damaged and git has no copy either, nothing else could finish the play. The copy
 * is put back only when the files with it give exactly the hash the person approved, so a copy anybody changed is no use.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { withVerdicts } from "./checks.ts";
import type { Factory } from "./factory.ts";
import { nowIso, readJson, writeAtomic, writeJson } from "./fsutil.ts";
import { contractDefinitions, gateArtifacts, gateHash, loadApproval } from "./gates.ts";
import { appendEvent, playDir } from "./play.ts";
import { Contract, type PlayState, Verification } from "./schemas.ts";

const Copy = z.object({ hash: z.string(), files: z.record(z.string(), z.string()) });
const scratch = (dir: string) => join(dir, ".greenware", "approved");
const copyPath = (dir: string) => join(scratch(dir), "A.json");
const text = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/** Written just before the approval it belongs to. Without that approval its hash matches nothing. */
export function keepApproved(f: Factory, play: PlayState, hash: string): void {
  const dir = playDir(f, play);
  const names = gateArtifacts(play.deliverable, "A").map((x) => x.replace(/\?$/, "")).filter((x) => existsSync(join(dir, x)));
  writeJson(copyPath(dir), { hash, files: Object.fromEntries(names.map((x) => [x, readFileSync(join(dir, x), "utf8")])) });
}

/** The copy of what this play's Gate A approval signed. Null when there is none, as for a play an older gw approved. */
function copyOf(dir: string, approved: string | undefined): z.infer<typeof Copy> | null {
  const raw = text(copyPath(dir));
  if (!raw || !approved) return null;
  try {
    const copy = Copy.parse(JSON.parse(raw));
    return copy.hash === approved ? copy : null;
  } catch {
    return null;
  }
}

/** The contract as Gate A approved it, with the verdicts Verify gave since. Null when those can't be read: without them, tested checks would read as untested. */
function contractNow(dir: string, approved: string): string | null {
  try {
    const verdicts = readJson(join(dir, "verification.json"), Verification);
    return `${JSON.stringify(withVerdicts(Contract.parse(JSON.parse(approved)), verdicts), null, 2)}\n`;
  } catch {
    return null;
  }
}

/** What has to be written so that the play's files are again those Gate A approved. Null when the copy can't do it. */
function toPutBack(f: Factory, play: PlayState): Record<string, string> | null {
  const dir = playDir(f, play);
  if ((play.stage !== "document" && !existsSync(join(dir, "published.json"))) || play.status === "done" || play.status === "retired") return null;
  const approval = loadApproval(f, play, "A");
  const copy = approval?.decision === "approved" ? copyOf(dir, approval.artifactHash) : null;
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
  const back: Record<string, string> = {};
  for (const name of gateArtifacts(play.deliverable, "A").map((x) => x.replace(/\?$/, ""))) {
    if (copy.files[name] === undefined || same(name)) continue;
    const whole = name === "contract.json" ? contractNow(dir, copy.files[name]!) : copy.files[name]!;
    if (whole === null) return null;
    back[name] = whole;
  }
  if (!Object.keys(back).length) return null;
  // Tried beside the play first: nothing of it is touched unless the whole set is what was signed.
  mkdirSync(scratch(dir), { recursive: true });
  const trial = mkdtempSync(join(scratch(dir), "trial-"));
  try {
    for (const x of readdirSync(dir, { withFileTypes: true })) if (x.isFile() && back[x.name] === undefined) cpSync(join(dir, x.name), join(trial, x.name));
    for (const [name, whole] of Object.entries(back)) writeAtomic(join(trial, name), whole);
    return gateHash(f, play, "A", false, trial) === copy.hash ? back : null;
  } catch {
    return null;
  } finally {
    rmSync(trial, { recursive: true, force: true });
  }
}

/** Puts back what a published play lacks of the files Gate A approved. What is there instead is kept beside the copy, never lost. */
export function putBackApproved(f: Factory, play: PlayState): void {
  const back = toPutBack(f, play);
  if (!back) return;
  const dir = playDir(f, play);
  const at = nowIso().replace(/[:.]/g, "-");
  const kept: string[] = [];
  for (const [name, whole] of Object.entries(back)) {
    const now = text(join(dir, name));
    if (now !== null) {
      const aside = join(scratch(dir), "replaced", `${at}-${name}`);
      writeAtomic(aside, now);
      kept.push(aside.slice(dir.length + 1));
    }
    writeAtomic(join(dir, name), whole);
  }
  appendEvent(f, play, "note", { putBack: { files: Object.keys(back), kept } }, play.stage);
}

/** What a person is told of the files put back, from an event's data. Null for any other event. */
export function putBackLine(data: Record<string, unknown> | undefined): string | null {
  const put = data?.putBack as { files: string[]; kept: string[] } | undefined;
  return put ? `Put back ${put.files.join(", ")} as Gate A approved ${put.files.length === 1 ? "it" : "them"}, from the copy kept then.${put.kept.length ? ` What was there is in ${put.kept.join(", ")} in the play's folder.` : ""}` : null;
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
