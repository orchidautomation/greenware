#!/usr/bin/env bun
// A stand-in for the herdr CLI. Appends each call to $FAKE_HERDR_LOG and answers with canned JSON.
// $FAKE_HERDR_SCRIPT (optional JSON) tunes behaviour: {"busyStarts": n, "promptStatus": [..], "startNotReady": bool, "onPrompt": "<shell>",
//   "failStartPrefix": "<agent name prefix whose start fails>", "inputFailedStarts": n, "paneText": "<what pane read shows>", "startUntilFile": "<path>" (agent start blocks until that file exists, 30 s at most; then "<path>.gaveup" is written), "agents": {"<name>": "<pane>"} (already running),
//   "workspaces": {"<id>": "<label>"} (the session's other workspaces; with it, an unknown id is not found)}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const log = process.env.FAKE_HERDR_LOG!;
const statePath = `${log}.state.json`;
const script = JSON.parse(process.env.FAKE_HERDR_SCRIPT ?? "{}");
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { n: 0, starts: 0, prompts: 0, agents: { ...(script.agents ?? {}) } };
appendFileSync(log, `${JSON.stringify(args)}\n`);
const out = (result: unknown) => console.log(JSON.stringify({ id: "fake", result }));
const err = (code: string) => {
  // Real Herdr writes error envelopes to stderr with a non-zero exit.
  console.error(JSON.stringify({ id: "fake", error: { code, message: code } }));
  process.exitCode = 1;
};
const next = () => ++state.n;
const save = () => writeFileSync(statePath, JSON.stringify(state));
const pane = (id: string) => ({ pane_id: id, tab_id: "w1:t1", workspace_id: "w1", agent_status: "unknown" });
const [a, b] = args;

if (a === "status" && b === "server") console.log("status: running");
else if (a === "workspace" && b === "create") {
  const id = `w${next()}`;
  state.labels = { ...(state.labels ?? {}), [id]: args[args.indexOf("--label") + 1] };
  out({ workspace: { workspace_id: id, label: state.labels[id] }, root_pane: pane(`w1:p${next()}`) });
} else if (a === "workspace" && b === "get") {
  // Workspaces this fake created keep their label; "workspaces" in the script are ones someone else owns.
  const label = state.labels?.[args[2]!] ?? script.workspaces?.[args[2]!];
  if (script.workspaces && label === undefined) err("workspace_not_found");
  else out({ workspace: { workspace_id: args[2], label: label ?? `gw:${args[2]}` } });
}
else if (a === "tab" && b === "create") out({ tab: { tab_id: `w1:t${next()}` }, root_pane: pane(`w1:p${next()}`) });
else if (a === "pane" && b === "get") out({ pane: pane(args[2]!) });
else if (a === "pane" && b === "read") console.log(script.paneText ?? "$ ");
else if (a === "pane" && b === "split") out({ pane: pane(`w1:p${next()}`) });
else if (a === "pane" && b === "swap") out({ type: "ok" });
else if (a === "agent" && b === "get") {
  const p = state.agents[args[2] ?? ""];
  if (p) out({ agent: { name: args[2], agent_status: "idle", pane_id: p } });
  else err("agent_not_found");
} else if (a === "agent" && b === "start" && script.failStartPrefix && args[2]?.startsWith(script.failStartPrefix)) err("agent_start_failed");
else if (a === "agent" && b === "prompt" && !args.includes("--wait")) out({ agent: { name: args[2], agent_status: "working", pane_id: state.agents[args[2] ?? ""] ?? "w1:p9" } });
else if (a === "agent" && b === "start") {
  if (script.startUntilFile) {
    const giveUp = Date.now() + 30_000;
    while (!existsSync(script.startUntilFile) && Date.now() < giveUp) Bun.sleepSync(20);
    if (!existsSync(script.startUntilFile)) writeFileSync(`${script.startUntilFile}.gaveup`, "");
  }
  state.starts++;
  state.agents[args[2]!] = args[args.indexOf("--pane") + 1];
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(args[2] ?? "")) err("invalid_agent_name");
  else if (state.starts <= (script.busyStarts ?? 0)) err("agent_pane_busy");
  else if (state.starts <= (script.inputFailedStarts ?? 0)) err("agent_start_input_failed");
  else if (script.startNotReady && state.starts === (script.busyStarts ?? 0) + 1) err("agent_not_ready");
  else out({ agent: { name: args[2], agent_status: "idle", pane_id: "w1:p9" } });
} else if (a === "agent" && b === "prompt") {
  const statuses: string[] = script.promptStatus ?? ["done"];
  const s = statuses[Math.min(state.prompts, statuses.length - 1)];
  state.prompts++;
  if (script.onPrompt) Bun.spawnSync(["sh", "-c", script.onPrompt], { cwd: process.env.FAKE_HERDR_CWD });
  out({ agent: { name: args[2], agent_status: s, pane_id: "w1:p9" }, type: "agent_prompted" });
} else if (a === "agent" && b === "wait") out({ agent: { name: args[2], agent_status: "done", pane_id: "w1:p9" } });
else if (a === "notification") out({ shown: true });
else if (a === "session" && b === "list") console.log(JSON.stringify({ sessions: [{ name: "default", default: true, socket_path: "/nonexistent.sock" }] }));
else console.log(""); // report-agent, report-metadata, pane run/close/rename: silent success
save();
