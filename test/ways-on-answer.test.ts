/** Every command gw prints for an older play whose to-dos bring a value back gets it further (ways-on.ts). */
import { everyWayOn } from "./ways-on.ts";

everyWayOn("answer", [
  "at Gate B, one not needed and the other answered",
  "at Gate B, one late and the other answered",
  "at Gate B, one that the draft doesn't show and the other answered",
  "at Gate B, one not needed and the other open",
  "at Gate B, one open and another late",
  "at Gate B, one open and another that the draft doesn't show",
  "approved, one not needed and the other answered",
  "approved, one late and the other answered",
  "stopped by the user, one answered since and the other not needed",
  "left to a person, one answered since and the other not needed",
  "stopped on one that is answered since, the other not needed",
  "stopped on one that isn't needed since, nor the other",
  "stopped on one still open, the other not needed",
  "approved, one not needed and the other open",
  "approved, one open and another late",
  "stopped on a value that the draft doesn't show",
  "approved, and a value that the draft doesn't show",
]);
