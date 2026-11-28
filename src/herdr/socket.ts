import { connect } from "node:net";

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
      if (i < 0) return;
      clearTimeout(timer);
      sock.end();
      try {
        const msg = JSON.parse(buf.slice(0, i)) as { result?: unknown; error?: { code: string; message: string } };
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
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
