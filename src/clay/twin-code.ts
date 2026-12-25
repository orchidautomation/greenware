import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { loadFactory } from "../core/factory.ts";

/**
 * Runs a Python `handler(context)` for simulated Clay, as `workflows code test` and a workflow's code nodes do. An
 * agent wrote that code, so it is locked down:
 * - only when the factory is in twin mode: `runHandlers` reads the mode itself and refuses on live Clay, whoever calls
 * - `python3 -I -S` (the standard library only, as in Clay), an empty environment, a fresh empty folder that is deleted afterwards, nothing on the command line
 * - bubblewrap (no network, no home folder, no other process) or a network namespace on Linux, sandbox-exec on macOS,
 *   when the system has one that works
 * - always: an audit hook that refuses files, sockets, processes and threads, the modules Clay's help lists as
 *   unavailable, limits on CPU, memory and file size, Clay's 1 second for each handler call (counted as the time the
 *   call runs or sleeps, so a busy machine doesn't fail code that Clay would run), a kill from outside,
 *   and a cap on what it returns and prints
 * The audit hook is a fence, not a boundary: a bug in Python itself could get past it. What stands behind it differs:
 * - bubblewrap hides the home folder and blocks the network, so there the hook is a second fence for both
 * - a network namespace and sandbox-exec block the network but leave the user's files readable, so there the hook is
 *   also what stops file reads (the file-size limit still stops writing data, and sandbox-exec refuses any write)
 * - with none of the three, only the hook and the limits stand
 * Clay runs Python only (`workflows code test --help`), so there is no JavaScript equivalent.
 */

/** Clay's own limit for one handler call (`workflows code test --help`). */
export const HANDLER_SECONDS = 1;
/** What one handler call may take by the clock, however little of it the machine gave it. */
const HANDLER_WALL_SECONDS = 5;
/** What the interpreter may take on top of its handlers' time, on a busy machine. */
const STARTUP_MS = 8_000;
/** All the code of one twin call, in the handlers' own time: the same rows pass or fail on any machine. */
export const CODE_BUDGET_MS = 15_000;
/** The same by the clock, starting the interpreters included. The twin's store is locked meanwhile (WAIT_MS and LOCK_STALE_MS in twin-store.ts are both longer). */
export const CODE_WALL_MS = 40_000;
/** The twin's own cap: Clay's is not recorded. */
export const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_PRINT_CHARS = 16 * 1024;
const MAX_CODE_BYTES = 256 * 1024;

/** The code can't be run here at all, so its result is unknown. The caller answers `twin_unsupported` with the hint. */
export class CodeUnavailable extends Error {
  constructor(message: string, readonly hint: string) {
    super(message);
  }
}

export interface HandlerCall {
  /** What `context.get_input(name)` answers. */
  inputs: Record<string, unknown>;
  /** A Repeat node's current item: `context.item`, and the input named "input". */
  item?: { value: unknown };
}

export interface HandlerResult {
  ok: boolean;
  output?: unknown;
  error?: string;
  stderr?: string;
  print?: string;
  /** Set by `context.transition_to(node, branch)` in a conditional's code mode. */
  transition?: { node: string; branch: string | null };
  ms: number;
  /** The part of `ms` the call ran or slept: what its time limit counts. */
  used?: number;
}

/** Modules Clay's help names as unavailable, and those that reach the same things another way. */
const BLOCKED_MODULES = [
  "socket", "http", "urllib.request", "subprocess", "threading", "asyncio", "logging", "pathlib", "zoneinfo",
  "_socket", "ssl", "_ssl", "socketserver", "select", "selectors", "ftplib", "smtplib", "poplib", "imaplib", "telnetlib", "xmlrpc",
  "_posixsubprocess", "multiprocessing", "_multiprocessing", "concurrent", "pty", "signal", "resource", "ctypes", "_ctypes", "cffi",
  "shutil", "tempfile", "glob", "mmap", "sqlite3", "_sqlite3", "dbm", "webbrowser", "venv", "ensurepip", "pip", "site", "code", "pdb",
];

/**
 * C modules that open files or devices, start another interpreter or reach memory without telling the audit hook. The
 * hook refuses to load them, since the import blocker above is Python the code could remove.
 */
const BLOCKED_EXTENSIONS = [
  "readline", "_gdbm", "_dbm", "_posixshmem", "_curses", "_curses_panel", "_ctypes", "_socket", "_ssl", "_sqlite3", "_posixsubprocess", "_multiprocessing", "mmap",
  "termios", "fcntl", "spwd", "nis", "ossaudiodev", "_interpreters", "_interpchannels", "_interpqueues", "_xxsubinterpreters", "_xxinterpchannels",
  "_testcapi", "_testinternalcapi", "_testlimitedcapi", "_testbuffer", "_testclinic", "_testmultiphase", "_testsinglephase",
];

/**
 * The interpreter's whole program, passed with -c. It reads one JSON payload from stdin, prints the payload's mark once
 * it is ready (so the caller knows the sandbox worked before any of the agent's code ran), then the results.
 */
const HARNESS = String.raw`
import sys, json, os, io, time, traceback, signal
def main():
    p = json.loads(sys.stdin.buffer.read())
    mark, seconds, blocked = p["mark"], p["seconds"], frozenset(p["blocked"])
    out = os.dup(1)
    def limit(name, value):
        try:
            import resource
            kind = getattr(resource, name)
            resource.setrlimit(kind, (value, value))
        except Exception:
            pass
    limit("RLIMIT_CORE", 0)
    limit("RLIMIT_FSIZE", 0)
    limit("RLIMIT_AS", 1 << 30)
    limit("RLIMIT_CPU", int(len(p["calls"]) * seconds) + 5)
    limit("RLIMIT_NPROC", 0)
    class Blocker:
        @staticmethod
        def find_spec(name, path=None, target=None):
            if name in blocked or name.split(".")[0] in blocked:
                raise ModuleNotFoundError("No module named '%s'" % name, name=name)
            return None
    class Timeout(BaseException):
        pass
    timer, real, mono, cpu, pause = signal.setitimer, signal.ITIMER_REAL, time.monotonic, time.process_time, time.sleep
    # What counts against the limit: the time the call ran, and the time it slept. Not the time it waited for the machine.
    began, ran, slept, asleep = 0.0, 0.0, 0.0, None
    def used():
        return cpu() - ran + slept + (0.0 if asleep is None else mono() - asleep)
    def sleep(secs):
        nonlocal slept, asleep
        asleep = mono()
        try:
            pause(secs)
        finally:
            slept, asleep = slept + mono() - asleep, None
    time.sleep = sleep
    def expired(*_):
        if used() >= seconds or mono() - began >= p["wall"]:
            raise Timeout()
    signal.signal(signal.SIGALRM, expired)
    write = os.write
    def install():
        # The code can patch any Python function or builtin and read any frame, so the guard calls only methods of exact
        # strings, and holds all it needs as defaults: no global, no closure, and no name left in a frame that is still alive.
        roots = {d for d in [os.path.dirname(os.__file__)] + sys.path if d and "python3" in d}
        library = tuple({d + os.sep for r in roots for d in (r, os.path.realpath(r))})
        denied = ("socket.", "subprocess.", "ctypes.", "shutil.", "tempfile.", "glob.", "pty.", "http.", "urllib.", "ftplib.", "smtplib.", "poplib.",
                  "imaplib.", "nntplib.", "telnetlib.", "sqlite3.", "webbrowser.", "winreg.", "msvcrt.", "fcntl.", "mmap.", "syslog.", "signal.", "resource.",
                  "_thread.start", "os.", "gc.get", "cpython.PyInterpreterState", "code.__new__", "sys.settrace", "sys.setprofile", "sys.addaudithook")
        def guard(event, args, denied=denied, library=library, extensions=frozenset(p["extensions"]), type=type, str=str, int=int, len=len,
                  writes=os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND, PermissionError=PermissionError):
            if event == "open" or event == "os.listdir" or event == "os.scandir":
                path = args[0] if len(args) else None
                if type(path) is str and (path + "/").startswith(library) and "/../" not in path + "/":
                    if event != "open":
                        return
                    mode, flags = args[1], args[2]
                    if (mode is None or (type(mode) is str and "w" not in mode and "a" not in mode and "x" not in mode and "+" not in mode)) and type(flags) is int and not flags & writes:
                        return
                raise PermissionError("code nodes cannot open files")
            if event == "import":
                if type(args[0]) is not str or args[0].rpartition(".")[2] in extensions:
                    raise PermissionError("code nodes cannot load this module")
            elif event.startswith(denied):
                raise PermissionError("code nodes have no files, network, processes or threads (%s)" % event)
        sys.addaudithook(guard)
    class Context:
        def __init__(self, call):
            self._inputs = dict(call["inputs"])
            self._undeclared = []
            if "item" in call:
                self.item = call["item"]
                self._inputs.setdefault("input", call["item"])
            self.transition = None
        def get_input(self, name, default=None):
            return self._inputs.get(name, default)
        def __getitem__(self, name):
            return self._inputs[name]
        def transition_to(self, node, branch=None):
            self.transition = {"node": str(node), "branch": None if branch is None else str(branch)}
    class Printed(io.StringIO):
        def write(self, text):
            room = p["maxPrint"] - self.tell()
            if room > 0:
                super().write(text[:room])
            return len(text)
    dumps, format_exc = json.dumps, traceback.format_exc
    for name in list(sys.modules):
        if name in blocked:
            del sys.modules[name]
    sys.meta_path.insert(0, Blocker)
    write(out, (mark + "ready\n").encode())
    install()
    results = []
    for call in p["calls"]:
        printed = Printed()
        sys.stdout = sys.stderr = printed
        began, ran, slept, asleep = mono(), cpu(), 0.0, None
        r = {}
        try:
            try:
                timer(real, seconds, 0.05)
                scope = {"__name__": "handler", "__builtins__": __builtins__}
                exec(compile(p["code"], "<handler>", "exec"), scope)
                handler = scope.get("handler")
                if not callable(handler):
                    raise NameError("the code defines no handler(context) function")
                context = Context(call)
                value = handler(context)
                text = dumps(value, allow_nan=False)
                timer(real, 0)
                if len(text) > p["maxOutput"]:
                    raise ValueError("the output is over %d bytes" % p["maxOutput"])
                r = {"ok": True, "output": json.loads(text)}
                if context.transition:
                    r["transition"] = context.transition
            finally:
                timer(real, 0)
        except Timeout:
            r = {"ok": False, "error": "TimeoutError: the code ran longer than %g second" % seconds}
        except BaseException as e:
            r = {"ok": False, "error": ("%s: %s" % (type(e).__name__, e))[:2000], "stderr": format_exc()[-4000:]}
        text = printed.getvalue()
        if text:
            r["print"] = text
        r["ms"], r["used"] = round((mono() - began) * 1000), round(used() * 1000)
        results.append(r)
    data = (mark + dumps(results) + "\n").encode()
    while data:
        data = data[write(out, data):]
main()
`;

/** Where Python 3 is, best first: the system's own, then the PATH's, never one inside the factory (an agent can write there). */
function interpreters(root: string): string[] {
  const inside = (p: string) => { const r = relative(resolve(root), p); return !r.startsWith("..") && !isAbsolute(r); };
  // macOS's /usr/bin/python3 is a stub that opens an installer window when Python is missing.
  const system = process.platform === "darwin"
    ? ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/Library/Developer/CommandLineTools/usr/bin/python3"]
    : ["/usr/bin/python3", "/usr/local/bin/python3"];
  const onPath = Bun.which("python3");
  const found = [...system, ...(onPath && isAbsolute(onPath) && !(process.platform === "darwin" && onPath === "/usr/bin/python3") ? [onPath] : [])]
    .filter((p) => existsSync(p) && !inside(p) && !inside(realpathSync(p)));
  return [...new Set(found)];
}

/** Ways to start the interpreter, most locked down first. Each is tried until one reports ready; the last needs nothing. */
function sandboxes(python: string, work: string): { command: string; args: string[]; cwd: string }[] {
  const real = realpathSync(python);
  const out: { command: string; args: string[]; cwd: string }[] = [];
  if (process.platform === "linux") {
    if (existsSync("/usr/bin/bwrap")) {
      const prefix = dirname(dirname(real));
      out.push({
        command: "/usr/bin/bwrap", cwd: work,
        args: [
          "--unshare-all", "--die-with-parent", "--new-session", "--ro-bind", "/usr", "/usr", "--ro-bind-try", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64",
          ...(prefix === "/usr" || prefix.startsWith("/usr/") || prefix === "/" ? [] : ["--ro-bind", prefix, prefix]),
          "--bind", work, "/work", "--chdir", "/work", real,
        ],
      });
    }
    if (existsSync("/usr/bin/unshare")) out.push({ command: "/usr/bin/unshare", cwd: work, args: ["--user", "--map-root-user", "--net", real] });
  }
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    out.push({ command: "/usr/bin/sandbox-exec", cwd: work, args: ["-p", "(version 1)(allow default)(deny network*)(deny file-write*)", python] });
  }
  out.push({ command: python, cwd: work, args: [] });
  return out;
}

function parseResults(line: string, count: number): HandlerResult[] | null {
  try {
    const v = JSON.parse(line) as HandlerResult[];
    return Array.isArray(v) && v.length === count ? v : null;
  } catch {
    return null; // cut off by the output cap or a kill
  }
}

/** Milliseconds one twin call has spent on code: in the handlers, and by the clock. A new one is made for each call. */
export interface CodeBudget {
  spent: number;
  wall?: number;
}

export interface HandlerOptions {
  root: string;
  code: string;
  calls: HandlerCall[];
  budget: CodeBudget;
  /** Tests only: null behaves as a machine without Python. */
  python?: null;
}

/** The result of `handler(context)` for each call, in order, each in a fresh module scope. */
export function runHandlers(o: HandlerOptions): HandlerResult[] {
  // Read here, not taken from the caller: no path that forgets the mode can run an agent's code for a live client.
  if (loadFactory(o.root).config.clay !== "twin") throw new Error("Code nodes run on this machine only in twin mode; this factory is on live Clay");
  if (!o.calls.length) return [];
  if (Buffer.byteLength(o.code) > MAX_CODE_BYTES) return o.calls.map(() => ({ ok: false, error: `the code is over ${MAX_CODE_BYTES} bytes`, ms: 0 }));
  const pythons = o.python === null ? [] : interpreters(o.root);
  const mark = `gw-${randomUUID()}:`;
  const payload = JSON.stringify({ mark, code: o.code, calls: o.calls.map((c) => ({ inputs: c.inputs, ...(c.item ? { item: c.item.value ?? null } : {}) })), seconds: HANDLER_SECONDS, wall: HANDLER_WALL_SECONDS, blocked: BLOCKED_MODULES, extensions: BLOCKED_EXTENSIONS, maxOutput: MAX_OUTPUT_BYTES, maxPrint: MAX_PRINT_CHARS });
  for (const python of pythons) {
    const work = mkdtempSync(join(tmpdir(), "gw-twin-code-"));
    try {
      for (const box of sandboxes(python, work)) {
        const left = CODE_WALL_MS - (o.budget.wall ?? 0);
        const allowed = STARTUP_MS + o.calls.length * HANDLER_WALL_SECONDS * 1000;
        const overBudget = (ms: number, what: string) => new CodeUnavailable(`more than ${ms / 1000} seconds of ${what} in one call`, "run fewer rows at a time");
        if (o.budget.spent >= CODE_BUDGET_MS) throw overBudget(CODE_BUDGET_MS, "code");
        if (left <= 0) throw overBudget(CODE_WALL_MS, "waiting for code");
        const started = Date.now();
        const r = spawnSync(box.command, [...box.args, "-I", "-S", "-B", "-c", HARNESS], {
          cwd: box.cwd, env: {}, input: payload, encoding: "utf8", killSignal: "SIGKILL",
          timeout: Math.min(left, allowed), maxBuffer: MAX_OUTPUT_BYTES * (o.calls.length + 1),
        });
        const took = Date.now() - started;
        o.budget.wall = (o.budget.wall ?? 0) + took;
        const lines = (r.stdout ?? "").split("\n").filter((l) => l.startsWith(mark)).map((l) => l.slice(mark.length));
        if (lines[0] !== "ready") continue; // none of the agent's code has run: try the next way to start it
        const answers = lines.length > 1 ? parseResults(lines.at(-1)!, o.calls.length) : null;
        o.budget.spent += answers ? answers.reduce((n, a) => n + (a.used ?? a.ms), 0) : took;
        if (answers) return answers.map(({ used: _, ...a }) => a);
        const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || r.signal === "SIGXCPU";
        if (timedOut && left < allowed) throw overBudget(CODE_WALL_MS, "waiting for code");
        // One call took the interpreter down with it: run each alone, so only that one fails. Handlers can change nothing, so running one twice is safe.
        if (o.calls.length > 1) return o.calls.flatMap((c) => runHandlers({ ...o, calls: [c] }));
        const error = timedOut ? `TimeoutError: the code ran longer than ${HANDLER_SECONDS} second` : "the code stopped without returning (it used too much memory or output, or ended the process)";
        return o.calls.map(() => ({ ok: false, error, ms: Date.now() - started }));
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  throw new CodeUnavailable("running Python code: no working python3 on this machine", "install Python 3 so simulated Clay can run code nodes; until then treat what this code returns as unknown");
}
