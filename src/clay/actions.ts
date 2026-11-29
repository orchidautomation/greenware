const PERSON_ACTIONS = new Set([
  "signals create", "signals update", "signals pause", "signals resume", "signals delete",
  "schedules create", "schedules update", "schedules delete",
  "workflows alerts create", "workflows alerts update", "workflows alerts delete", "workflows alerts subscribe",
  "workflows ensure-audience-writeback", "workflows groups publish-as-function",
  "routines create", "routines update",
  "audiences archive", "audiences fields update", "audiences fields delete",
]);

export function personActionDenial(path: string[], args: string[]): string | null {
  const command = path.join(" ");
  if (!PERSON_ACTIONS.has(command) || args.includes("--") || !path.every((word, i) => args[i] === word)) {
    return "not a supported person action; use gw clay for reads, or the normal gates to publish";
  }
  if (command === "signals create" && args.some((a) => a.split("=")[0] === "--activate")) {
    return "new signals must start paused; omit --activate and confirm a separate signals resume after review";
  }
  return null;
}
