import { connect } from "node:net";

/** The longest answer read, in characters: a pane's or a window title's is a few hundred. */
const MAX_ANSWER = 1_000_000;

/** Herdr answered a socket request with an error of its own ("pane_not_found"), unlike a socket that gives no answer. */
export class SocketAnswerError extends Error {
  constructor(
    readonly code: string,
    readonly detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}

/** One newline-delimited JSON request over Herdr's API socket (for methods without a CLI form). */
export function socketRequest(socketPath: string, method: string, params: Record<string, unknown>, timeoutMs = 5000): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const id = `gw_${Date.now()}`;
    const sock = connect(socketPath);
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`herdr socket ${method} timed out`));
    }, timeoutMs);
    sock.on("connect", () => sock.write(`${JSON.stringify({ id, method, params })}\n`));
    sock.on("data", (d) => {
      buf += d.toString();
      const i = buf.indexOf("\n");
      if (i > MAX_ANSWER || (i < 0 && buf.length > MAX_ANSWER)) {
        clearTimeout(timer);
        sock.destroy();
        return reject(new Error(`herdr socket ${method}: the answer is too long`));
      }
      if (i < 0) return;
      clearTimeout(timer);
      sock.end();
      try {
        const msg = JSON.parse(buf.slice(0, i)) as { result?: unknown; error?: { code: string; message: string } };
        if (msg.error) reject(new SocketAnswerError(msg.error.code, msg.error.message));
        else resolvePromise(msg.result);
      } catch (e) {
        reject(e);
      }
    });
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/** Whether a pane has the focus, and its tab, asked over the socket: a viewer asks every few seconds, too often to start `herdr` for. */
export async function paneFocus(socketPath: string, paneId: string): Promise<{ focused: boolean; tabId: string | null }> {
  const r = (await socketRequest(socketPath, "pane.get", { pane_id: paneId })) as { pane?: { pane_id?: unknown; focused?: unknown; tab_id?: unknown } } | undefined;
  if (r?.pane?.pane_id !== paneId) throw new Error("herdr socket pane.get: the answer is about another pane");
  if (typeof r.pane.focused !== "boolean") throw new Error("herdr socket pane.get: no focused in the answer");
  return { focused: r.pane.focused, tabId: typeof r.pane.tab_id === "string" ? r.pane.tab_id : null };
}

/** Whether the focus is anywhere in a tab, asked over the socket. */
export async function tabFocused(socketPath: string, tabId: string): Promise<boolean> {
  const r = (await socketRequest(socketPath, "tab.get", { tab_id: tabId })) as { tab?: { tab_id?: unknown; focused?: unknown } } | undefined;
  if (r?.tab?.tab_id !== tabId || typeof r.tab.focused !== "boolean") throw new Error("herdr socket tab.get: no focused in the answer");
  return r.tab.focused;
}

/** The Factory view: Greenware plays first, ordered by what needs a human most. */
export function factoryViewParams(source: string): Record<string, unknown> {
  return {
    source,
    label: "factory",
    filter: {
      op: "any",
      filters: [
        { op: "eq", field: "agent", value: "greenware" },
        { op: "in", field: "status", values: ["blocked"] },
      ],
    },
    sort: [
      { field: "attention", order: "desc" },
      { field: "state_change_seq", order: "desc" },
    ],
  };
}

/**
 * The "this client" view next to the factory view: Greenware plays in the focused workspace (a client's
 * gw:<client> workspace), the ones needing a person first. Herdr keys views by source and label.
 */
export function clientViewParams(source: string): Record<string, unknown> {
  return {
    source,
    label: "this client",
    filter: {
      op: "all",
      filters: [
        { op: "eq", field: "agent", value: "greenware" },
        { op: "eq", field: "workspace_id", value: { context: "current_workspace_id" } },
      ],
    },
    sort: [
      { field: "attention", order: "desc" },
      { field: "state_change_seq", order: "desc" },
    ],
  };
}

/** Set (or with null, clear) the title Herdr writes to the terminal window. False when no client is attached. */
export async function setWindowTitle(socketPath: string, title: string | null): Promise<boolean> {
  const r = (await socketRequest(socketPath, title === null ? "client.window_title.clear" : "client.window_title.set", title === null ? {} : { title })) as { changed?: boolean };
  return Boolean(r?.changed);
}
