import type { Factory } from "../core/factory.ts";
import type { PlayState, StageId } from "../core/schemas.ts";
import type { Passing } from "../core/passing.ts";

export interface StageContext {
  factory: Factory;
  play: PlayState;
  stage: StageId;
  /** Absolute play directory (the agent's working directory). */
  dir: string;
  attempt: number;
  /** Validation errors from the previous attempt, if this is a retry. */
  previousErrors: string[];
  /** Fully rendered stage prompt. */
  prompt: string;
  /** Model alias for this stage (from factory.yaml models + stage tier). */
  model: string;
  /** Claude Code --effort for this stage (from factory.yaml agents.effort), if set. */
  effort?: string;
  /** Environment the agent's `gw clay` calls need (GW_HOME, GW_PLAY, GW_STAGE). */
  env: Record<string, string>;
  /** Flag (or clear with null) that the running stage's agent needs a human in its pane. */
  setAttention?: (message: string | null) => void;
  /** Persist runner-owned layout facts (e.g. Herdr pane ids) on the play. */
  updateHerdr?: (patch: Partial<PlayState["herdr"]>) => void;
  /** Called for each streamed agent event so views can show live activity. */
  onEvent?: (type: "agent.text" | "agent.tool" | "agent.result", data: Record<string, unknown>) => void;
  /**
   * Aborted when the run must stop (a signal to gw, `gw stop --force`, a lost lease). The runner kills its
   * agent and resolves with `interrupted: true`.
   */
  signal?: AbortSignal;
  /** Called with the agent's process id (the leader of its own process group) once it has started. */
  onChildPid?: (pid: number) => void;
  /** Kill the agent and fail the stage after this long (ms); from factory.yaml agents.stageTimeoutMs. */
  timeoutMs?: number;
}

export interface StageRunResult {
  /** The agent process finished without a runner-level error (artifacts are validated separately). */
  ok: boolean;
  error?: string;
  sessionId?: string;
  costUsd?: number;
  /** The run was stopped by ctx.signal before the agent finished (the engine records the attempt as interrupted). */
  interrupted?: boolean;
  /** What about a failed run passes with time, from the model's own error fields (src/core/passing.ts). Absent when nothing says so. */
  passing?: Passing;
}

export interface Runner {
  readonly name: string;
  runStage(ctx: StageContext): Promise<StageRunResult>;
  /** Whether the model is plainly still out of reach (no network, not signed in), found without a model call. False when nothing cheap tells. */
  stillAway?(kind: Passing["kind"]): Promise<boolean>;
}
