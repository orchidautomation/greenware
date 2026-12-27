import { join } from "node:path";
import type { z } from "zod";
import { clayxReads } from "../clay/clayx.ts";
import type { Factory } from "./factory.ts";
import { nowIso, writeJson } from "./fsutil.ts";
import { hideClay } from "./private-data.ts";
import type { FactSource } from "./onboard.ts";
import { type ClientConfig, ClayActivitySummary, ClayFields, ClayFieldValues, ClayRecordIds, ClaySignals } from "./schemas.ts";

const TOP_DEAL_VALUES = 20;
const ACTIVITY_SAMPLE = 25;
const ENTITIES = ["companies", "people", "deals"] as const;
const DEAL_FIELDS = {
  stage: /\bstage\b/,
  type: /\b(record|deal|opportunity) type\b|^type$/,
  owner: /\bowner\b/,
};

export async function collectAudienceProfiles(f: Factory, client: ClientConfig, dir: string): Promise<FactSource[]> {
  const opts = { factory: f, client, stage: "human" as const, mode: f.config.clay };
  const collectedAt = nowIso();
  const recorded: FactSource[] = [];
  function read<S extends z.ZodType>(r: Awaited<ReturnType<typeof clayxReads>>[number], schema: S, source: string, detail: (data: z.infer<S>) => string): z.infer<S> | null {
    const result = schema.safeParse(r.json);
    if (r.exitCode === 0 && result.success) {
      recorded.push({ source, ok: true, detail: detail(result.data) });
      return result.data;
    }
    const error = r.exitCode === 0 ? "unexpected response shape" : "Clay read failed (exit " + r.exitCode + ")";
    recorded.push({ source, ok: false, detail: error });
    return null;
  }

  const [fieldsResult, signalsResult, ...idResults] = await clayxReads([
    ["audiences", "fields", "list", "--entity-type", "deals", "--include-system"],
    ["signals", "list"],
    ...ENTITIES.map((type) => ["audiences", "records", "search-ids", "--entity-type", type, "--limit", String(ACTIVITY_SAMPLE)]),
  ], opts);
  const fields = read(fieldsResult!, ClayFields, "clay audiences fields list (deals)", (r) => r.data.length + " deal fields");
  const signals = read(signalsResult!, ClaySignals, "clay signals list", (r) => r.data.length + " configured signals");

  const decisionFields = (fields?.data ?? []).flatMap(({ id, name }) => {
    const terms = [id, name].map((s) => s.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim());
    const categories = Object.entries(DEAL_FIELDS).filter(([, re]) => terms.some((term) => re.test(term))).map(([key]) => key);
    return categories.length ? [{ id, name, categories }] : [];
  });
  const samples = ENTITIES.map((entityType, i) => ({
    entityType,
    ids: read(idResults[i]!, ClayRecordIds, "clay audiences records search-ids (" + entityType + ")", (r) => r.data.length + " sampled records")?.data ?? null,
  }));
  const [valueResults, summaries] = await Promise.all([
    clayxReads(decisionFields.map(({ id }) => ["audiences", "fields", "list-values", id, "--entity-type", "deals", "--limit", String(TOP_DEAL_VALUES)]), opts),
    clayxReads(samples.flatMap(({ entityType, ids }) => ids?.length ? [["audiences", "activities", "summary", "--entity-type", entityType, "--entity-ids", ids.join(",")]] : []), opts),
  ]);
  const profiles = decisionFields.map((field, i) => ({
    ...field,
    distribution: read(valueResults[i]!, ClayFieldValues, "clay audiences fields list-values (" + field.id + ")", (r) => r.data.length + " value groups" + (r.truncated ? " (truncated)" : "")),
  }));
  let summaryIndex = 0;
  const activity = samples.map(({ entityType, ids }) => ({
    entityType,
    sampledRecords: ids?.length ?? null,
    groups: !ids ? null : !ids.length ? [] : read(summaries[summaryIndex++]!, ClayActivitySummary, "clay audiences activities summary (" + entityType + ")", (r) => r.data.length + " activity groups")?.data ?? null,
  }));
  writeJson(join(dir, "deals-profile.json"), { collectedAt, topValuesPerField: TOP_DEAL_VALUES, fields: fields ? hideClay(profiles) : null });
  writeJson(join(dir, "activities-summary.json"), { collectedAt, sampleLimitPerEntityType: ACTIVITY_SAMPLE, activity });
  writeJson(join(dir, "signals.json"), { collectedAt, signals: hideClay(signals?.data ?? null) });
  return recorded;
}
