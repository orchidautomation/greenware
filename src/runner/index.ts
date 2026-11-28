import type { Factory } from "../core/factory.ts";
import { HeadlessRunner } from "./headless.ts";
import { HerdrRunner } from "./herdr.ts";
import { ScriptedRunner } from "./scripted.ts";
import type { Runner } from "./types.ts";

export function createRunner(f: Factory): Runner {
  switch (f.config.runner) {
    case "scripted":
      return new ScriptedRunner();
    case "headless":
      return new HeadlessRunner();
    case "herdr":
      return new HerdrRunner();
  }
}
