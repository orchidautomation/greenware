import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readJson } from "../core/fsutil.ts";
import { type EntityType, RECORDS, SMALL, type TwinRecord, type TwinWorld } from "./twin-records.ts";

/**
 * What runs saved on the people and companies of a simulated workspace (ORCHID-744): kept in a file of its own beside
 * the twin's state, so a later run, a saved audience's filter and a count all see it, as they do in Clay. Each factory
 * starts with none, and so does each workspace in it; removing the file puts the records back as they started, with the
 * workflows and audiences kept.
 */
const Fields = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));
const Saved = z.object({ people: z.record(z.string(), Fields).default({}), companies: z.record(z.string(), Fields).default({}) });
export type SavedRecords = z.infer<typeof Saved>;

// The path is written out: twinDir's module imports the engine, which imports the simulated workspace that reads this file.
export const savedRecordsPath = (root: string, workspaceId: string) => join(root, ".greenware", "twin", "saved-records", `${workspaceId}.json`);
export const readSavedRecords = (root: string, workspaceId: string): SavedRecords => {
  const path = savedRecordsPath(root, workspaceId);
  return existsSync(path) ? readJson(path, Saved) : { people: {}, companies: {} };
};

/** The world with what runs saved laid over the records it started with, in arrays of its own: a write changes this workspace's records only. */
export function withSaved(saved: SavedRecords, world: TwinWorld = SMALL): TwinWorld {
  const over = (entity: EntityType): TwinRecord[] => {
    const left = new Map(Object.entries(saved[entity]));
    const held = world.records[entity].map((r) => {
      const fields = left.get(String(r.id));
      left.delete(String(r.id));
      return fields ? { id: r.id, fields: { ...r.fields, ...fields } } : r;
    });
    return [...held, ...[...left].map(([id, fields]) => ({ id: Number(id), fields }))];
  };
  return { ...world, records: { people: over("people"), companies: over("companies") }, started: world.records };
}

/** Saves fields on a record of the workspace in use, or on a new one, and returns its id. */
export function saveOnRecord(saved: SavedRecords, entity: EntityType, id: number | null, fields: TwinRecord["fields"]): number {
  const records = RECORDS[entity];
  const at = id === null ? -1 : records.findIndex((r) => r.id === id);
  // ASSUMED: a new record's id. Clay gives one; which isn't recorded.
  const recordId = at < 0 ? Math.max(0, ...records.map((r) => r.id)) + 1 : id!;
  if (at < 0) records.push({ id: recordId, fields });
  else records[at] = { id: recordId, fields: { ...records[at]!.fields, ...fields } };
  saved[entity][recordId] = { ...saved[entity][recordId], ...fields };
  return recordId;
}
