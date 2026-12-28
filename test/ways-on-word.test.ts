/** Every command gw prints for an approved play with a to-do without a value gets it further (ways-on.ts). */
import { everyWayOn } from "./ways-on.ts";

everyWayOn("word", [
  "at Gate B, said not to be needed",
  "at Gate B, answered",
  "at Gate B, open",
  "closed, ready",
  "closed late, ready",
  "closed late with a value, then not needed, ready",
  "closed late with a value, ready",
  "closed late with a value, blocked",
  "closed late with a value, manual",
  "closed late with a value, stopped",
  "stopped on the to-do, then edited by hand",
  "open, stopped",
  "open, manual",
  "open, blocked",
  "open, ready",
  "edited by hand, ready",
  "edited by hand, blocked",
  "edited by hand, manual",
  "edited by hand, stopped",
  "approved files changed, ready",
  "approved files changed, blocked",
  "approved files changed, manual",
  "approved files changed, stopped",
]);
