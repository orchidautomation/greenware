import { userInfo } from "node:os";
import { clayxTestData, type TestDataRequest } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { acquireLease, newRunId, PlayBusyError } from "./lease.ts";
import { loadPlay, type PlayRef } from "./play.ts";
import { parseExact } from "./row-source.ts";
import { SignalEvent, SignalEvents } from "./schemas.ts";

/** Rows travel as one `--rows` argument, so they stay well under the kernel's per-argument limit (128 KiB). */
const MAX_SIGNAL_ROWS_BYTES = 100_000;

/** A signal-event file's JSON as the `--rows` value for an `audience_signal` test dataset. */
export function signalEventRows(text: string): string {
  let raw: unknown;
  try {
    raw = parseExact(text);
  } catch (e) {
    throw new FactoryError(`--signal-event: not valid JSON (${(e as Error).message})`);
  }
  const events = SignalEvents.safeParse(raw);
  if (!events.success) {
    const list = Array.isArray(raw) ? raw : [raw];
    const bad = list.findIndex((r) => !SignalEvent.safeParse(r).success);
    const what = bad >= 0 ? `event ${bad + 1} is not a signal event` : `${list.length} events`;
    throw new FactoryError(`--signal-event: ${what}; each event is {"fields": {…}, "signal": {…}}, with an optional "label", and a file holds one event or an array of 1 to 50`);
  }
  const rows = JSON.stringify(events.data.map(({ fields, signal, label }, i) => ({ inputs: { fields, signal }, label: label ?? `signal event ${i + 1}` })));
  if (Buffer.byteLength(rows) > MAX_SIGNAL_ROWS_BYTES) throw new FactoryError(`--signal-event: the events are over ${MAX_SIGNAL_ROWS_BYTES / 1000} KB; add them in smaller files`);
  return rows;
}

export function manageTestData(factory: Factory, play: PlayRef, request: TestDataRequest) {
  loadPlay(factory, play);
  const lease = acquireLease(factory, play, newRunId());
  if ("busy" in lease) throw new PlayBusyError(play, lease.busy);
  try {
    return clayxTestData({ factory, play, client: loadClient(factory, play.client), stage: "human", mode: factory.config.clay }, request, userInfo().username);
  } finally {
    lease.release();
  }
}
