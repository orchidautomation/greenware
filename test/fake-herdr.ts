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
//   "screens": {"<agent name, or *>": "ready" | "working" | "draft" | "suggested" | "shell" | "dashes" | "unstyled" | "unstyledDraft" | "pasted" | "stashed" | "tall" | "asking" | "trust" | "setup" | "other"} (what the agent's Claude shows: `agent explain`,
//     its pane's text, and `agent prompt`'s refusal at a prompt; without it, ready),
//   "statuses": {"<agent name>": "<status>"} (what `agent get` says; without it, idle), "afterEsc": {"<pane id>": "<status>"} (what it says there once Esc was pressed; "error:<code>" in either fails the call), "zoomed": ["<tab id>"] (tabs Herdr moves no pane out of),
//   "restored": {"<pane id>": {"tab": "<tab id>", "label": "<title>"}} (panes a restarted Herdr brought back as plain shells),
//   "shellPids": {"<pane id>": <pid>} (the shell `pane process-info` names), "paneTexts": {"<pane id>": "<its text>"}, "focus": "<pane id>" (where the person is),
//     (in these four a pane "*" stands for every other; a text may be [while its agent is there, once it ended]),
//   "scrolled": {"<pane id>": "<text>"} (what a pane somebody scrolled up has on view; its `recent` and `detection` sources still end at its bottom),
//   (as in the real one, a text's styles come only with `--format ansi`, and never from the `detection` source),
//   "failPrompt" / "failWaitedPrompt": "<code>" (what `agent prompt` answers without, and with, --wait; agent_not_running also ends the agent),
//   "diesWorking": bool (an agent ends while it works on a waited prompt; Herdr answers "done"),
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
const before = JSON.stringify(state);
// Only what changed something writes: a read running beside it would put the old state back.
const save = () => JSON.stringify(state) !== before && writeFileSync(statePath, JSON.stringify(state));
// Panes remember their tab (a split joins its target's), so closing a tab closes its panes and the agents in them.
const tabOf = (id: string): string => state.paneTab?.[id] ?? script.restored?.[id]?.tab ?? "w1:t1";
const label = (id: string) => state.paneLabels?.[id] ?? script.restored?.[id]?.label;
// The focus is the server's, one pane in the whole session; a tab has it when one of its panes does.
const focus = (): string | undefined => state.focus ?? script.focus;
const pane = (id: string) => ({ pane_id: id, tab_id: tabOf(id), workspace_id: tabOf(id).split(":")[0], agent_status: "unknown", focused: focus() === id, ...(label(id) ? { label: label(id) } : {}) });
/** A tab's panes from left to right (top to bottom), so a test can see where a pane ended up. */
const row = (tab: string): string[] => ((state.rows ??= {})[tab] ??= []);
const putAfter = (id: string, target: string | undefined, tab: string) => {
  for (const r of Object.values(state.rows ?? {}) as string[][]) if (r.includes(id)) r.splice(r.indexOf(id), 1);
  const r = row(tab);
  if (target && !r.includes(target)) r.push(target);
  r.splice(target ? r.indexOf(target) + 1 : r.length, 0, id);
};
const pressedEsc = (id: string) => readFileSync(log, "utf8").split("\n").some((l) => l === JSON.stringify(["pane", "send-keys", id, "esc"]));
const agentAt = (id: string) => Object.entries(state.agents).find(([, p]) => p === id)?.[0];
const screen = (name: string | undefined): string => (name && (script.screens?.[name] ?? script.screens?.["*"])) || "ready";
// Claude Code's prompt box as the real one draws it (2.1.358 in Herdr 0.9.5): its own suggestion is dim behind an inverse
// cursor, a person's text is plain. `herdr`: what Herdr's rule for the box previews; null where that rule doesn't match.
const LINE = `\x1b[38;2;136;136;136m${"─".repeat(60)}\x1b[0m`;
const inBox = (rows: string) => `● ok\n\n${LINE}\n${rows}\n${LINE}\n  \x1b[2m? for shortcuts\x1b[0m`;
const noColor = (rows: string) => `● ok\n\n${"─".repeat(60)}\n${rows}\n${"─".repeat(60)}\n  ? for shortcuts`;
const BOX: Record<string, { herdr: string | null; screen: string }> = {
  ready: { herdr: "❯\u00a0\n", screen: inBox("❯\u00a0\x1b[7m \x1b[0m") },
  working: { herdr: "❯\u00a0\n", screen: inBox("❯\u00a0\x1b[7m \x1b[0m") },
  draft: { herdr: "❯\u00a0hold on, first\n", screen: inBox("❯\u00a0hold on, first\x1b[7m \x1b[0m") },
  suggested: { herdr: '❯\u00a0Try "fix the plan"\n', screen: inBox('❯\u00a0\x1b[0m\x1b[7mT\x1b[0m\x1b[2mry "fix the plan"\x1b[0m') },
  shell: { herdr: null, screen: inBox("\x1b[38;2;253;93;177m!\u00a0\x1b[0mls my notes\x1b[7m \x1b[0m") },
  dashes: { herdr: null, screen: inBox("❯\u00a0keep this\n  ───────────\n  -------\n  and this\x1b[7m \x1b[0m") },
  // With NO_COLOR, TERM=dumb or FORCE_COLOR=0 only the cursor is left: on a suggestion's first letter, behind a person's text.
  unstyled: { herdr: '❯\u00a0Try "fix lint errors"\n', screen: noColor('❯\u00a0\x1b[0m\x1b[7mT\x1b[0mry "fix lint errors"') },
  unstyledDraft: { herdr: "❯\u00a0only US accounts\n", screen: noColor("❯\u00a0only US accounts\x1b[0m\x1b[7m \x1b[0m") },
  pasted: { herdr: "❯\u00a0see this: [Pasted text #1 +59 lines]\n", screen: inBox("❯\u00a0see this: [Pasted text #1 +59 lines]\x1b[7m \x1b[0m") },
  stashed: { herdr: "❯\u00a0\n", screen: `${inBox("❯\u00a0\x1b[7m \x1b[0m")}${" ".repeat(20)}\x1b[2mdraft stashed\x1b[0m` },
  // A draft longer than the pane, whose top is out of it.
  tall: { herdr: null, screen: `  row 1 of my draft\n  row 2\n${LINE}\n  ? for shortcuts` },
};
const SCREEN: Record<string, string> = {
  asking: "Bash command\n  gw approve acme/p-01 --gate A\nDo you want to proceed?\n❯ 1. Yes\n  2. No",
  trust: "Quick safety check: Is this a project you created or one you trust?\n❯ 1. Yes, I trust this folder",
  setup: "Select login method:\n❯ 1. Claude account with subscription",
  other: "",
};
const screenText = (name: string) => BOX[screen(name)]?.screen ?? SCREEN[screen(name)] ?? "";
const place = (id: string, tab: string | undefined) => {
  if (!tab) return;
  state.paneTab = { ...(state.paneTab ?? {}), [id]: tab };
  row(tab).push(id);
};
const gone = (id: string) => script.gonePanes?.includes(id) || state.gone?.includes(id);
/** A tab goes with its last pane, closed or moved out. */
const emptied = (tab: string) => {
  const there = Object.keys({ ...(script.restored ?? {}), ...(state.paneTab ?? {}) }).some((p) => !gone(p) && tabOf(p) === tab);
  if (!there) delete state.tabs?.[tab];
  return !there;
};
const closePane = (id: string) => {
  const tab = tabOf(id);
  state.gone = [...(state.gone ?? []), id];
  for (const r of Object.values(state.rows ?? {}) as string[][]) if (r.includes(id)) r.splice(r.indexOf(id), 1);
  for (const [name, p] of Object.entries(state.agents)) if (p === id) delete state.agents[name];
  emptied(tab);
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
  const root = `${id}:p${next()}`;
  place(root, `${id}:t1`);
  state.tabs = { ...(state.tabs ?? {}), [`${id}:t1`]: "1" };
  out({ workspace: { workspace_id: id, label: state.labels[id] }, root_pane: pane(root) });
} else if (a === "workspace" && b === "get") {
  // Workspaces this fake created keep their label; "workspaces" in the script are ones someone else owns.
  const label = state.labels?.[args[2]!] ?? script.workspaces?.[args[2]!];
  if (script.workspaces && label === undefined) err("workspace_not_found");
  else out({ workspace: { workspace_id: args[2], label: label ?? `gw:${args[2]}` } });
}
else if (a === "tab" && b === "list") out({ tabs: (script.tabList ?? Object.entries({ ...(script.tabs ?? {}), ...(state.tabs ?? {}) }).filter(([id]) => id.split(":")[0] === args[args.indexOf("--workspace") + 1]).map(([id, label]) => ({ tab_id: id, label }))).map((t: Record<string, unknown>) => ({ workspace_id: args[args.indexOf("--workspace") + 1], focused: false, pane_count: 1, agent_status: "unknown", ...t })) });
else if (a === "tab" && b === "create") {
  const ws = args[args.indexOf("--workspace") + 1]!;
  const id = `${ws}:t${next()}`;
  state.tabs = { ...(state.tabs ?? {}), [id]: args[args.indexOf("--label") + 1] };
  const root = `${ws}:p${next()}`;
  place(root, id);
  out({ tab: { tab_id: id, label: state.tabs[id] }, root_pane: pane(root) });
} else if (a === "tab" && b === "get") {
  // Tabs this fake created keep their label; "tabs" in the script are ones already open (someone else's, or a play's from before).
  const label = state.tabs?.[args[2]!] ?? script.tabs?.[args[2]!];
  if (label === undefined) err("tab_not_found");
  else out({ tab: { tab_id: args[2], label, focused: Boolean(focus()) && !gone(focus()!) && tabOf(focus()!) === args[2] } });
}
else if (a === "tab" && b === "rename") {
  state.tabs = { ...(state.tabs ?? {}), [args[2]!]: args[3] };
  console.log("");
} else if (a === "pane" && b === "close") {
  closePane(args[2]!);
  console.log("");
} else if (a === "pane" && b === "get" && gone(args[2]!)) err("pane_not_found");
else if (a === "pane" && b === "get") out({ pane: { ...pane(args[2]!), scroll: { offset_from_bottom: 0, max_offset_from_bottom: 0, viewport_rows: 24 } } });
else if (a === "pane" && b === "list") {
  const ids = [...new Set([...Object.keys(state.paneTab ?? {}), ...Object.keys(script.restored ?? {})])].filter((id) => !gone(id));
  const ws = args[args.indexOf("--workspace") + 1];
  out({ panes: ids.map(pane).filter((p) => !args.includes("--workspace") || p.workspace_id === ws), type: "pane_list" });
} else if (a === "pane" && b === "rename") {
  state.paneLabels = { ...(state.paneLabels ?? {}), [args[2]!]: args[3] };
  console.log("");
} else if (a === "pane" && b === "move") {
  // A pane never moves within its tab, and --no-focus leaves the person where they are.
  const id = args[2]!;
  const to = args.includes("--new-tab") ? `${tabOf(id).split(":")[0]}:t${next()}` : args[args.indexOf("--tab") + 1]!;
  if (gone(id)) err("pane_not_found");
  else if (tabOf(id) === to) out({ move_result: { changed: false, reason: "same_tab" } });
  else if (script.zoomed?.includes(tabOf(id))) out({ move_result: { changed: false, reason: "zoomed" } });
  else {
    const from = tabOf(id);
    state.paneTab = { ...(state.paneTab ?? {}), [id]: to };
    putAfter(id, args.includes("--target-pane") ? args[args.indexOf("--target-pane") + 1] : undefined, to);
    if (!args.includes("--no-focus")) state.focus = id;
    out({ move_result: { changed: true, pane: pane(id), ...(emptied(from) ? { closed_tab_id: from } : {}) } });
  }
} else if (a === "pane" && b === "process-info") {
  // "foreground": {"<pane id>": [[argv...], ...]} answers like Herdr 0.9.5; without it, like an older Herdr that lacks the command.
  const id = args[args.indexOf("--pane") + 1]!;
  if (!script.foreground) err("unknown_command");
  const shell = script.shellPids?.[id] ?? script.shellPids?.["*"];
  if (script.foreground) out({ process_info: { pane_id: id, ...(shell ? { shell_pid: shell } : {}), foreground_processes: (script.foreground[id] ?? (agentAt(id) ? [["claude"]] : script.foreground["*"]) ?? []).map((argv: string[], i: number) => ({ pid: i === 0 && shell ? shell : 100 + i, name: argv[0]!.split("/").pop(), argv0: argv[0], argv })) }, type: "pane_process_info" });
} else if (a === "pane" && b === "read") {
  const at = agentAt(args[2]!);
  const text = (args.includes("visible") ? script.scrolled?.[args[2]!] : undefined) ?? script.paneTexts?.[args[2]!] ?? script.paneTexts?.["*"];
  const all: string = (Array.isArray(text) ? text[at ? 0 : 1] : text) ?? script.paneText ?? (at && script.screens ? screenText(at) : "$ ");
  const lines = args.includes("recent") && args.includes("--lines") ? all.split("\n").slice(-Number(args[args.indexOf("--lines") + 1])).join("\n") : all;
  console.log(args.includes("ansi") && !args.includes("detection") ? lines : lines.replace(/\x1b\[[\d;:]*m/g, ""));
}
else if (a === "pane" && b === "split") {
  const from = args[2]!;
  const id = `${tabOf(from).split(":")[0]}:p${next()}`;
  state.paneTab = { ...(state.paneTab ?? {}), [id]: tabOf(from) };
  putAfter(id, from, tabOf(from));
  out({ pane: pane(id) });
}
// Real Herdr takes the person's focus to the swapped panes, wherever they were (ORCHID-781).
else if (a === "pane" && b === "swap") {
  state.focus = args[args.indexOf("--source-pane") + 1] ?? args[2];
  out({ type: "ok" });
}
else if (a === "agent" && b === "explain") {
  const name = args[2] ?? "";
  if (!state.agents[name]) err("agent_not_found");
  else {
    // Herdr calls Claude's first-run screens idle too: only the prompt box's own rule tells them apart.
    const box = BOX[screen(name)];
    console.log(JSON.stringify({ state: screen(name) === "asking" || screen(name) === "trust" ? "blocked" : screen(name) === "working" ? "working" : "idle", evaluated_rules: [{ region: "prompt_box_body", state: "idle", matched: Boolean(box?.herdr), evidence: { region_preview: box?.herdr ?? "" } }] }));
  }
}
else if (a === "agent" && b === "get") {
  const p = state.agents[args[2] ?? ""];
  const status: string = (p && pressedEsc(p) && script.afterEsc?.[p]) || (script.statuses?.[args[2]!] ?? "idle");
  if (p && status.startsWith("error:")) err(status.slice("error:".length));
  else if (p) out({ agent: { name: args[2], agent_status: status, pane_id: p } });
  else err("agent_not_found");
} else if (a === "agent" && b === "start" && script.failStartPrefix && args[2]?.startsWith(script.failStartPrefix)) err("agent_start_failed");
else if (a === "agent" && b === "prompt" && !args.includes("--wait") && (screen(args[2]) === "asking" || screen(args[2]) === "trust")) err("agent_blocked");
else if (a === "agent" && b === "prompt" && !args.includes("--wait") && script.failPrompt) err(script.failPrompt);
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
} else if (a === "agent" && b === "prompt" && script.failWaitedPrompt) {
  if (script.onPrompt) Bun.spawnSync(["sh", "-c", script.onPrompt], { cwd: process.env.FAKE_HERDR_CWD });
  if (script.failWaitedPrompt === "agent_not_running") delete state.agents[args[2]!];
  err(script.failWaitedPrompt);
}
else if (a === "agent" && b === "prompt") {
  const statuses: string[] = script.promptStatus ?? ["done"];
  const s = statuses[Math.min(state.prompts, statuses.length - 1)];
  state.prompts++;
  if (script.onPrompt) Bun.spawnSync(["sh", "-c", script.onPrompt], { cwd: process.env.FAKE_HERDR_CWD });
  // As the real one: an agent killed while it worked is "done".
  if (script.diesWorking) delete state.agents[args[2]!];
  out({ agent: { name: args[2], agent_status: s, pane_id: "w1:p9" }, type: "agent_prompted" });
} else if (a === "agent" && b === "wait") out({ agent: { name: args[2], agent_status: "done", pane_id: "w1:p9" } });
else if (a === "notification") out({ shown: true });
else if (a === "session" && b === "list") console.log(JSON.stringify({ sessions: [{ name: "default", default: true, socket_path: "/nonexistent.sock" }] }));
else console.log(""); // report-agent, report-metadata, pane run/close/rename: silent success
save();
