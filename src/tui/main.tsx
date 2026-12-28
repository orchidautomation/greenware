#!/usr/bin/env bun
// The Greenware board. Launched by `gw board` (which adds the OpenTUI Solid preload).
import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { basename, join } from "node:path";
import { render, useRenderer } from "@opentui/solid";
import { gwProcess, KEEP_WAITING } from "../cli/drive.ts";
import { terminalGone } from "../cli/terminal-gone.ts";
import { earlierPublish } from "../core/earlier-publish.ts";
import { resetForRetry } from "../core/engine.ts";
import { loadFactory, playConfigFile } from "../core/factory.ts";
import { driverOf } from "../core/lease.ts";
import { loadPlay, playDir, refString } from "../core/play.ts";
import { openPlay, usingHerdr } from "../herdr/commands.ts";
import { App, type BoardActions } from "./App.tsx";

const f = loadFactory();

/** Outside Herdr nothing else drives plays, so the board starts a detached `gw run <play>`. */
function kick(ref: { client: string; id: string }, byItself = false) {
  const play = loadPlay(f, ref);
  if (usingHerdr(f)) {
    if (!driverOf(f, play)) openPlay(f, play, Date.now()); // the board shows by itself whether it came up
    return;
  }
  // The play stays ready. The board shows an error on one line for a few seconds, so this one leads with what to do;
  // gw run says the rest.
  const config = playConfigFile(playDir(f, play));
  if (config) throw new Error(`Not started: delete ${basename(config)} in ${refString(play)}'s folder, then run gw run ${refString(play)}`);
  const { argv, cwd, env } = gwProcess(f, ["run", refString(play)], play);
  const dir = join(playDir(f, play), ".greenware");
  mkdirSync(dir, { recursive: true });
  const out = openSync(join(dir, "run.log"), "a");
  const child = spawn(argv[0]!, argv.slice(1), { cwd, detached: true, stdio: ["ignore", out, out], env: byItself ? { ...env, [KEEP_WAITING]: "1" } : env });
  child.unref();
}

function Root() {
  const renderer = useRenderer();
  const actions: BoardActions = {
    kick,
    retry: (ref) => {
      const play = loadPlay(f, ref);
      if (play.status !== "ready" || earlierPublish(f, play)) resetForRetry(f, ref); // one nobody has started only needs that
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

setInterval(() => terminalGone() && process.exit(0), 1000).unref();
render(() => <Root />, { exitOnCtrlC: true });
