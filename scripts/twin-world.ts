#!/usr/bin/env bun
/**
 * The realistic twin workspace's answer key (src/clay/twin-world, fixtures/twin/realistic/answer-key.json).
 *
 *   bun scripts/twin-world.ts key [--check]                      write the key, or fail when the file is out of date
 *   bun scripts/twin-world.ts score <idea> --play <client>/<play>    score the records a play's plan points it at
 *   bun scripts/twin-world.ts score <idea> --records <file.json>     score these records: ids, domains, emails, or
 *                                                                {"record": …, "owner": "<Salesforce or HubSpot id>" or null,
 *                                                                 "seed": <for a lookalike, the won customer it came from>}
 *
 * --fallback <id>, with either: the rep the play sends a row to when its owner left or is missing. Without it, write that
 * row's owner as null.
 *
 * `score --play` reads the factory in GW_HOME. It can't score lookalikes, check routing or see
 * what a workflow drops after its trigger: use --records for those.
 * Both print the comparison as JSON, and exit 1 unless the play is right, or 2 when it can't be scored.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { answerKey, IDEAS, type Idea, keyText } from "../src/clay/twin-world/key.ts";
import { KEY_PATH, parseRecords, type Score, score, scorePlay } from "../src/clay/twin-world/score.ts";
import { loadFactory } from "../src/core/factory.ts";

const argv = process.argv.slice(2);
const at = argv.indexOf("--fallback");
const fallback = at < 0 ? undefined : (argv.splice(at, 2)[1] ?? "").trim();
const [command, idea, from, value, ...rest] = argv;
function stop(why: string): never {
  console.error(why);
  process.exit(2);
}

if (command === "key") {
  const text = keyText(answerKey());
  if (idea !== "--check") {
    mkdirSync(dirname(KEY_PATH), { recursive: true });
    writeFileSync(KEY_PATH, text);
  } else if (readFileSync(KEY_PATH, "utf8") !== text) stop("The answer key is out of date. Run: bun scripts/twin-world.ts key");
} else if (command === "score") {
  if (!IDEAS.includes(idea as Idea)) stop(`score needs an idea: ${IDEAS.join(", ")}`);
  if (!value || (from !== "--play" && from !== "--records")) stop("score needs --play <client>/<play> or --records <file.json>");
  if (fallback === "" || fallback?.startsWith("--")) stop("--fallback needs a rep's id: a Salesforce user id or a HubSpot owner id");
  if (rest.length) stop(`score does not take ${rest.join(" ")}`);
  if (from === "--play" && !process.env.GW_HOME) stop("Set GW_HOME to the factory that holds the play");
  const [client = "", play = ""] = value.split("/");
  let result: Score;
  try {
    result = from === "--records" ? score(idea as Idea, parseRecords(readFileSync(value, "utf8")), { fallback }) : scorePlay(idea as Idea, loadFactory(process.env.GW_HOME!), { client, id: play }, fallback);
  } catch (e) {
    stop((e as Error).message);
  }
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.pass ? 0 : 1);
} else stop("usage: bun scripts/twin-world.ts key [--check] | score <idea> --play <client>/<play> | score <idea> --records <file.json> [--fallback <id>]");
