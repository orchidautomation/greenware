import { afterEach, expect, test } from "bun:test";
import { addClient } from "../src/core/factory.ts";
import { listPlays } from "../src/core/play.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { ideaPopup } from "../src/herdr/interactive.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

/** Two clients (acme first); the person types `keys` into the idea popup (Herdr prefix+i). */
async function idea(...keys: string[]): Promise<PlayState[]> {
  t = tempFactory();
  addClient(t.f, { id: "globex", clayWorkspaceId: "ws-globex" });
  const opened: PlayState[] = [];
  const log = console.log;
  console.log = () => {};
  try {
    await ideaPopup(t.f, (p) => opened.push(p), { asker: { question: async () => keys.shift() ?? null, close() {} } });
  } finally {
    console.log = log;
  }
  expect(listPlays(t.f).length).toBe(opened.length);
  return opened;
}

test("a mistyped client is asked again, never built for the first client", async () => {
  const plays = await idea("glbex", "3", "globex", "inbound demo-request routing with round-robin");
  expect(plays.map((p) => p.client)).toEqual(["globex"]);
});

test("a client picked by number gets the play", async () => {
  expect((await idea("2", "waterfall email and phone, cap 2 credits a row")).map((p) => p.client)).toEqual(["globex"]);
});

test("a blank pick, or walking away from the popup, creates no play", async () => {
  expect(await idea("")).toEqual([]);
  expect(await idea("glbex")).toEqual([]); // mistyped, then the popup closed
});
