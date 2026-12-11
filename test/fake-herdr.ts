#!/usr/bin/env bun
// A stand-in for the herdr CLI. Appends each call to $FAKE_HERDR_LOG and answers with canned JSON.
// $FAKE_HERDR_SCRIPT (optional JSON) tunes behaviour: {"busyStarts": n, "promptStatus": [..], "startNotReady": bool, "onPrompt": "<shell>",
//   "failStartPrefix": "<agent name prefix whose start fails>", "inputFailedStarts": n, "paneText": "<what pane read shows>", "startUntilFile": "<path>" (agent start blocks until that file exists, 30 s at most; then "<path>.gaveup" is written), "agents": {"<name>": "<pane>"} (already running),
//   "workspaces": {"<id>": "<label>"} (the session's other workspaces; with it, an unknown id is not found),
//   "tabs": {"<id>": "<label>"} (tabs already open), "gonePanes": ["<pane id>"] (panes that no longer exist),
//   "tabList": [{"tab_id", "number", "label"}] (what `tab list` answers, for any workspace),
//   "version": "<x.y.z>" (what `--version` prints, as "herdr x.y.z"; without it, nothing),
//   "serverVersion": "<x.y.z>" (the running server's version: `status server` prints it, and `plugin link` checks it; defaults to "version"),
//   "minPluginVersion": "<x.y.z>" (with "version": `plugin link` refuses like real Herdr when version is older),
//   "foreground": {"<pane id>": [["argv0", "arg", ...], ...]} (what `pane process-info` reports; without it the command is unknown)}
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
// Panes remember their tab (a split joins its target's), so closing a tab closes its panes and the agents in them.
const pane = (id: string) => ({ pane_id: id, tab_id: state.paneTab?.[id] ?? "w1:t1", workspace_id: "w1", agent_status: "unknown" });
const place = (id: string, tab: string | undefined) => {
  if (tab) state.paneTab = { ...(state.paneTab ?? {}), [id]: tab };
};
const gone = (id: string) => script.gonePanes?.includes(id) || state.gone?.includes(id);
const closePane = (id: string) => {
  state.gone = [...(state.gone ?? []), id];
  for (const [name, p] of Object.entries(state.agents)) if (p === id) delete state.agents[name];
};
const [a, b] = args;

const serverVersion: string | undefined = script.serverVersion ?? script.version;
const older = (x: string, y: string) => {
  const [p, q] = [x, y].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (p![i] !== q![i]) return p![i]! < q![i]!;
  return false;
};

if (a === "--version") console.log(script.version ? `herdr ${script.version}` : "");
else if (a === "plugin" && b === "link" && serverVersion && script.minPluginVersion && older(serverVersion, script.minPluginVersion)) {
  // Real Herdr's refusal of a plugin whose min_herdr_version it doesn't meet: the running server decides.
  console.error(JSON.stringify({ id: "fake", error: { code: "plugin_incompatible", message: `plugin requires Herdr ${script.minPluginVersion} or newer; current Herdr is ${serverVersion}` } }));
  process.exitCode = 1;
} else if (a === "status" && b === "server") console.log(serverVersion ? `status: running\nversion: ${serverVersion}` : "status: running");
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
else if (a === "tab" && b === "list") out({ tabs: (script.tabList ?? []).map((t: Record<string, unknown>) => ({ workspace_id: args[args.indexOf("--workspace") + 1], focused: false, pane_count: 1, agent_status: "unknown", ...t })) });
else if (a === "tab" && b === "create") {
  const id = `w1:t${next()}`;
  state.tabs = { ...(state.tabs ?? {}), [id]: args[args.indexOf("--label") + 1] };
  const root = `w1:p${next()}`;
  place(root, id);
  out({ tab: { tab_id: id, label: state.tabs[id] }, root_pane: pane(root) });
} else if (a === "tab" && b === "get") {
  // Tabs this fake created keep their label; "tabs" in the script are ones already open (someone else's, or a play's from before).
  const label = state.tabs?.[args[2]!] ?? script.tabs?.[args[2]!];
  if (label === undefined) err("tab_not_found");
  else out({ tab: { tab_id: args[2], label } });
}
else if (a === "tab" && b === "close") {
  for (const [p, t] of Object.entries(state.paneTab ?? {})) if (t === args[2]) closePane(p);
  delete state.tabs?.[args[2]!];
  console.log("");
} else if (a === "pane" && b === "close") {
  closePane(args[2]!);
  console.log("");
} else if (a === "pane" && b === "get" && gone(args[2]!)) err("pane_not_found");
else if (a === "pane" && b === "get") out({ pane: pane(args[2]!) });
else if (a === "pane" && b === "process-info") {
  // "foreground": {"<pane id>": [[argv...], ...]} answers like Herdr 0.9.5; without it, like an older Herdr that lacks the command.
  const id = args[args.indexOf("--pane") + 1]!;
  if (!script.foreground) err("unknown_command");
  else out({ process_info: { pane_id: id, foreground_processes: (script.foreground[id] ?? []).map((argv: string[], i: number) => ({ pid: 100 + i, name: argv[0]!.split("/").pop(), argv0: argv[0], argv })) }, type: "pane_process_info" });
} else if (a === "pane" && b === "read") console.log(script.paneText ?? "$ ");
else if (a === "pane" && b === "split") {
  const id = `w1:p${next()}`;
  place(id, state.paneTab?.[args[2]!]);
  out({ pane: pane(id) });
}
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
