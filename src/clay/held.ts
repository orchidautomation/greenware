import type { Factory } from "../core/factory.ts";
import { readLedger } from "../core/ledger.ts";
import { type PlayRef, refString } from "../core/play.ts";
import { hidePrivate } from "../core/private-data.ts";
import { classify } from "./classes.ts";
import { argParts } from "./clayx.ts";

/**
 * What a call that Clay held for approval would run (ORCHID-739). Clay's request shows some of it and need not say what
 * it leaves out, so it is read from the arguments in Greenware's own receipt of that call.
 */
export interface HeldCall {
  path: string;
  workflowId?: string;
  nodeId?: string;
  rows?: string[];
  sourceRun?: string;
  fromHere: boolean;
  /** It carries inputs of its own, or could: only a call that shows none is `false`. */
  typed: boolean;
  /** Those inputs as they were written: JSON, a file's name or `-`. */
  inputs?: string;
  /** Their names, which the ledger keeps where it leaves the inputs themselves out. */
  inputNames?: string[];
  noLaunch: boolean;
  /** A person started it (`gw test-data … run`), so what it holds is their call. */
  byPerson: boolean;
}

/** The held call behind an approval request, or undefined when this play has no receipt of it, or receipts that differ. */
export function heldCall(f: Factory, play: PlayRef, mode: string, id: string): HeldCall | undefined {
  const receipts = readLedger(f, play.client).calls.filter((c) => c.heldRequest === id);
  if (!receipts.length || !receipts.every((c) => c.play === refString(play) && c.mode === mode && Array.isArray(c.args) && c.args.every((a) => typeof a === "string"))) return undefined;
  const calls = receipts.map((c) => ({ ...read(c.args), ...(Array.isArray(c.heldInputs) && c.heldInputs.every((n) => typeof n === "string") ? { inputNames: c.heldInputs } : {}), byPerson: c.stage === "human" }));
  return calls.every((c) => JSON.stringify(c) === JSON.stringify(calls[0])) ? calls[0] : undefined;
}

/** The names of the inputs a call types, for its ledger line. Undefined for a file, for what isn't an object, and when a name is private itself. */
export function typedInputNames(args: string[]): string[] | undefined {
  const { inputs } = read(args);
  if (inputs === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(inputs);
    const names = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : undefined;
    return names?.every((n) => hidePrivate(n) === n) ? names : undefined;
  } catch {
    return undefined;
  }
}

function read(args: string[]): Omit<HeldCall, "byPerson"> {
  const { path } = classify(args);
  const { flags, positionals } = argParts(args, path.length);
  const command = path.join(" ");
  const inputs = flags.get("--inputs") ?? flags.get("--input");
  const rows = flags.get("--rows")?.split(",").map((x) => x.trim()).filter(Boolean);
  // A word after a flag may be read either way, so --from-here and --inputs count wherever they stand.
  const names = (flag: string) => args.some((a) => a === flag || a.startsWith(`${flag}=`));
  return {
    path: command, workflowId: positionals[0], ...(command === "workflows nodes test" ? { nodeId: positionals[1] } : {}),
    ...(rows?.length ? { rows } : {}), ...(flags.get("--source-run") ? { sourceRun: flags.get("--source-run") } : {}),
    ...(inputs === undefined ? {} : { inputs }),
    fromHere: names("--from-here"), noLaunch: flags.has("--no-launch-sequences"),
    typed: names("--inputs") || names("--input") || (command !== "workflows nodes test" && !(command === "workflows test-data run" && !!rows?.length)),
  };
}

/** Whether the receipt is of the very test Clay shows. What Clay leaves out proves nothing; what it shows must agree. */
export function isHeldTest(call: HeldCall, shown: { action: string; workflowId: string; nodeId?: string; rows?: string[]; sourceRun?: unknown }): boolean {
  const action = call.path.replaceAll(" ", ".");
  const sorted = (rows: string[] = []) => JSON.stringify([...rows].sort());
  return (shown.action === action || shown.action === "workflows.run") && shown.workflowId === call.workflowId &&
    (shown.nodeId === undefined || shown.nodeId === call.nodeId) &&
    (shown.rows === undefined || sorted(shown.rows) === sorted(call.rows)) &&
    (shown.sourceRun === undefined || shown.sourceRun === call.sourceRun);
}
