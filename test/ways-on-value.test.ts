/** Every command gw prints for an approved play with a to-do that brings a value back gets it further (ways-on.ts). */
import { test } from "bun:test";
import { everyWayOn, useBase } from "./ways-on.ts";

useBase("value");

test("a to-do that brings a value back: every command gw prints at Publish gets the play further, or says what comes first", () => everyWayOn("value"), 240_000);
