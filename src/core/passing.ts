/**
 * Which failures pass with time (ORCHID-761). Decided only on what a program said in a field made for it: an exit code,
 * an error code, an HTTP status. Never on the words of a message. Anything not named here is null, and stops or counts as
 * it always did.
 */
export type PassingKind =
  /** The network, or a call Clay didn't answer in time. */
  | "network"
  /** A 5xx answer, or the model being overloaded. */
  | "server"
  /** 429: too many requests just now. */
  | "rate_limit"
  /** The model plan's allowance is used up until `resetsAt`. */
  | "usage_limit"
  /** Another call of the same play holds a lock. */
  | "lock"
  /** Not a matter of time: the login is gone, and a person signs in again. */
  | "login";

export interface Passing {
  kind: PassingKind;
  source: "clay" | "model";
  /** When a usage limit ends (ISO). */
  resetsAt?: string;
  /** The shortest wait the service asked for. */
  retryAfterMs?: number;
}

interface ErrorEnvelope {
  code?: string;
  details: Record<string, unknown>;
}

/** The JSON error a Clay call ends with, on its last line when a warning came first. */
export function errorOf(stderr: string): ErrorEnvelope {
  for (const text of [stderr.trim(), stderr.trim().split("\n").at(-1) ?? ""]) {
    try {
      const e = (JSON.parse(text) as { error?: { code?: unknown; details?: unknown } } | null)?.error;
      if (!e || typeof e !== "object") continue;
      return { code: typeof e.code === "string" ? e.code : undefined, details: e.details && typeof e.details === "object" ? (e.details as Record<string, unknown>) : {} };
    } catch {
      /* not JSON */
    }
  }
  return { details: {} };
}

/** The exits clayx adds that this reads (src/clay/clayx.ts names them all). */
const WORKSPACE = 78;
const BUDGET = 79;
const TIMEOUT = 81;
const WORKSPACE_UNAVAILABLE = 82;

/** What a failed Clay call says about itself, or null when waiting wouldn't change it. */
export function clayPassing(r: { exitCode: number; stderr: string }): Passing | null {
  if (r.exitCode === 0) return null;
  const { code, details } = errorOf(r.stderr);
  const seconds = typeof details.retryAfter === "number" && details.retryAfter > 0 ? details.retryAfter : undefined;
  const as = (kind: PassingKind): Passing => ({ kind, source: "clay", ...(seconds ? { retryAfterMs: Math.ceil(seconds * 1000) } : {}) });
  switch (r.exitCode) {
    case 1:
      return code === "server_error" ? as("server") : null;
    case 3:
      // Clay exits 3 for `auth_forbidden` too: that login works, and signing in again doesn't give it the permission.
      return code === "auth_required" || code === "auth_invalid" ? as("login") : null;
    case 4:
      return as("rate_limit");
    case 5:
      // clayx answers 5 for a `clay` it couldn't start too, and that is not the network.
      return code === "spawn_failed" ? null : as("network");
    case WORKSPACE:
      return code === "clay_session_expired" ? as("login") : null;
    case BUDGET:
      return details.lockHeld === true ? as("lock") : null;
    case TIMEOUT:
      return as("network");
    case WORKSPACE_UNAVAILABLE:
      return as(details.cause === "rate_limit" || details.cause === "server" ? details.cause : "network");
    default:
      return null;
  }
}

/** The error fields of one `claude -p` run: its result line, its last assistant error and its last rate_limit_event. */
export interface ModelError {
  /** result.api_error_status: null when no answer came back at all. */
  status?: number | null;
  /** result.api_error */
  apiError?: string;
  /** assistant.error */
  category?: string;
  /** rate_limit_event.rate_limit_info */
  limit?: { status?: string; resetsAt?: number; errorCode?: string };
}

/** What a failed model run says about itself, or null when waiting wouldn't change it. */
export function modelPassing(e: ModelError): Passing | null {
  const as = (kind: PassingKind): Passing => ({ kind, source: "model" });
  if (e.status === 401 || e.category === "authentication_failed") return as("login");
  // Out of paid credits: buying more is a person's, whatever the status says.
  if (e.limit?.errorCode === "credits_required" || e.category === "billing_error") return null;
  if (e.apiError === "usage_limit_reached" || (e.status === 429 && e.limit?.status === "rejected")) {
    const at = e.limit?.resetsAt;
    return typeof at === "number" && Number.isFinite(at) && at > 0 && at < 1e11 ? { ...as("usage_limit"), resetsAt: new Date(at * 1000).toISOString() } : as("rate_limit");
  }
  if (e.status === 429) return as("rate_limit");
  if (typeof e.status === "number") return e.status >= 500 && e.status <= 599 ? as("server") : null;
  if (e.apiError === "connection_failed") return as("network");
  // A Claude Code that gives no status still names the category.
  if (e.category === "rate_limit") return as("rate_limit");
  return e.category === "server_error" || e.category === "overloaded" ? as("server") : null;
}
