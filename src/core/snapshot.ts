import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { verifyRecord } from "./integrity.ts";
import { type PlayRef, playDir } from "./play.ts";
import { SnapshotRecord } from "./schemas.ts";

export function snapshotOf(f: Factory, ref: PlayRef): SnapshotRecord | null {
  try {
    const raw = JSON.parse(readFileSync(join(playDir(f, ref), "snapshot.json"), "utf8"));
    return raw && typeof raw === "object" && verifyRecord(f.root, raw) ? SnapshotRecord.safeParse(raw).data ?? null : null;
  } catch {
    return null;
  }
}

export function functionEvidenceHash(dir: string): string | null {
  try {
    return sha256(["build.json", "verification.json", "verification.md"].map((file) => readFileSync(join(dir, file), "utf8")));
  } catch {
    return null;
  }
}
