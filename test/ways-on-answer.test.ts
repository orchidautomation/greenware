/** Every command gw prints for an older play whose to-dos bring a value back gets it further (ways-on.ts). */
import { test } from "bun:test";
import { everyWayOn, useBase } from "./ways-on.ts";

useBase("answer");

test("values an older plan didn't declare, and the draft doesn't show: every command gw prints gets the play further, or says what comes first", () => everyWayOn("answer"), 240_000);
