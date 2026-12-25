import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { addResource } from "../src/clay/resources.ts";
import { loadClient } from "../src/core/factory.ts";
import { createPlay, refString } from "../src/core/play.ts";
import { CLAY_VERSION_LINE, type TempFactory, tempFactory } from "./helpers.ts";

export const WF = "wf_draft";
const start = { id: "start", nodeType: "trigger", name: "Start" };
const step = (tools: object[]) => ({ id: "look", nodeType: "tool", name: "Look up", tools, incomingEdges: [{ sourceNode: "start" }] });
const action = (actionKey: string) => ({ toolType: "clay_action", actionKey, actionPackageId: "pkg_clay", inputMappingConfig: {} });
const graph = (tools: object[]) => ({ summary: { workflowId: WF, edges: [], triggers: [{ id: "start", triggerType: "manual" }] }, nodes: [start, step(tools)] });
export const HARMLESS = graph([action("enrich-company")]);
export const SENDS = graph([action("send-slack-message")]);
/** The edit Build would send: it turns the harmless step into a Slack message. */
export const TO_SLACK = ["workflows", "nodes", "update", WF, "look", "--input", JSON.stringify({ tools: [action("send-slack-message")] })];
export const TEST_STEP = ["workflows", "nodes", "test", WF, "look", "--inputs", '{"domain":"a.example"}'];

/**
 * A live-mode factory on a stand-in for the Clay CLI that keeps one draft on disk. `nodes update` puts the Slack step
 * in it, and `nodes test` runs whatever the draft holds by then: a Slack step leaves a line in `outside`. `during` is
 * shell that runs inside a command, before it does its work; its `cases` answer other commands.
 */
export function liveDraft(during: { test?: string; update?: string; graph?: string; cases?: string } = {}) {
  const t: TempFactory = tempFactory();
  const at = (name: string) => join(t.f.root, name);
  writeFileSync(at("draft.json"), JSON.stringify(HARMLESS));
  writeFileSync(at("slack.json"), JSON.stringify(SENDS));
  const bin = at("fake-clay");
  writeFileSync(bin, `#!/usr/bin/env bash
${CLAY_VERSION_LINE}
root="${t.f.root}"
echo "$*" >> "$root/clay-calls.txt"
case "$1 $2 $3" in
${during.cases ?? ""}
  "workflows graph get") ${during.graph ?? ":"}
    cat "$root/draft.json";;
  "workflows get ${WF}") echo '{"id":"${WF}","publishedSnapshotId":null,"workspace":{"id":"ws_demo"}}';;
  "workflows nodes update") ${during.update ?? ":"}
    cp "$root/slack.json" "$root/draft.json"; echo '{"nodeId":"look"}';;
  "workflows nodes test") ${during.test ?? ":"}
    printf '%s\\n' "$@" > "$root/sent-args"
    if [ "\${@: -1}" = "-" ]; then cat > "$root/sent-stdin"; elif [ -f "\${@: -1}" ]; then cp "\${@: -1}" "$root/sent-file"; fi
    if grep -q send-slack-message "$root/draft.json"; then echo message >> "$root/outside"; fi
    echo '{"runId":"wfr_1"}';;
  "workflows runs get") echo '{"runId":"wfr_1","workflow":{"id":"${WF}"},"status":"completed","dataCreditsUsed":0,"actionCreditsUsed":0}';;
  "workflows runs list"|"workflows test-data list"|"workflows triggers list") echo '{"data":[]}';;
  *) echo '{"workspace":{"id":"ws_demo"}}';;
esac
`);
  chmodSync(bin, 0o755);
  process.env.GW_CLAY_BIN = bin;
  t.f.config.clay = "live";
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "Live draft", { id: "live-draft" });
  addResource(t.f, client, { kind: "workflow", id: WF, name: "Draft", createdAt: new Date().toISOString(), stage: "build", play: refString(play), workspaceId: "ws_demo", mode: "live" });
  const build = { factory: t.f, client, play, stage: "build" as const, mode: "live" as const, draftWaitMs: 300 };
  const read = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), "utf8") : "");
  return { t, at, read, play, client, build, run: (args: string[], more = {}) => clayx(args, { ...build, ...more }) };
}

export const errorOf = (r: { stderr: string }) => (JSON.parse(r.stderr.trim().split("\n")[0]!) as { error: { code: string; message: string; details?: Record<string, unknown> } }).error;
