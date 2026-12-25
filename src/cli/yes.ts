const YES = new Set(["y", "yes", "yes please", "yeah", "yep", "yup", "ok", "okay", "k", "sure"]);

/** A typed yes: "y", "Yes", "ok", "sure!". Anything else, a blank line and the end of input are not. */
export function saidYes(answer: string | null | undefined): boolean {
  return YES.has((answer ?? "").trim().toLowerCase().replace(/[.!]+$/, ""));
}

/** The answer to a `[Y/n]` or `[y/N]` prompt: Enter takes the default; the end of input (Ctrl-D) is always no. */
export function yesOr(answer: string | null, byDefault: boolean): boolean {
  if (answer === null) return false;
  return answer.trim() ? saidYes(answer) : byDefault;
}
