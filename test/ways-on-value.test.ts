/** Every command gw prints for an approved play with a to-do that brings a value back gets it further (ways-on.ts). */
import { everyWayOn } from "./ways-on.ts";

everyWayOn("value", [
  "open, ready",
  "open, blocked",
  "open, manual",
  "open, stopped",
  "stopped on the to-do, then edited by hand",
  "closed, ready",
  "closed, blocked",
  "closed, manual",
  "closed, stopped",
  "closed late, ready",
  "closed late, blocked",
  "closed late, manual",
  "closed late, stopped",
  "edited by hand, ready",
  "edited by hand, blocked",
  "edited by hand, manual",
  "edited by hand, stopped",
  "approved files changed, ready",
  "approved files changed, blocked",
  "approved files changed, manual",
  "approved files changed, stopped",
]);
