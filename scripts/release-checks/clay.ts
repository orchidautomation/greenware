/** The way to Clay the release checks use: what may run in each part, on what, and whether the login is still the same. */
import { z } from "zod";
import { classify } from "../../src/clay/classes.ts";
import { argParts, clayx } from "../../src/clay/clayx.ts";
import { ClayTwin } from "../../src/clay/twin.ts";
import { runClay } from "../../src/cli/claycli.ts";
import { clayConfigHome, type Factory } from "../../src/core/factory.ts";
import type { ClientConfig } from "../../src/core/schemas.ts";
import { type Io, kept, NotRun, type Ran, readKept, shape, Skipped, StopPart, writePrivate, yes } from "./record.ts";

export const SOQL = { package: "d0c0a70d-7c1e-40de-b214-9d8d82672770", key: "salesforce-lookup-via-soql" } as const;

export interface Answer {
  exitCode: number;
  json?: unknown;
  error?: { code: string; message: string; details?: unknown };
}

// What this script made --------------------------------------------------------------------------------------------------

const MadeThing = z.object({
  kind: z.enum(["workflow", "trigger", "audience", "request"]),
  /** Null while Clay hasn't said: the call was sent, and the name finds it again. */
  id: z.string().nullable(),
  name: z.string(),
  workspace: z.string(),
  at: z.string(),
  gone: z.literal(true).optional(),
  /** The request Clay held its making for: until that is really denied, somebody may approve it. */
  held: z.string().optional(),
  /** A request this script said no to, so what it held never ran. */
  denied: z.literal(true).optional(),
});
export type MadeThing = z.infer<typeof MadeThing>;

/** Every thing the script made, written down before Clay is asked to make it, so a run that is cut off can be cleaned up. */
export class Made {
  readonly things: MadeThing[];
  constructor(private readonly path: string) {
    this.things = readKept(path, z.array(MadeThing)) ?? [];
  }
  /** Something was made in this workspace before, gone or not. */
  knows(workspace: string): boolean {
    return this.things.some((t) => t.workspace === workspace);
  }
  save(): void {
    writePrivate(this.path, this.things);
  }
  add(t: Omit<MadeThing, "at">): MadeThing {
    const thing = { ...t, at: new Date().toISOString() };
    this.things.push(thing);
    this.save();
    return thing;
  }
  left(workspace: string): MadeThing[] {
    return this.things.filter((t) => t.workspace === workspace && !t.gone);
  }
  owns(kind: MadeThing["kind"], id: string | undefined, workspace: string): boolean {
    return !!id && this.left(workspace).some((t) => t.kind === kind && t.id === id);
  }
}

/** The changes Part C may ask Clay for, and what each one's first argument must be: something this script made. */
const CHANGES: Record<string, MadeThing["kind"] | "new"> = {
  "workflows create": "new",
  "audiences create": "new",
  "workflows triggers create": "workflow",
  "workflows nodes create": "workflow",
  "workflows nodes update": "workflow",
  "workflows nodes test": "workflow",
  "workflows test-data add": "workflow",
  "workflows test-data run": "workflow",
  "workflows publish": "workflow",
  "workflows delete": "workflow",
  "workflows triggers update": "trigger",
  "audiences archive": "audience",
  "approvals approve": "request",
  "approvals deny": "request",
};

/** Why a command may not run in this part, or null when it may. Reads always may; everything else is on a list. */
export function refusal(part: "b" | "c", args: string[], made: Made, workspace: string): string | null {
  const c = classify(args);
  const command = c.path.join(" ");
  if (c.unknown) return `clay ${command} isn't a command of the pinned Clay CLI`;
  if (c.cls === "read") return null;
  if (part === "b") {
    if (command !== "workflows actions test") return `Part B only reads, and clay ${command} is a ${c.cls} command`;
    const { positionals, flags } = argParts(args, c.path.length);
    let query: unknown;
    try {
      query = (JSON.parse(flags.get("--inputs") ?? "") as { soql_query?: unknown }).soql_query;
    } catch {
      /* no query is refused below */
    }
    if (positionals[0] !== SOQL.package || positionals[1] !== SOQL.key || typeof query !== "string" || !/^SELECT\s/.test(query)) return "Part B may run one action only: a SELECT in the client's Salesforce";
    return null;
  }
  const on = CHANGES[command];
  if (!on) return `Part C has no use for clay ${command}`;
  if (command === "workflows publish" && !args.includes("--no-launch-sequences")) return "a publish here never launches sequences";
  if (command === "approvals approve" && args.includes("--always-allow")) return "a standing rule is never saved here";
  if (on === "new") return null;
  const id = argParts(args, c.path.length).positionals[0];
  return made.owns(on, id, workspace) ? null : `clay ${command} on ${id ?? "nothing"}: this script didn't make it`;
}

// Asking Clay --------------------------------------------------------------------------------------------------------------

export const quote = (a: string) => (/^[\w./:=,@+-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`);
export const shown = (args: readonly string[]) => `clay ${args.map(quote).join(" ")}`;
/** The command as it is kept: record and user ids are plain numbers, and a filter names the client's own fields. */
function saved(args: readonly string[]): string {
  return shown(args.map((a, i) => {
    if (args[i - 1] === "list-values") return "<field>";
    if (args[i - 1] === "--filter" && a.startsWith("{")) return JSON.stringify(shape(JSON.parse(a), { filter: true }));
    if (args[i - 1] === "--query") return a.replace(/\b(?!(?:is_won|is_closed)\b)\w+(?= (?:is_null\b|is_not_null\b|not_in\b|!?=))/g, "<field>");
    return /^\d+(,\d+)*$/.test(a) && args[i - 1] !== "--limit" ? "<ids>" : a;
  }));
}

/** One call, live or simulated. */
function call(factory: Factory, client: ClientConfig, args: string[], timeout: number): { exitCode: number; stdout: string; stderr: string; cut?: boolean } {
  if (factory.config.clay === "twin") {
    const twin = new ClayTwin(factory.root, { workspaceName: `${client.name} (twin)`, configHome: clayConfigHome(factory, client) }).exec(args, factory.root, "default");
    if (twin) return twin;
    // clayx answers some reads from recorded files; it runs nothing else for a person, and that refusal isn't Clay's.
    if (classify(args).cls === "read") return clayx(args, { factory, client, stage: "human", mode: "twin" });
    return { exitCode: 80, stdout: "", stderr: JSON.stringify({ error: { code: "twin_unsupported", message: "simulated Clay doesn't model this command" } }) };
  }
  // Clay's action list alone is several MB; the default limit would cut it.
  const options = { env: { ...process.env, CLAY_CONFIG_HOME: clayConfigHome(factory, client) }, timeout, maxBuffer: 256 * 1024 * 1024 };
  const r = runClay(args, options);
  // Ctrl-C reaches the Clay CLI too. What it was doing may have worked, so that is nobody's refusal.
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  if ((r.signal && !timedOut) || (r.status !== null && [129, 130, 137, 143].includes(r.status))) return { exitCode: r.status ?? 130, stdout: "", stderr: "", cut: true };
  if (r.error) {
    return { exitCode: timedOut ? 81 : 5, stdout: "", stderr: JSON.stringify({ error: { code: timedOut ? "timeout" : "spawn_failed", message: timedOut ? `no answer in ${timeout / 1000} seconds` : r.error.message } }) };
  }
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export class Clay {
  /** The client's own words and this login's, for the redaction. */
  known: string[] = [];
  workspace = "";
  timeout = 60_000;
  /** How often whoami is asked again after a network error, a timeout or a rate limit, and after how long. */
  retries = 2;
  pause = 1_000;
  /** Things Clay never listed, which the person looked for in Clay and didn't see. */
  looked = 0;
  /** How many commands were sent for a check, answered or not. */
  sends = 0;
  beforeSend = () => {};
  /** Every answer to a command of a check, with what was sent. */
  answered = (_args: readonly string[], _a: Answer): void => {};

  constructor(
    readonly factory: Factory,
    readonly client: ClientConfig,
    private readonly part: "b" | "c",
    readonly made: Made,
    readonly io: Io,
  ) {}

  get simulated(): boolean {
    return this.factory.config.clay === "twin";
  }

  private send(args: string[]): Answer {
    const r = call(this.factory, this.client, args, this.timeout);
    if (r.cut) throw new StopPart("The Clay command was cut off while it ran, so it may or may not have worked. Nothing more was sent.");
    if (r.exitCode === 0) return { exitCode: 0, json: parsed(r.stdout) };
    const e = (parsed(r.stderr) as { error?: { code?: unknown; message?: unknown; details?: unknown } } | undefined)?.error;
    return { exitCode: r.exitCode, error: { code: /^[\w.-]{1,60}$/.test(String(e?.code)) ? String(e!.code) : "no_code", message: String(e?.message ?? (r.stderr.trim() || "no message")), ...(e?.details === undefined ? {} : { details: e.details }) } };
  }

  /** The workspace this login opens now. One lost answer doesn't end the part: it only reads, so it is asked again, twice at most. */
  whoami(): { id: string; name: string; role: string; words: string[] } {
    let a = this.send(["whoami"]);
    for (let again = 0; again < this.retries && [4, 5, 81].includes(a.exitCode); again++) {
      const { retryAfter } = obj(a.error?.details);
      Bun.sleepSync(typeof retryAfter === "number" ? Math.min(Math.max(retryAfter * 1_000, this.pause), 30_000) : this.pause);
      a = this.send(["whoami"]);
    }
    const j = a.json as { user?: { name?: string; email?: string; role?: string }; workspace?: { id?: string; name?: string } } | undefined;
    if (a.exitCode !== 0 || !j?.workspace?.id) throw new StopPart(`Clay didn't say which workspace this login opens (${said(a)}). ${next(a)}`);
    const words = [j.user?.name, j.user?.email, ...(j.user?.name ?? "").split(/\s+/), j.workspace.name, String(j.workspace.id)];
    return { id: String(j.workspace.id), name: j.workspace.name ?? "(no name)", role: j.user?.role ?? "not said", words: words.filter((w): w is string => !!w) };
  }

  /**
   * Runs one command that was shown and agreed to. A change first makes sure the login still opens the same workspace.
   * `hide`: a client's own words that Clay may repeat in a refusal, kept off the screen too.
   */
  run(ran: Ran[], args: string[], o: { rows?: boolean; quiet?: boolean; hide?: readonly string[] } = {}): Answer {
    const no = refusal(this.part, args, this.made, this.workspace);
    if (no) throw new Error(`Refused before it was sent: ${no}`);
    if (classify(args).cls !== "read" && this.whoami().id !== this.workspace) throw new StopPart("This login opens another workspace than when the part began. Nothing more was sent.");
    this.sends++;
    this.beforeSend();
    const a = this.send(args);
    this.answered(args, a);
    if (!o.quiet) {
      const answer = kept(a, this.known, { ...o, screen: true });
      ran.push({ command: saved(args), exitCode: a.exitCode, answer: kept(a, this.known, o) });
      this.io.say(`    exit ${a.exitCode}  ${answer.length > 300 ? `${answer.slice(0, 300)} …` : answer}`);
    }
    return a;
  }

  /** Clay doesn't have it. Only true of the workspace this part writes to, so the login is read again before it is believed. */
  gone(kind: "workflow" | "audience", id: string): boolean {
    if (this.send([kind === "workflow" ? "workflows" : "audiences", "get", id]).exitCode !== 6) return false;
    if (this.whoami().id !== this.workspace) throw new StopPart("This login opens another workspace than when the part began. Nothing more was sent.");
    return true;
  }

  /** Shows the exact commands and waits for a yes; without one the check isn't run. */
  async agree(commands: readonly (readonly string[] | string)[], note?: string, more = ""): Promise<void> {
    if (note) this.io.say(`  ${note}`);
    for (const c of commands) this.io.say(`  $ ${typeof c === "string" ? c : shown(c)}`);
    if (!(await yes(this.io, `  Run this?${more}`))) throw new Skipped("Not run: you didn't say yes.");
  }

  /** Shows, asks, runs. */
  async asked(ran: Ran[], commands: readonly string[][], o: { rows?: boolean; note?: string } = {}): Promise<Answer[]> {
    await this.agree(commands, o.note);
    return commands.map((c) => this.run(ran, c, o));
  }
}

// Reading Clay's answers ------------------------------------------------------------------------------------------------------

export type Obj = Record<string, unknown>;
export const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
export const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
export const data = (a: Answer): Obj[] => list(obj(a.json).data);
/** Every object anywhere inside an answer. */
export function* within(v: unknown): Generator<Obj> {
  if (Array.isArray(v)) for (const x of v) yield* within(x);
  else if (v && typeof v === "object") {
    yield v as Obj;
    for (const x of Object.values(v)) yield* within(x);
  }
}
export const said = (a: Answer): string => (a.exitCode === 0 ? "exit 0" : `exit ${a.exitCode} ${a.error?.code}`);
/** What to do about an answer that settles nothing. */
export function next(a: Answer): string {
  if (a.exitCode === 3) return "Sign in again (gw client login), then run this part again.";
  if (a.exitCode === 4) return "Clay asks to go slower: wait a few minutes, then run this part again.";
  if (a.exitCode === 5 || a.exitCode === 81) return "Check the network, then run this part again.";
  if (a.exitCode === 80) return "Only live Clay can settle it.";
  if (["quota_exceeded", "plan_upgrade_required"].includes(a.error?.code ?? "")) return "This workspace's credits or plan don't allow it: use another one.";
  return "Run this part again. If the code is the same, hand the result file to an agent.";
}
/** Clay's exit and code, with what to do next. Its message stays on the screen: it can name anything. */
export const gave = (a: Answer): string => `${said(a)}. ${next(a)}`;
/** Clay's own refusal of what was asked: exit 2 alone. Any other failure says nothing about it, so the check isn't settled. */
export function refusedBy(answers: readonly Answer[]): Answer | undefined {
  const lost = answers.find((a) => a.exitCode !== 0 && a.exitCode !== 2);
  if (lost) throw new NotRun(`Clay gave no usable answer: ${gave(lost)}`);
  return answers.find((a) => a.exitCode !== 0);
}
/** A command that had to work for the check to say anything. */
export function need(a: Answer, what: string): Answer {
  if (a.exitCode !== 0) throw new NotRun(`Clay didn't ${what}: ${gave(a)}`);
  return a;
}
/** The approval request Clay holds a call for, if it does. */
export const heldId = (a: Answer): string | undefined => {
  const id = a.error?.code === "approval_required" ? obj(a.error.details).actionApprovalRequestId : undefined;
  return typeof id === "string" ? id : undefined;
};
