import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Factory, FactoryError, listClients, loadClient } from "../core/factory.ts";
import { loadPlay, parseRef, type PlayRef, playDir, refString } from "../core/play.ts";
import { verifyRecord } from "../core/integrity.ts";
import { inspectRun, openAttempt } from "../core/lease.ts";
import { type ClientConfig, STAGES, type StageId } from "../core/schemas.ts";
import { errorEnvelope, EXIT_DENIED } from "./clayx.ts";

/**
 * Which client, stage and play a `gw clay …` call runs as. Resolved from the environment the engine sets
 * for stage agents (GW_PLAY, GW_STAGE) or a person's GW_CLIENT / `--client`. Nothing is guessed: a typo'd
 * stage, a stage without its play, or several clients with none named is refused before Clay is called.
 */
export interface ClayTarget {
  client: ClientConfig;
  stage: StageId | "human";
  play?: PlayRef;
}

export interface ClayTargetEnv {
  GW_PLAY?: string;
  GW_STAGE?: string;
  GW_CLIENT?: string;
}

export type ClayTargetErrorCode =
  | "unknown_stage"
  | "stage_without_play"
  | "untrusted_stage"
  | "invalid_play"
  | "unknown_play"
  | "client_mismatch"
  | "client_ambiguous"
  | "unknown_client"
  | "no_client";

export class ClayTargetError extends Error {
  constructor(
    readonly code: ClayTargetErrorCode,
    message: string,
    readonly details: { retryable: boolean; hint: string; [extra: string]: unknown },
  ) {
    super(message);
  }
}

/** Valid GW_STAGE values. */
export const CLAY_STAGES: ReadonlyArray<StageId | "human"> = [...STAGES, "human"];

export function resolveClayTarget(f: Factory, env: ClayTargetEnv, opts: { client?: string } = {}): ClayTarget {
  const stageEnv = env.GW_STAGE?.trim() || undefined;
  if (stageEnv !== undefined && !(CLAY_STAGES as readonly string[]).includes(stageEnv)) {
    throw new ClayTargetError("unknown_stage", `GW_STAGE=${JSON.stringify(stageEnv)} is not a stage; valid: ${CLAY_STAGES.join(", ")}`, {
      retryable: false,
      validStages: CLAY_STAGES,
      hint: "the engine sets GW_STAGE for stage agents; a person at the terminal leaves it unset",
    });
  }
  const stage = (stageEnv ?? "human") as StageId | "human";

  const playEnv = env.GW_PLAY?.trim() || undefined;
  if (stage !== "human" && !playEnv) {
    // Without a play there is no budget to meter spend against and no play folder to confine paths to.
    throw new ClayTargetError("stage_without_play", `GW_STAGE=${stage} needs GW_PLAY=<client>/<play-id>; a stage only runs inside a play`, {
      retryable: false,
      hint: "stage agents get GW_STAGE and GW_PLAY from the engine (gw run <client>/<play>); a person leaves GW_STAGE unset",
    });
  }

  let play: PlayRef | undefined;
  if (playEnv) {
    try {
      play = parseRef(playEnv);
    } catch (e) {
      if (!(e instanceof FactoryError)) throw e;
      throw new ClayTargetError("invalid_play", `GW_PLAY=${JSON.stringify(playEnv)} is not <client>/<play-id>`, { retryable: false, hint: "set GW_PLAY=<client>/<play-id>, or unset it" });
    }
    if (!existsSync(join(playDir(f, play), "state.json"))) {
      throw new ClayTargetError("unknown_play", `no play ${refString(play)} in this factory`, { retryable: false, hint: "`gw status` lists plays; unset GW_PLAY to run as a person" });
    }
  }

  const named = opts.client ?? (env.GW_CLIENT?.trim() || undefined);
  const known = listClients(f);
  let clientId: string;
  if (play) {
    // A play belongs to one client; naming another one is a mistake, never a switch.
    if (named !== undefined && named !== play.client) {
      throw new ClayTargetError("client_mismatch", `GW_PLAY=${refString(play)} belongs to client ${play.client}, not ${named}`, {
        retryable: false,
        // GW_PLAY often lingers in a shell from an earlier session; the client the person named is usually what they meant.
        hint: `to work as client ${named}, unset GW_PLAY in this shell (it is left over from ${refString(play)}); to work in ${refString(play)}, drop --client / GW_CLIENT`,
      });
    }
    clientId = play.client;
  } else if (named !== undefined) {
    clientId = named;
  } else if (known.length === 1) {
    clientId = known[0]!;
  } else if (known.length === 0) {
    throw new ClayTargetError("no_client", "this factory has no clients yet", { retryable: false, hint: "add one with `gw client add <id> --domain <company.com>`" });
  } else {
    throw new ClayTargetError("client_ambiguous", `this factory has ${known.length} clients (${known.join(", ")}); say which one`, {
      retryable: true,
      clients: known,
      hint: `run \`gw clay --client <id> …\` or set GW_CLIENT=<id> (one of: ${known.join(", ")})`,
    });
  }
  if (!known.includes(clientId)) {
    throw new ClayTargetError("unknown_client", `no client ${JSON.stringify(clientId)} in this factory${known.length ? ` (clients: ${known.join(", ")})` : ""}`, {
      retryable: known.length > 0,
      clients: known,
      hint: known.length ? `use one of: ${known.join(", ")}` : "add one with `gw client add <id> --domain <company.com>`",
    });
  }
  return { client: loadClient(f, clientId), stage, play };
}

/** Exit codes for target errors: a stage misconfiguration is a refusal (77); a missing or wrong client is a usage error (2). */
export function clayTargetExitCode(code: ClayTargetErrorCode): number {
  return code === "unknown_stage" || code === "stage_without_play" || code === "untrusted_stage" || code === "client_mismatch" ? EXIT_DENIED : 2;
}

export function assertStageContext(f: Factory, target: ClayTarget, proof: string | undefined): void {
  if (target.stage === "human") return;
  if (proof && target.play) {
    const play = loadPlay(f, target.play);
    const attempt = openAttempt(play);
    if (play.status === "running" && play.stage === target.stage && attempt?.runId &&
      inspectRun(f, play).state === "live" &&
      verifyRecord(f.root, { play: refString(play), stage: play.stage, runId: attempt.runId, attempt: attempt.attempt, mac: proof })) return;
  }
  throw new ClayTargetError("untrusted_stage", "GW_STAGE does not identify a current engine-started stage", {
    retryable: false,
    hint: "unset GW_STAGE, GW_PLAY and GW_STAGE_PROOF in your shell. Use gw test-data for attributed test rows or gw run to start an agent",
  });
}

/**
 * The error as `gw clay` prints it: the same `{"error":{code,message,details}}` line on stderr as every
 * other clayx refusal, plus the exit code to return.
 */
export function renderClayTargetError(e: ClayTargetError): { exitCode: number; stderr: string } {
  return { exitCode: clayTargetExitCode(e.code), stderr: errorEnvelope(e.code, e.message, e.details) };
}

/**
 * Split a leading `--client <id>` / `--client=<id>` off `gw clay` arguments (only before the Clay command
 * words, so a Clay flag of the same name later on is passed through untouched).
 */
export function splitClientFlag(args: string[]): { client?: string; rest: string[] } {
  const [first, second] = args;
  if (first === "--client") {
    if (second === undefined || second.startsWith("-")) {
      throw new ClayTargetError("unknown_client", "--client needs a client id", { retryable: true, hint: "run `gw clay --client <id> …`" });
    }
    return { client: second, rest: args.slice(2) };
  }
  if (first?.startsWith("--client=")) return { client: first.slice("--client=".length), rest: args.slice(1) };
  return { rest: args };
}
