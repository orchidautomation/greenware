#!/usr/bin/env bun
// The Greenware board. Launched by `gw board` (which adds the OpenTUI Solid preload).
import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { render, useRenderer } from "@opentui/solid";
import { resetForRetry } from "../core/engine.ts";
import { BUN_RUN_FLAGS, loadFactory, PACKAGE_ROOT } from "../core/factory.ts";
import { loadPlay, playDir, refString } from "../core/play.ts";
import { openPlay, usingHerdr } from "../herdr/commands.ts";
import { herdrFor, viewerState } from "../herdr/layout.ts";
import { App, type BoardActions } from "./App.tsx";

const f = loadFactory();

/** Outside Herdr nothing else drives plays, so the board starts a detached `gw run <play>`. */
function kick(ref: { client: string; id: string }) {
  const play = loadPlay(f, ref);
  if (usingHerdr(f)) {
    const h = herdrFor(f);
    const viewer = viewerState(h, play);
    if (viewer === "gone" || viewer === "dead") openPlay(f, play);
    return;
  }
  const dir = join(playDir(f, play), ".greenware");
  mkdirSync(dir, { recursive: true });
  const out = openSync(join(dir, "run.log"), "a");
  const child = spawn(process.execPath, [...BUN_RUN_FLAGS, join(PACKAGE_ROOT, "src", "cli", "main.ts"), "run", refString(play)], {
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, GW_HOME: f.root },
  });
  child.unref();
}

function Root() {
  const renderer = useRenderer();
  const actions: BoardActions = {
    kick,
    retry: (ref) => {
      resetForRetry(f, ref);
      kick(ref);
    },
    quit: () => {
      renderer.destroy();
      process.exit(0);
    },
  };
  // `gw board --client <id>` passes the client here: that client's board.
  return <App factory={f} actions={actions} client={process.env.GW_BOARD_CLIENT || undefined} />;
}

render(() => <Root />, { exitOnCtrlC: true });
