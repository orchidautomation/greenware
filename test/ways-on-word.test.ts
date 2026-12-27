/** Every command gw prints for an approved play with a to-do without a value gets it further (ways-on.ts). */
import { everyWayOn } from "./ways-on.ts";

everyWayOn("word", [
  "open, ready",
  "open, blocked",
  "open, manual",
  "open, stopped",
  "stopped on the to-do, then edited by hand",
  "closed, ready",
  "closed late, ready",
  "edited by hand, ready",
  "edited by hand, blocked",
  "edited by hand, manual",
  "edited by hand, stopped",
  "approved files changed, ready",
  "approved files changed, blocked",
  "approved files changed, manual",
  "approved files changed, stopped",
]);
