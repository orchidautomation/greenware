#!/usr/bin/env bun
/**
 * Claude Code PreToolUse hook (the Greenware plugin): deny tool writes to the files in a Greenware factory that only
 * the engine writes. Most are signed (setup.json, approvals/*.json, state.json, snapshot.json): a hand edit makes the
 * engine ignore the file, which voids a gate approval (GitHub #159). The denial names the gw command to use instead.
 *
 * Self-contained on purpose: a marketplace install copies the plugin without Greenware's src/, so this file imports
 * nothing from it. ENGINE_OWNED_PLAY_FILES in src/runner/headless.ts is the engine's list; test/signed-files-hook.test.ts
 * keeps the two in step. The Bash check is best effort (redirections, tee, sed -i, cp/mv, rm, interpreters writing a
 * named file). The engine's own error, which names a failed signature, is the second line of defence.
 *
 * Fails open: any error in here allows the tool call (exit 0, no output), so a broken guard never blocks a session.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Files in a play folder (plays/<client>/<play>/) only the engine writes. `dir/**` covers the folder. */
export const PLAY_FILES = [
  "state.json", "approvals/**", "snapshot.json", "setup.json", "events.jsonl", "published.json", "function-contracts.json", "feedback/**", ".clay-recheck.json",
  "search-size.json", "segment-count.json", "segment-saved.json", "build/graph.json", "next-time.json", "made-events.json",
];

export interface Hit {
  root: string;
  /** Factory-relative path. */
  rel: string;
  /** `<client>/<play>` for a play file. */
  play?: string;
  /** The play-relative file (setup.json, approvals/A.json) or the factory file. */
  file: string;
}

function findFactory(start: string): string | null {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, "factory.yaml"))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** The path with symlinks resolved as far as it exists (a new file's folder still resolves). */
function realish(p: string): string {
  let existing = p;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const up = dirname(existing);
    if (up === existing) return p;
    rest.unshift(basename(existing));
    existing = up;
  }
  try {
    return join(realpathSync(existing), ...rest);
  } catch {
    return p;
  }
}

function matchesPlayFile(file: string): boolean {
  return PLAY_FILES.some((pat) => (pat.endsWith("/**") ? file.startsWith(pat.slice(0, -2)) && file.length > pat.length - 2 : file === pat));
}

/** Whether an absolute path is an engine-owned file in a Greenware factory. */
export function protectedFile(path: string): Hit | null {
  const abs = realish(resolve(path));
  const root = findFactory(dirname(abs));
  if (!root) return null;
  const rel = relative(root, abs).split(sep).join("/");
  if (rel.startsWith("../")) return null;
  const play = /^plays\/([^/]+)\/([^/]+)\/(.+)$/.exec(rel);
  if (play && matchesPlayFile(play[3]!)) return { root, rel, play: `${play[1]}/${play[2]}`, file: play[3]! };
  if (/^clients\/[^/]+\/ledger\.jsonl$/.test(rel) || rel === ".greenware/secret" || rel === ".greenware") return { root, rel, file: rel };
  return null;
}

/** What to tell the agent instead: the file is the engine's, and the command that does what the edit was for. */
export function advice(hit: Hit): string {
  const ref = hit.play ?? "<client>/<play>";
  const head = `${hit.rel} is written only by the Greenware engine`;
  const f = hit.file;
  if (f === "setup.json") {
    return `${head}, which signs it: a hand edit makes the engine ignore it, and that voids the play's Gate A approval. To record a person's to-do as done (and its value, such as a sig_ id), the person runs: gw todo done ${ref} <key> --value '<value>'. Then gw retry ${ref}.`;
  }
  if (f.startsWith("approvals/")) return `${head}, which signs it: a hand edit voids the gate. A person decides gates with gw approve, gw reject or gw reopen ${ref} --gate A|B.`;
  if (f === "state.json") return `${head}, which signs it: a hand edit stops the play. Move a play with gw retry, gw stop or gw reopen ${ref}; gw show ${ref} says what it needs.`;
  if (f === "feedback/" || f.startsWith("feedback/")) return `${head}: it holds the person's own words. A person gives them with gw answer, gw approve/reject --comment or gw accept on ${ref}.`;
  if (f === "events.jsonl") return `${head}: it is the play's log. Read it with gw logs ${ref}.`;
  if (/ledger\.jsonl$/.test(f)) return `${head}: it records every Clay call gw clay makes for the client. Only gw clay appends calls to it, and a person records what an interrupted call did with gw client resolve-call.`;
  if (f.startsWith(".greenware")) return `${head}: it ${f === ".greenware" ? "holds" : "is"} the factory's signing secret. Never write it from an agent; a person copies the original over by hand if a factory moved machines.`;
  return `${head}, which signs it (Build, Verify, Spec or Publish records it). A hand edit makes the engine ignore it. Use gw retry ${ref}, or gw reopen ${ref} --gate A|B to have the stage record it again.`;
}

// ---- Bash: the files a shell command would write ------------------------------------------------------------------

/** Shell words of one command, with redirection operators as their own tokens. Quotes are honoured, not expansions. */
function words(segment: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let started = false;
  const end = () => {
    if (started) out.push(cur);
    cur = "";
    started = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < segment.length) cur += segment[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === "\\" && i + 1 < segment.length) {
      cur += segment[++i];
      started = true;
    } else if (/\s/.test(c)) end();
    else if (c === ">") {
      // 2> &> 1>> >| : the fd before it is part of the operator, not a word.
      if (/^(\d+|&)$/.test(cur)) {
        cur = "";
        started = false;
      }
      end();
      if (segment[i + 1] === ">" || segment[i + 1] === "|") i++;
      out.push(">");
    } else if (c === "<") {
      // Input (< file, << heredoc, <<< string): the word after it is read, never written.
      end();
      while (segment[i + 1] === "<") i++;
      out.push("<");
    } else {
      cur += c;
      started = true;
    }
  }
  end();
  return out;
}

/** Split on ; && || | & and newlines outside quotes (a heredoc body comes along as words, which is fine here). */
function segments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    if (c === "\n" || c === ";" || ((c === "&" || c === "|") && command[i - 1] !== ">" && command[i + 1] !== ">")) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

const PLAY_NAME = /(?:^|[\s'"=(,/])((?:[\w.~$@{}+-]*\/)*(?:setup|state|snapshot|published|function-contracts|search-size|segment-count|segment-saved|made-events)\.json|(?:[\w.~$@{}+-]*\/)*approvals\/[\w.-]+|(?:[\w.~$@{}+-]*\/)*feedback\/[\w./-]+|(?:[\w.~$@{}+-]*\/)*(?:events|ledger)\.jsonl|(?:[\w.~$@{}+-]*\/)*\.clay-recheck\.json|(?:[\w.~$@{}+-]*\/)*\.greenware\/secret)(?=$|[\s'"),;])/g;
const INTERPRETERS = new Set(["python", "python3", "node", "bun", "deno", "ruby", "perl", "php", "osascript"]);
const WRITES_IN_CODE = /\.write|write_text|writeFile|writeSync|dump\(|open\([^)]*['"][wax+]|File\.write|>\s*\$|unlink|rename|rmSync|os\.remove|Bun\.write/;

function expand(word: string, env: NodeJS.ProcessEnv): string | null {
  let w = word.replace(/^~(?=\/|$)/, env.HOME ?? "~");
  w = w.replace(/\$\{?(HOME|GW_HOME|PWD)\}?/g, (_, v: string) => env[v] ?? "");
  return /[$`*?]/.test(w) ? null : w;
}

/** Absolute paths (or unresolvable words that name an engine file) a shell command would write. */
export function bashTargets(command: string, cwd: string, env: NodeJS.ProcessEnv = process.env): { paths: string[]; unresolved: string[] } {
  const paths: string[] = [];
  const unresolved: string[] = [];
  let dir = cwd;
  const add = (word: string | undefined) => {
    if (!word || word.startsWith("&") || word === "-" || word === "/dev/null") return;
    const w = expand(word, env);
    if (w === null) unresolved.push(word);
    else paths.push(isAbsolute(w) ? w : resolve(dir, w));
  };
  for (const seg of segments(command)) {
    const ws = words(seg);
    for (let i = 0; i < ws.length; i++) if (ws[i] === ">") add(ws[i + 1]);
    const args = ws.filter((w, i) => w !== ">" && w !== "<" && ws[i - 1] !== ">" && ws[i - 1] !== "<");
    while (args.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0]!) || ["sudo", "command", "env", "exec", "nohup", "time"].includes(args[0]!))) args.shift();
    const [cmd0, ...rest] = args;
    if (!cmd0) continue;
    const name = basename(cmd0);
    const files = rest.filter((a) => !a.startsWith("-"));
    if (name === "cd") {
      const w = expand(files[0] ?? env.HOME ?? "", env);
      if (w !== null) dir = isAbsolute(w) ? w : resolve(dir, w);
      continue;
    }
    // Where the last word names a folder, each file lands in it under its own name.
    const intoLast = () => {
      const t = rest.findIndex((a) => a === "-t" || a === "--target-directory");
      const into = t >= 0 ? rest[t + 1] : /^--target-directory=(.*)$/.exec(rest.find((a) => a.startsWith("--target-directory=")) ?? "")?.[1];
      const dest = into ?? files.at(-1);
      const w = dest === undefined ? null : expand(dest, env);
      const abs = w === null ? null : isAbsolute(w) ? w : resolve(dir, w);
      if (abs && (into !== undefined || (existsSync(abs) && statSync(abs).isDirectory()))) {
        files.filter((x) => x !== dest).forEach((src) => add(join(abs, basename(src.replace(/^[^/]*:/, "")))));
      } else add(dest);
    };
    if (name === "tee" || name === "rm" || name === "unlink" || name === "truncate" || name === "shred") files.forEach(add);
    else if (name === "mv") {
      files.forEach(add);
      intoLast();
    }
    else if ((name === "sed" || name === "gsed" || name === "perl") && rest.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"))) files.forEach(add);
    else if (["cp", "ln", "install", "rsync", "scp", "sftp"].includes(name)) {
      intoLast();
      // sftp takes its commands from a file or a heredoc: a key named anywhere in them is one it may write.
      if (name === "sftp") for (const m of command.matchAll(PLAY_NAME)) add(m[1]);
    } else if (name === "curl" || name === "wget") {
      rest.forEach((a, i) => {
        if (/^(-[a-zA-Z]*[oO]|--output|--output-document)$/.test(a)) add(rest[i + 1]);
        else add(/^(?:--output(?:-document)?=|-[oO])(.+)$/.exec(a)?.[1]);
      });
    } else if (name === "dd") rest.filter((a) => a.startsWith("of=")).forEach((a) => add(a.slice(3)));
    else if (INTERPRETERS.has(name) || /^python3?\.\d+$/.test(name)) {
      // Code that writes and names an engine file anywhere in the command (a -c string, a heredoc).
      if (!WRITES_IN_CODE.test(command)) continue;
      for (const m of command.matchAll(PLAY_NAME)) add(m[1]);
    }
  }
  return { paths, unresolved };
}

const ENGINE_NAME = /(^|\/)((setup|state|snapshot|published|function-contracts|search-size|segment-count|segment-saved|made-events)\.json|approvals\/[^/]+|feedback\/.+|events\.jsonl|ledger\.jsonl|\.clay-recheck\.json|\.greenware\/secret)$/;

// ---- the hook ----------------------------------------------------------------------------------------------------

interface HookInput {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
}

/** Why the tool call must be denied, or null to allow it. */
export function decide(input: HookInput, env: NodeJS.ProcessEnv = process.env): string | null {
  // The session's folder: the hook's JSON names it, else signed-files.sh passes it as PWD (this process runs in the
  // plugin's own folder, ORCHID-720).
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : env.PWD || process.cwd();
  const tool = input.tool_name ?? "";
  const ti = input.tool_input ?? {};
  if (tool === "Write" || tool === "Edit" || tool === "MultiEdit" || tool === "NotebookEdit") {
    const p = ti.file_path ?? ti.notebook_path;
    if (typeof p !== "string" || !p) return null;
    const hit = protectedFile(isAbsolute(p) ? p : resolve(cwd, p));
    return hit ? advice(hit) : null;
  }
  if (tool === "Bash") {
    const command = ti.command;
    if (typeof command !== "string" || !command) return null;
    const { paths, unresolved } = bashTargets(command, cwd, env);
    for (const p of paths) {
      const hit = protectedFile(p);
      if (hit) return advice(hit);
    }
    // A target behind a variable ($PLAY/setup.json) can't be resolved: inside a factory, an engine file name is enough.
    const inFactory = findFactory(realish(resolve(cwd))) ?? (env.GW_HOME && existsSync(join(env.GW_HOME, "factory.yaml")) ? env.GW_HOME : null);
    const named = unresolved.find((w) => ENGINE_NAME.test(w));
    if (inFactory && named) return `${named} looks like a file only the Greenware engine writes (it signs setup.json, approvals, state.json and snapshot.json; a hand edit voids the play's approval). Use a gw command instead: gw todo done <client>/<play> <key> --value '<value>' records a person's to-do; gw approve, gw reject, gw reopen and gw retry move a play.`;
  }
  return null;
}

if (import.meta.main) {
  try {
    const input = JSON.parse(readFileSync(0, "utf8")) as HookInput;
    const reason = decide(input);
    if (reason) {
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } })}\n`);
    }
  } catch {
    // Fail open: a guard that can't read its input allows the call.
  }
  process.exit(0);
}
