/** Every command gw prints for an approved play with a to-do without a value gets it further (ways-on.ts). */
import { test } from "bun:test";
import { everyWayOn, useBase } from "./ways-on.ts";

useBase("word");

test("a to-do without a value: every command gw prints at Publish gets the play further, or says what comes first", () => everyWayOn("word"), 240_000);
