/**
 * Every kind of error that is named: the exceptions Python and JavaScript come with, and the ones their usual libraries
 * for calls raise. A closed list, so that nothing a step can put in an error's name is ever repeated.
 */
export const KINDS = new Set(("ArithmeticError AssertionError AttributeError BlockingIOError BrokenPipeError BufferError ConnectionAbortedError ConnectionError ConnectionRefusedError ConnectionResetError EOFError Exception " +
  "FileExistsError FileNotFoundError FloatingPointError ImportError IndentationError IndexError InterruptedError IsADirectoryError KeyError LookupError MemoryError ModuleNotFoundError NameError NotADirectoryError " +
  "NotImplementedError OSError OverflowError PermissionError ProcessLookupError RecursionError ReferenceError RuntimeError StopAsyncIteration StopIteration SyntaxError SystemError SystemExit TabError TimeoutError TypeError " +
  "UnboundLocalError UnicodeDecodeError UnicodeEncodeError UnicodeError UnicodeTranslateError ValueError ZeroDivisionError JSONDecodeError HTTPError URLError SSLError ConnectTimeout ReadTimeout Timeout RequestException " +
  "Error EvalError RangeError URIError AggregateError AbortError FetchError AxiosError").split(" "));
const STATUS = /\b(?:HTTP|status(?:\s+code)?)[\s:=]+([45]\d\d)\b(?![\s().-]*\d)/i;

/** What kind of error it is ("KeyError", "HTTP 404"), and nothing else of it. Undefined when it names none that is known. */
export function errorKind(said: string): string | undefined {
  const named = (line: string) => { const name = /^\s*(?:[A-Za-z_]\w*\.)*([A-Z]\w*)(?=\s*(?:[:(]|$))/.exec(line)?.[1]; return name !== undefined && KINDS.has(name) ? [name] : []; };
  // The last line of a traceback names what it ended with.
  const kind = said.split("\n").flatMap(named).at(-1);
  const status = STATUS.exec(said)?.[1];
  return kind ?? (status ? `HTTP ${status}` : undefined);
}

/** What stands for an error whose kind isn't known: it gave one, so there is more to read than its step. */
export const SOME_ERROR = "error";
/** What a saved file says of an error's text: its kind, or that there was one. Undefined when nothing was said. */
export const kindSaved = (said: string): string | undefined => (said.trim() ? errorKind(said) ?? SOME_ERROR : undefined);
export const isSavedKind = (x: string): boolean => x === SOME_ERROR || KINDS.has(x) || /^HTTP [45]\d\d$/.test(x);

/** A record an earlier Greenware saved with the error's own text: read as its kind, so the text is shown and saved no more. */
export function withoutErrorText(x: unknown): unknown {
  if (!x || typeof x !== "object" || !("error" in x || "hidden" in x)) return x;
  const { error, hidden, ...rest } = x as { error?: unknown; hidden?: unknown; errorKind?: unknown };
  const errorKind = rest.errorKind ?? (typeof error === "string" ? kindSaved(error) : hidden ? SOME_ERROR : undefined);
  return errorKind === undefined ? rest : { ...rest, errorKind };
}
