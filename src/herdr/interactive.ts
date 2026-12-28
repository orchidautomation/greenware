import { join } from "node:path";
import { createInterface } from "node:readline";
import { readable } from "../core/fsutil.ts";
import { addClient, cleanClientId, clayConfigHome, clientDir, type Factory, FactoryError, listClients, loadClient, normalizeDomain } from "../core/factory.ts";
import { shortlistFunctions } from "../core/functions.ts";
import { currentReading } from "../core/reading.ts";
import { audiencesNote, refreshWorkspace } from "../core/workspace.ts";
import { loginWorkspaces, onboardClient } from "../core/onboard.ts";
import { saysNoPastResults } from "../core/no-data.ts";
import { followReps } from "../core/reps-question.ts";
import { approvalWords, approveWith, correctReading, decideGate, gateArtifacts, gateHash, ReadingConfirmed, type HeldWords, holdRulings, holdWords, joinWords, openDecisions, tryReview, WordsRefused } from "../core/gates.ts";
import { classifyReply, isBareAcknowledgement, linesOf, oneLine, rejectNumberedBlank, rejectPlaceholder, WHAT_IS_WRONG, WordsError } from "../core/reasons.ts";
import { approvalSteps, givenWith, stepLines, takeStep } from "../core/approval-steps.ts";
import { gateReplan, replanByReject, replanLines, replanTo } from "../core/gate-replan.ts";
import { gateReviewFiles, plainText } from "../core/review.ts";
import { gateBlock, inShort } from "../core/gate-block.ts";
import { gateLines, painted, problemRows } from "../cli/gate-view.ts";
import { PersonNeeded } from "../core/live-lists.ts";
import { isHeld } from "../core/hold.ts";
import { stageDef } from "../core/pipeline.ts";
import { forget, hear } from "../core/addresses.ts";
import { AddressError, KEEP_ADDRESS, refuseIdeaAddresses } from "../core/kept-addresses.ts";
import { findSecrets, holdsSecret, refuseSecrets, SecretError, type Vouched, whatAndWhere } from "../core/secrets.ts";
import { withConsents } from "../core/gate-asks.ts";
import { StepNeeded } from "../core/fsutil.ts";
import type { ApprovalStep } from "../core/setup.ts";
import { otherClientsNamed, whichClient } from "../core/named-clients.ts";
import { refusalPrinted } from "../core/printed.ts";
import { appendEvent, checkIdea, createPlay, listPlays, loadPlay, loadReading, type PlayRef, playDir, readingLines, refString } from "../core/play.ts";
import { AnswerLeftOpen, answerQuestion, assumedAnswers, loadQuestions, markShown, openQuestions, questionPrint, questionsPrint, READING_QUESTION, rejectPlaceholderAnswers, takesDefault } from "../core/questions.ts";
import { standingLine } from "../core/standing-answers.ts";
import type { PlayState } from "../core/schemas.ts";
import { bold, columns, dim, green, nextLine, red, termWidth, truncate, wrapReflow } from "../cli/format.ts";
import { type ReadLine, rowsOf as rowsAsRead, type Screen, showToEnd, terminalSize } from "../cli/read-to-end.ts";
import { inboxFooter, inboxItemLines } from "../cli/inbox-view.ts";
import { listInbox } from "../core/inbox.ts";
import { FACTORY, type KeyScope, scopeClient } from "./keys.ts";
import { runClay } from "../cli/claycli.ts";
import { ttyAsker } from "../cli/tty.ts";

/** Small, dependency-free popups for Herdr (the OpenTUI board replaces these in S3). Text fits the pane (termWidth). */

/** Lines wrapped to the pane as it is when they are drawn. */
type Drawn = () => string[];
/** The gate review being shown, for as long as one is, to page through and to draw again in another size. */
let review: Drawn[] | null = null;
const show = (drawn: Drawn) => {
  review?.push(drawn);
  for (const l of drawn()) console.log(l);
};

/** Prose wrapped to the pane, continuation lines indented; `style` paints each line. */
const wrapped = (text: string, style: (s: string) => string = (x) => x, indent = 2): Drawn => () => wrapReflow(text, termWidth(), indent).map(style);
const say = (text: string, style?: (s: string) => string, indent?: number) => show(wrapped(text, style, indent));

/** How many of a pane's rows printed lines take. */
const rowsOf = (lines: readonly string[]) => lines.reduce((n, l) => n + Math.max(1, Math.ceil(Bun.stringWidth(l) / termWidth())), 0);
/** The pane's height; 0 when no pane shows this. */
const paneRows = () => process.stdout.rows ?? 0;
const CLEAR = "\u001b[2J\u001b[H";

/**
 * What a person approves stays beside the prompt when the review is taller than the pane: the play, its cost and what
 * approving does, its warnings, and how much of the review is out of sight. `u` and Enter page through it, and `d` swaps
 * it for its details and back; anything else is the reply. In a pane that changes size, all of it is drawn again.
 */
async function askAtGate(r: Asker, prompt: string, about: Drawn, details: Drawn, again: boolean, text?: string): Promise<string | null> {
  const drawn = review ?? [];
  const asksDetails = (typed: string | null) => ["d", "details"].includes(word(typed));
  let detailed = false;
  const all = () => (detailed ? details() : drawn.flatMap((x) => x()));
  let lines = all();
  if (!paneRows()) {
    for (;;) {
      const typed = await r.question(prompt, { text });
      text = undefined;
      if (!asksDetails(typed)) return typed;
      for (const l of details()) console.log(l);
    }
  }
  const room = () => Math.max(2, paneRows() - rowsOf(about()) - rowsOf([prompt]) - 1); // 1: the line on what is out of sight
  /** The first line of a screenful that ends before `to`. */
  const pageUpTo = (to: number) => {
    const most = room();
    let from = Math.max(0, to - 1);
    while (from > 0 && rowsOf(lines.slice(from - 1, to)) <= most) from--;
    return from;
  };
  const pageFrom = (from: number) => {
    const most = room();
    let to = from;
    do to++;
    while (to < lines.length && rowsOf(lines.slice(from, to + 1)) <= most);
    return to;
  };
  let [from, to] = [pageUpTo(lines.length), lines.length];
  const hidden = () => from > 0 || to < lines.length;
  const beside = () => {
    for (const l of about()) console.log(l);
    if (!hidden()) return;
    const up = from > 0 ? [`↑ ${from} more line${from === 1 ? "" : "s"} above: u, then Enter`, `↑ ${from}: u`] : null;
    const down = to < lines.length ? [`↓ ${lines.length - to} below: Enter`, `↓ ${lines.length - to}: Enter`] : null;
    const said = [up, down].filter((x) => x !== null);
    const long = said.map((x) => x[0]).join(" · ");
    console.log(long.length <= termWidth() ? long : said.map((x) => x[1]).join(" · "));
  };
  const page = () => {
    console.log(CLEAR); // the page takes the whole pane
    for (const l of lines.slice(from, to)) console.log(l);
    beside();
  };
  const redraw = () => {
    const [last, part] = [to === lines.length, from / Math.max(1, lines.length)];
    lines = all();
    if (last) [from, to] = [pageUpTo(lines.length), lines.length];
    else to = pageFrom((from = Math.floor(part * lines.length)));
    page();
    return prompt;
  };
  if (again || rowsOf(lines) + rowsOf([prompt]) > paneRows()) beside();
  else from = 0; // all of it is in sight
  for (;;) {
    const typed = await r.question(prompt, { redraw, text });
    text = undefined;
    const key = word(typed);
    if (key === "u" && from > 0) {
      [from, to] = [pageUpTo(from), from];
      if (from === 0) to = pageFrom(0); // the first page is a full one, not what was left over
    }
    else if (asksDetails(typed)) {
      detailed = !detailed;
      lines = all();
      [from, to] = detailed ? [0, pageFrom(0)] : [pageUpTo(lines.length), lines.length];
    } else if (typed !== null && !key && to < lines.length) to = pageFrom((from = to));
    else if (key !== "u" || !hidden()) return typed;
    page();
  }
}

/**
 * Has `take` read words a person typed. Words gw refuses come back on the line to be edited, so they are never lost; Esc
 * or an empty line gives them up. What only looks like a password goes on when the person says so, as with `gw idea`, and
 * so does an address that may be a rep's.
 */
async function wordsTaken<T>(r: Asker, prompt: string, typed: string, take: (words: string, vouched: Vouched) => T): Promise<{ words: string; vouched: Vouched; taken: T } | null> {
  let [words, vouched]: [string, Vouched] = [typed, {}];
  for (;;) {
    try {
      return { words, vouched, taken: take(words, vouched) };
    } catch (e) {
      if (e instanceof AddressError) {
        if (await addressBelongs(r, e)) {
          vouched = { ...vouched, address: [...(Array.isArray(vouched.address) ? vouched.address : []), ...e.lines] };
          continue;
        }
      } else if (!(e instanceof SecretError || e instanceof WordsError)) throw e;
      const secrets = e instanceof SecretError ? findSecrets(words) : [];
      if (secrets.length && !vouched.notASecret && !secrets.some((x) => x.certain)) {
        say(`That looks like it holds ${whatAndWhere(secrets)}, so nothing was saved yet. Everything typed here reaches the agents, and git if you commit the play.`, red);
        if (isYes(await r.question("Is it safe to save as it is? [y/N] › "))) {
          vouched = { ...vouched, notASecret: true };
          continue;
        }
      } else if (!(e instanceof AddressError)) say(`Not saved: ${e.message.split("\nnext:")[0]}`, red);
      say("Your words are on the line again, to change; Esc gives them up.", dim);
      const next = ((await r.question(prompt, { text: words })) ?? "").trim();
      if (!next) return null;
      [words, vouched] = [next, {}];
    }
  }
}

/** One question about an address gw doesn't save on its own judgment: only y keeps it. */
async function addressBelongs(r: Asker, e: AddressError): Promise<boolean> {
  say(e.why, red);
  if (isYes(await r.question(KEEP_ADDRESS))) return true;
  say(e.onList, dim);
  return false;
}

/** Once they are saved: that a person said words hold no secret, and which they were. Never the words. */
const recordVouched = (f: Factory, play: PlayState, vouched: Vouched, what: string) => {
  if (vouched.notASecret) appendEvent(f, play, "note", { notASecret: { in: [what], by: process.env.USER ?? "human" } });
};

/** What a person was asked about was settled or replaced while they typed: theirs doesn't overwrite it. */
class Meanwhile extends FactoryError {}

/** Words that were not saved, to use again. A secret isn't printed: it is still on the line they typed. */
const unsent = (words: string) => say(holdsSecret([words]) ? "Your words were not saved. They are on the line above." : `Your words, not saved: "${oneLine(words)}"`, dim);

/** What a decision's words have to pass before anything else is asked about them. An approval refuses a plain `1: <your ruling>` itself: it names the question. */
const readWords = (rejecting: boolean) => (words: string, vouched: Vouched) => {
  refuseSecrets(words, "This", vouched);
  rejectPlaceholder(words, "This", "your own words");
  if (rejecting) rejectNumberedBlank(words, "This", "your own words");
  rejectPlaceholderAnswers(words);
};

/** A play's header line: the ref in bold, then as much of the idea as fits, dimmed. */
const header = (title: string, idea: string) => {
  show(() => {
    const room = termWidth() - title.length - 2;
    return [idea && room >= 10 ? `${bold(title)}  ${dim(truncate(idea, room))}` : bold(truncate(title, termWidth()))];
  });
};

export interface Asker {
  /** Ask one question; resolves to the typed line, or null at end of input. `fresh`: what was typed before it was asked answers nothing. See AskOptions in src/cli/tty.ts. */
  question(prompt: string, opts?: { text?: string; redraw?: () => string; fresh?: boolean; lines?: boolean }): Promise<string | null>;
  close(): void;
}

/**
 * At a terminal, the reader `gw start` uses: a paste is one answer, all of it, and none of it answers the next question;
 * Esc closes the question with no answer. Otherwise one reader for the whole popup. Calling readline's question() per prompt
 * drops lines that are already buffered (piped input, phone relays), so every answer is taken from one list of the lines that came in.
 */
/** What was typed before a question may still be on its way here. */
const TYPED_AHEAD_MS = 60;

export function rl(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Asker {
  if (input === process.stdin && process.stdin.isTTY) {
    const tty = ttyAsker();
    return { question: (prompt, opts) => tty.question(prompt, { ...opts, lines: true, esc: true }), close: () => tty.close() };
  }
  const iface = createInterface({ input, terminal: false });
  const typed: string[] = [];
  let ended = false;
  let wake = () => {};
  iface.on("line", (l) => (typed.push(l), wake()));
  iface.on("close", () => ((ended = true), wake()));
  return {
    async question(prompt, { fresh = false } = {}) {
      if (fresh) {
        await Bun.sleep(TYPED_AHEAD_MS);
        typed.length = 0;
      }
      output.write(prompt);
      while (!typed.length && !ended) await new Promise<void>((r) => (wake = r));
      if (typed.length) return hear(typed[0]), typed.shift()!;
      output.write("\n");
      return null;
    },
    close: () => iface.close(),
  };
}

/** A reply as a command word: "Reject.", " YES " and "s" as reject, yes and s. */
const word = (reply: string | null) => (reply ?? "").trim().toLowerCase().replace(/[.!]+$/, "");
const isYes = (reply: string | null) => ["y", "yes"].includes(word(reply));
const isSkip = (reply: string) => ["s", "skip"].includes(word(reply));

/**
 * A person's words for what is wrong. When they only say that something is ("not quite right"; on a rejection "👎" too), ask what, once: a
 * second reply that still doesn't say comes back empty, and the caller says nothing changed.
 */
async function whatIsWrong(r: Asker, reply: string, rejecting = false): Promise<string> {
  const unsaid = (words: string) => classifyReply(words) === "vague" || (rejecting && isBareAcknowledgement(words));
  if (!reply || !unsaid(reply)) return reply;
  const more = ((await r.question(`${WHAT_IS_WRONG} › `)) ?? "").trim();
  return unsaid(more) ? "" : more;
}

/**
 * Words gw wouldn't take as a yes stay on screen until the person says what to do with them: approve what the gate shows
 * with them on record, send the play back with them, or leave it. `approve` alone approves too, and the record says the
 * words were set aside. One key never approves, here either.
 */
async function chooseFor(r: Asker, e: WordsRefused, { settled, means, replaced, waiting }: HeldWords, rejection: boolean, about: Drawn): Promise<"as-is" | "set-aside" | "reject" | "cancel" | { more: string }> {
  const { asked, open } = e.parts;
  const why = [
    wrapped(e.why, red),
    ...(settled.length ? [wrapped(`Your rulings so far: "${settled.join("; ")}"`, bold)] : []),
    ...(means.length ? [wrapped(`That is: ${means.join("; ")}`)] : []),
    ...(replaced.length ? [wrapped(`Replaced, and only on record: "${oneLine(replaced.join("; "))}"`, dim)] : []),
    ...(waiting.length ? [wrapped(`Your words: "${oneLine(waiting.join("; "))}"`, bold)] : []),
  ];
  // What is still open is asked for on its own: the rulings that hold don't have to be typed again.
  const again = !rejection && (open.length > 0 || asked.length > 0);
  const rule = open.length && !rejection ? [`type your ruling on ${open.join(", ")} (${open[0]}: …), or rest as recommended`] : [];
  const back = rejection ? "[r]eject and review the replan yourself" : "[r]eject with your words";
  const stand = rejection ? "type as is to pre-approve the limit, your other words on record" : e.isReason ? "type as is to approve with exactly these words" : "type as is to approve what this gate shows, your words on record";
  const canSetAside = e.canStand && !e.isReason && !rejection;
  const keys = [
    ...(e.canStand ? [rejection ? "as is: pre-approve the limit, your other words on record." : e.isReason ? "as is: approve with exactly these words." : "as is: approve what this gate shows, your words on record."] : []),
    ...(canSetAside ? ["approve: approve it, your words set aside."] : []),
    rejection ? "r: send everything back and review the replan yourself." : "r: send the play back with your words.",
    "c: leave the gate open.",
    ...(rule.length ? [`${open[0]}: …: your ruling on it.`] : again ? ["Another answer to it replaces this one."] : []),
  ].join(" ");
  const long = `${[...(e.canStand ? [stand] : []), ...rule, back, "[c]ancel"].join(" · ")} › `;
  const short = `${[...(e.canStand ? ["as is"] : []), ...(canSetAside ? ["approve"] : []), ...(rule.length ? [`${open[0]}: …`] : []), "[r]eject", "[c]ancel"].join(" · ")} › `;
  // In a small pane each choice is explained first, so that what is approved is right beside a short prompt.
  let small = paneRows() > 0 && rowsOf([...(review ?? []).flatMap((x) => x()), long]) > paneRows();
  why.forEach(show);
  const beside = () => {
    if (small) for (const l of [...wrapReflow(keys, termWidth(), 2), ...about()]) console.log(l);
    return small ? short : long;
  };
  const redraw = () => {
    small = true;
    console.log(CLEAR);
    for (const l of why.flatMap((x) => x())) console.log(l);
    return beside();
  };
  let text: string | undefined;
  for (;;) {
    const typed = await r.question(beside(), { redraw, ...(text ? { text } : {}) });
    text = undefined;
    const reply = word(typed);
    if (["r", "reject"].includes(reply)) return "reject";
    if (e.canStand && /^(approve )?as[ -]is$/.test(reply)) return "as-is";
    if (canSetAside && reply === "approve") return "set-aside";
    // Nothing typed, or the end of the input, leaves the gate open; anything else is asked again.
    if (!reply || ["c", "cancel"].includes(reply) || isSkip(reply)) return "cancel";
    // With the words before it: "use the password:" and then the password alone. Said once, and never shown.
    if (holdsSecret([e.words, typed!])) {
      say(`That looks like it holds a password or key, so nothing was saved. Take it out. ${keys}`);
      text = typed!;
      continue;
    }
    if (e.parts.noGold && !rejection && saysNoPastResults(typed!)) return { more: typed! };
    if (again && !["approve", "yes", "y", "ok"].includes(reply) && !/^(approve )?as[ -]is$/.test(reply)) return { more: typed! };
    say(`That isn't one of the choices, so nothing is decided yet. ${keys}`);
  }
}

/** What a scope covers, for a person: "" (everything), "acme", "acme/la-01". */
const scopeName = (s: KeyScope) => (s.kind === "factory" ? "" : s.kind === "client" ? s.client : s.play);

/** The inbox items and plays a scope covers: one play's, one client's, or every one. A damaged play is an item only: it can't be decided or answered. */
function scopedItems(f: Factory, scope: KeyScope) {
  const client = scopeClient(scope);
  const mine = (ref: string | undefined) => scope.kind !== "play" || ref === scope.play;
  const items = listInbox(f, { client }).filter((x) => mine(x.play));
  const damaged = new Set(items.filter((x) => x.damaged).map((x) => x.play));
  return { items, damaged, plays: listPlays(f, client).filter((p) => mine(refString(p)) && !damaged.has(refString(p))) };
}

/**
 * The triage inbox (prefix+u): everything that needs a person, worst first, each with its next command (the same
 * list as gw inbox and the tab-bar counter), then every open question, answered here. Enter accepts a question's
 * default, "s" skips. A scope (the key pressed in a play's tab or a client's workspace) narrows both to that play
 * or client; without one it covers the whole factory.
 */
export async function inboxPopup(f: Factory, opts: { asker?: Asker; scope?: KeyScope } = {}): Promise<number> {
  const scope = opts.scope ?? FACTORY;
  const where = scopeName(scope);
  const scoped = scopedItems(f, scope);
  const items = scoped.items;
  const plays = scoped.plays.filter((p) => p.status === "waiting_human" && !isHeld(p));
  // One play's tab shows that play alone; the client's unchecked or failing checks belong to the client's inbox.
  const footer = scope.kind === "play" ? [] : inboxFooter(f, scopeClient(scope), termWidth());
  if (!items.length) {
    console.log(where ? `Nothing in ${where} needs you.` : "Nothing needs you.");
    for (const l of footer) console.log(l);
    const client = scopeClient(scope);
    console.log(nextLine(footer.some((l) => l.includes("not checked yet")) ? (client ? `gw check ${client}` : "gw check --all") : scope.kind === "play" ? `gw show ${where}` : client ? `gw status ${client}` : "gw status"));
    await Bun.sleep(1200);
    return 0;
  }
  console.log(bold(`${items.length} thing${items.length === 1 ? "" : "s"} need${items.length === 1 ? "s" : ""} you${where ? ` in ${where}` : ""}, worst first`));
  for (const l of inboxItemLines(items, termWidth())) console.log(l);
  for (const l of footer) console.log(l);
  if (!plays.length) {
    const r = opts.asker ?? rl();
    try {
      await r.question(dim("Enter to close › "));
    } finally {
      r.close();
    }
    return 0;
  }
  console.log("");
  say(`Questions: ${plays.length} play${plays.length === 1 ? " is" : "s are"} waiting on your answers.`, bold, 0);
  const r = opts.asker ?? rl();
  let answered = 0;
  // A refusal must be readable: the pane closes when this returns.
  let refused = false;
  try {
    for (const play of plays) {
      // The questions only make sense against the agent's reading of the idea, so show it and let the person fix it.
      const reading = currentReading(f, play);
      const readingNow = () => JSON.stringify([loadReading(f, play), (loadQuestions(f, play)?.questions ?? []).filter((x) => x.question === READING_QUESTION).map((x) => x.answer)]);
      const readingShown = readingNow();
      if (reading) {
        console.log("");
        header(refString(play), play.idea);
        say("How the agent read your idea", bold, 0);
        for (const l of readingLines(reading)) say(plainText(`  ${l}`));
        const fix = await r.question("right? (enter = yes, or type what's wrong) › ");
        if (fix === null) return 0;
        const said = isSkip(fix) ? "" : await whatIsWrong(r, fix.trim());
        if (isSkip(fix)) say("Skipped: the reading stays as it is.", dim);
        else if (fix.trim() && !said) say("You didn't say what is wrong, so the reading stays as it is.", dim);
        if (said) {
          let last = said;
          try {
            const fixed = await wordsTaken(r, "what should it be? › ", said, (words, vouched) => {
              last = words;
              if (readingNow() !== readingShown) throw new Meanwhile(`the reading of ${refString(play)} changed while this popup was open. Open the inbox again to read it.`);
              correctReading(f, play, words, vouched);
              forget();
            });
            if (!fixed) {
              say("Nothing was recorded: the reading stays as it is.", dim);
              continue;
            }
            recordVouched(f, play, fixed.vouched, "This correction");
            say(`${green("✓")} Recorded your correction for ${refString(play)}. Decompose reads the idea again with it, then Clarify asks what is still open.`);
            continue;
          } catch (e) {
            if (!(e instanceof FactoryError)) throw e;
            if (e instanceof ReadingConfirmed) say(`${green("✓")} Reading confirmed.`);
            else {
              say(`Not recorded: ${e.message}`, red);
              unsent(last);
              refused = true;
              continue;
            }
          }
        }
      }
      for (const q of openQuestions(loadQuestions(f, play))) {
        console.log("");
        header(refString(play), play.idea);
        say(plainText(`${q.id} [${q.priority}] ${q.question}`), bold);
        say(plainText(`why: ${q.why}`), dim, 5);
        say(plainText(`default: ${q.default}`), dim, 9);
        const standing = standingLine(f, play, q);
        if (standing) say(plainText(`your standing answer: ${standing}`), bold, 22);
        markShown(f, play, [q]);
        const line = await r.question("answer (enter = default, s = skip) › ");
        if (line === null) return 0; // input closed: leave the rest open
        const a = line.trim();
        // The popup can sit open while the maestro, gw answer or another popup records answers and the play
        // moves on: answer only what is still open, so Enter never replaces someone's answer with the default.
        // Asked again each time words come back to the person, because that waits for them too.
        const now = () => loadQuestions(f, play)?.questions.find((x) => x.id === q.id);
        const changed = (): string | null => {
          const x = now();
          if (!x) return `${q.id} isn't asked any more.`;
          if (x.question !== q.question) return `${q.id} is another question now; left as it is.`;
          return x.status === "open" ? null : `${q.id} was answered meanwhile (${oneLine(x.answer ?? x.status)}); left as it is.`;
        };
        const skipped = () => say(changed() ?? `Skipped ${q.id}: it stays open.`, dim);
        if (isSkip(a)) {
          skipped();
          continue;
        }
        // Enter takes the default on screen, so one that changed is read first.
        const assertOpen = () => {
          const why = changed() ?? (now()?.default === q.default ? null : `${q.id}'s default changed while this popup was open, so nothing was recorded. Open the inbox again to read it.`);
          if (why) throw new Meanwhile(why);
        };
        let last = a;
        try {
          const report = (line: string) => say(line);
          const save = (words: string | null, vouched?: Vouched) => {
            last = words ?? "";
            assertOpen();
            answerQuestion(f, play, q.id, words, { expect: questionPrint(q), report, vouched });
            forget();
          };
          const given = a ? await wordsTaken(r, `answer ${q.id} › `, a, save) : null;
          if (a && !given) {
            skipped();
            continue;
          }
          if (given) recordVouched(f, play, given.vouched, "This answer");
          else save(null);
          answered++;
          console.log(`${green("✓")} Answered ${q.id}${!given || takesDefault(given.words) ? " (its default)" : ""}`);
        } catch (e) {
          if (!(e instanceof FactoryError)) throw e;
          if (e instanceof Meanwhile) {
            say(e.message, dim);
            if (last) unsent(last);
            refused ||= last !== "";
            continue;
          }
          refused = true;
          if (e instanceof AnswerLeftOpen) {
            say(e.message);
            continue;
          }
          say(`Not recorded: ${e.message}`, red);
          if (last) unsent(last);
          break; // this play has moved on; its other questions are no longer asked here
        }
      }
    }
    if (refused) await r.question(dim("Enter to close › "));
  } finally {
    r.close();
  }
  console.log("");
  say(`${answered ? `${green("✓")} Answered ${answered} question${answered === 1 ? "" : "s"}.` : "Nothing answered."} The plays carry on by themselves.`);
  await Bun.sleep(800);
  return 0;
}

/** The hash of the gate review as it stands, or null when it can't be taken (artifacts missing mid-write). */
function reviewedHash(f: Factory, play: PlayState, gate: "A" | "B"): string | null {
  try {
    return gateHash(f, play, gate);
  } catch {
    return null;
  }
}

/** The play as it is now, or null when it doesn't wait at a gate any more or can't be read. */
function atGate(f: Factory, ref: PlayRef): PlayState | null {
  try {
    const now = loadPlay(f, ref);
    return now.status === "gate" ? now : null;
  } catch (e) {
    if (e instanceof FactoryError) return null;
    throw e;
  }
}

/**
 * Review and decide every play waiting at a gate, or only those in a scope: the key pressed in a play's tab opens
 * that play's review directly. Opening the popup decides nothing; a decision is always typed here.
 */
export async function gatesPopup(f: Factory, opts: { asker?: Asker; scope?: KeyScope; size?: Screen["size"] } = {}): Promise<number> {
  const scope = opts.scope ?? FACTORY;
  const scoped = scopedItems(f, scope);
  const plays = scoped.plays.filter((p) => p.status === "gate");
  const size = opts.size ?? (() => ({ columns: termWidth(), rows: !opts.asker && process.stdout.isTTY ? process.stdout.rows || null : null }));
  if (!plays.length) {
    if (scope.kind === "play") {
      // The key was pressed in this play's tab: say what it does need instead, with the command for it.
      console.log(scoped.damaged.size ? `${scope.play} can't be decided on now: it is damaged.` : `${scope.play} isn't waiting at a gate.`);
      if (scoped.items.length) for (const l of inboxItemLines(scoped.items, termWidth())) console.log(l);
      else console.log(nextLine(`gw show ${scope.play}`, "nothing needs you there"));
    } else {
      console.log(scope.kind === "client" ? `No ${scope.client} play is waiting at a gate.` : "No play is waiting at a gate.");
      console.log(nextLine(scope.kind === "client" ? `gw status ${scope.client}` : "gw status"));
    }
    await Bun.sleep(scope.kind === "play" ? 2500 : 1200);
    return 0;
  }
  const r = opts.asker ?? rl();
  // A refusal must be readable: the pane closes when this returns.
  let refused = false;
  try {
    // One whose assumed answers change while it is read comes again, right after itself.
    const queue = [...plays];
    for (const listed of queue) {
      // Before anything of it is read: the question about the client's reps follows their list.
      followReps(f, listed);
      // Read again when its turn comes: it may have been decided, held or replanned while the one before was read.
      const play = atGate(f, listed);
      const gate = play && stageDef(play.stage).gate;
      if (!play || !gate) {
        say(`${refString(listed)} isn't waiting at a gate any more, so there is nothing to decide on it here. gw show ${refString(listed)} says where it is now.`, bold);
        refused = true;
        continue;
      }
      /** Whether it left this gate since its review was opened. What is on screen then decides nothing, so gw says so and goes on with the next play. */
      const gone = (): boolean => {
        const now = atGate(f, play);
        if (now && stageDef(now.stage).gate === gate) return false;
        say(`${refString(play)} left Gate ${gate} while you had it open here, so nothing was decided. gw show ${refString(play)} says where it is now.`, bold);
        refused = true;
        return true;
      };
      const leave = (why = "") => say(`${why}Nothing was decided: ${refString(play)} stays at Gate ${gate}.`, dim);
      const dir = playDir(f, play);
      /** Whether the end of the review below has been on screen: no approval counts before that. */
      let seen = false;
      /** What they typed instead of reading on. */
      let early: string | undefined;
      const tooSmall = () => `This pane is too small to show what a yes covers, so Gate ${gate} can't be approved here. Make it larger and open it again, or read it with gw show ${refString(play)}.`;
      const readAll = (lines: readonly ReadLine[]) =>
        showToEnd(lines, {
          size,
          print: (row) => console.log(row),
          more: async (where) => {
            for (;;) {
              const raw = await r.question(`${where} · enter for more · [r]eject · [s]kip › `);
              if (raw !== null && !raw.trim()) return true;
              if (raw === null || isSkip(raw) || /^(?:r|no?|reject(?:\s*[:,]?\s+\S[\s\S]*)?)[.!]*$/i.test(raw.trim())) {
                early = raw ?? "s";
                return false;
              }
              say("Read it to the end first: a yes covers all of it. Nothing was decided.");
            }
          },
        });
      // What the person is shown below. A popup can sit open for hours: if the play's gate artifacts change
      // meanwhile (rejected and replanned from the maestro or the CLI), a keypress would decide a review they
      // never saw, so a decision is taken only against the artifacts shown here.
      const files = reviewedHash(f, play, gate);
      // The approval is bound to more than the files: to Gate A's list, and to Gate B's steps as Clay shows them now. Both are the ones printed below.
      /** The answers nobody typed, as this review has them: read before it, so none that changes meanwhile counts as shown. */
      const assumed = gate === "A" ? assumedAnswers(loadQuestions(f, play)) : [];
      const opened = tryReview(f, play, gate);
      const block = gateBlock(f, play, gate, opened);
      const details: Drawn = () => rowsAsRead(gateLines(block, "details").map(painted), termWidth());
      /** The questions behind this review: an answer typed here is for these, whatever is asked by the time it is sent. */
      const readFrom = { print: questionsPrint(loadQuestions(f, play)) };
      /** What stays beside a prompt that approves. */
      const about: Drawn = () => {
        const { says, costs, does } = inShort(block);
        const of = (text: string, style: (s: string) => string) => wrapReflow(text, termWidth(), 2).map(style);
        return [
          ...of(`Gate ${gate} · ${refString(play)} · ${truncate(plainText(loadClient(f, play.client).name), 40)}`, bold),
          ...[says, ...costs, does].filter((x) => x !== null).map((x) => truncate(x, termWidth())),
          ...problemRows(block, termWidth()).map((x) => bold(x)),
        ];
      };
      /** Words of this play that a person said hold no secret: they go into the decision that way. */
      let vouched: Vouched = {};
      const addressed = (): readonly string[] => (Array.isArray(vouched.address) ? vouched.address : []);
      const taken = async (prompt: string, words: string, rejecting = false): Promise<string | undefined> => {
        const read = words ? await wordsTaken(r, prompt, words, readWords(rejecting)) : null;
        if (read?.vouched.notASecret) vouched = { ...vouched, ...read.vouched };
        return read?.words;
      };
      /** What was typed after approve, once an address in it is one the person says belongs there. */
      const readAtGate = async (typed: string, held?: HeldWords) => {
        for (;;) {
          const words = approvalWords(f, play, gate, typed, held, addressed());
          if (!words || !("address" in words)) return words;
          if (!(await addressBelongs(r, words.address))) {
            unsent(joinWords(held?.said, typed));
            return "left" as const;
          }
          vouched = { ...vouched, address: [...addressed(), ...words.address.lines] };
        }
      };
      const reason = async (prompt: string) => taken(prompt, ((await r.question(prompt)) ?? "").trim());
      // A refused decision (a bare acknowledgement as a reason, say) is shown and the play stays at its gate.
      const decide = async (d: Parameters<typeof decideGate>[2], before?: HeldWords): Promise<void> => {
        if (d.decision === "approved" && !seen) {
          say(`Nothing was approved. ${tooSmall()}`, red);
          refused = true;
          return;
        }
        if (d.decision === "approved" && !opened) {
          say(`What Gate ${gate} needs from you couldn't be read, so nothing was approved. gw show ${refString(play)} says why.`, red);
          refused = true;
          return;
        }
        if (files === null || reviewedHash(f, play, gate) !== files) {
          say(`${refString(play)} changed while this popup was open, so nothing was decided. Open the gates popup again to review what is there now.`, red);
          if (d.comment) say(`Your words: "${oneLine(d.comment)}"`, dim);
          refused = true;
          return;
        }
        /** Words gw wouldn't take as they are, with what was typed before them. */
        const onWords = async (e: WordsRefused, before?: HeldWords): Promise<void> => {
          const held = holdWords(e, before);
          const choice = await chooseFor(r, e, held, d.decision === "rejected", about);
          const stood = Array.isArray(d.asIs) ? d.asIs : [];
          if (choice === "as-is" && d.decision === "rejected") return decide({ ...d, asIs: [...stood, e.words] }, before);
          const go = (how: "as is" | "approve", x: HeldWords) => {
            const { comment, asIs = [] } = approveWith(x, how);
            return decide({ ...d, comment, asIs: [...stood, ...asIs] }, x);
          };
          if (choice === "as-is") return go("as is", held);
          if (choice === "set-aside") return go("approve", held);
          if (typeof choice === "object") {
            // Read with the answers before it, as on the board: it replaces an earlier one to the same decision. What still doesn't hold is refused again.
            const now = await readAtGate(choice.more, held);
            if (now === "left") return leave();
            if (now && "refused" in now) return onWords(now.refused, now.before);
            if (now && "refusal" in now) {
              refused = true;
              return say(`Nothing decided: ${now.refusal}`, red);
            }
            if (!now) return go("approve", { ...held, settled: linesOf(joinWords(held.answers, choice.more)) });
            // approve was typed before these, so what they pick is said now.
            if (now.means.length) say(`That is: ${now.means.join("; ")}`);
            return go("approve", holdRulings(now, now.before));
          }
          if (choice === "reject") return d.decision === "rejected" ? decide({ ...d, approveReplan: false }) : sendBack(held.said);
          return leave();
        };
        try {
          decideGate(f, play, { report: (line) => say(line), vouched, readFrom, ...d, ...(d.decision === "approved" && opened ? { expectedArtifactHash: opened.hash } : {}) });
          forget();
        } catch (e) {
          if (!(e instanceof FactoryError)) throw e;
          if (e instanceof WordsRefused) return onWords(e, before);
          if (e instanceof AddressError) {
            if (!(await addressBelongs(r, e))) {
              say(`Your words: "${oneLine([d.comment, d.waiveGold, d.acceptFailed, d.acceptUnverified].filter((x) => x).join("; "))}"`, dim);
              return leave();
            }
            vouched = { ...vouched, address: [...addressed(), ...e.lines] };
            return decide(d, before);
          }
          if (e instanceof StepNeeded && e.step) {
            const given = await askStep(e.step);
            return given ? decide({ ...d, ...givenWith(d, given) }, before) : undefined;
          }
          if (e instanceof PersonNeeded && d.agreed === undefined) {
            for (const line of e.lines) say(line);
            for (const q of e.questions) if (!isYes(await r.question(`${q} [y/N] › `))) return leave();
            return decide({ ...d, agreed: e.shown });
          }
          say(`Nothing decided: ${e.message}`, red);
          refusalPrinted(e);
          const words = [d.comment, d.waiveGold, d.acceptFailed, d.acceptUnverified].filter((x) => x).join("; ");
          if (words && !(e instanceof SecretError)) say(`Your words: "${oneLine(words)}"`, dim);
          refused = true;
          return;
        }
        recordVouched(f, play, vouched, d.decision === "approved" ? "This approval" : "This rejection");
        if (d.decision === "approved") {
          say(`${green("✓")} Approved Gate ${gate} for ${refString(play)}`);
        } else {
          say(`${green("✓")} Rejected Gate ${gate} for ${refString(play)}: back to ${stageDef(loadPlay(f, play).stage, play.deliverable).title} with your comment`);
        }
      };
      /** One thing the approval needs them to take on. Null, with the gate left open, unless they typed it. */
      const askStep = async (step: ApprovalStep): Promise<ReturnType<ApprovalStep["gives"]> | null> => {
        // All of it goes past the person, a screen at a time, before anything can be typed for it: what was typed ahead
        // answers nothing, and in a window whose size changed it starts from the top.
        const last = " (blank = wait) › ";
        const room = () => {
          if (!opts.size) return { width: process.stdout.columns || termWidth(), height: process.stdout.rows || 40 };
          const { columns: width, rows } = opts.size();
          return { width, height: rows ?? Infinity };
        };
        let reply: string | null = "";
        let asked = "";
        for (let at = 0; ; ) {
          const { width, height } = room();
          // What to type is part of the text when it is long (a list of checks), so the prompt under a page stays short.
          const long = columns(step.ask + last) > 2 * width;
          const rows = [...stepLines(step), ...(long ? [step.ask] : [])].flatMap((l) => wrapReflow(l, width, 2));
          const ask = long ? `${step.word ? `Type ${step.word}` : step.ready ? "Type accept, or your reason" : "Your reason"}${last}` : step.ask + last;
          const goOn = (more: number) => `enter for the rest (${more} more line${more === 1 ? "" : "s"}) · s to stop › `;
          const under = Math.max(...[ask, goOn(rows.length)].map((x) => Math.ceil((columns(x) + 1) / width)));
          // A page, the prompt under it, and the line that says a word came too early.
          const page = height - under - 1;
          if (page < 1) return leave("This window is too small to show what the approval needs: make it larger. "), null;
          for (const l of rows.slice(at, at + page)) console.log(l);
          const more = Math.max(0, rows.length - at - page);
          reply = await r.question(more ? goOn(more) : ask, { fresh: true });
          const now = room();
          if (reply === null || (more && isSkip(reply))) return leave(), null;
          if (now.width !== width || now.height !== height) {
            say(`${reply.trim() ? "Not taken yet: the" : "The"} window changed size, so here it is again from the top.`);
            at = 0;
            continue;
          }
          asked = ask;
          if (!more) break;
          if (reply.trim()) say("Not taken yet: read to the end first.");
          at += page;
        }
        // A reason goes on record, so it is read as every other words are.
        const typed = step.word === null ? ((await taken(asked, reply.trim())) ?? "") : reply.trim();
        const took = typed ? takeStep(step, typed, vouched?.notASecret === true) : null;
        if (took && "gives" in took) return took.gives;
        if (took && "confirm" in took) return askStep(took.confirm);
        if (took) refused = true;
        leave(took ? `${took.problem} ` : "");
        return null;
      };
      const replan = gateReplan(f, play);
      /** Reject with the person's words, asking what is wrong when they don't say. */
      const sendBack = async (words: string): Promise<void> => {
        const comment = await taken("what should change? › ", await whatIsWrong(r, words, true), true);
        if (!comment) return say("You didn't say what to change, so nothing was rejected.");
        if (replan) return decide({ gate, decision: "rejected", comment, to: replanTo(play, replan) });
        const last = await r.question(gate === "A" ? "approve a first-pass replan within this exact ruling? [y/N] › " : "send feedback to plan, build (default), or verify? › ");
        if (last === null) return leave();
        const auto = gate === "A" && isYes(last);
        const to = gate === "B" ? last.trim().toLowerCase() || "build" : undefined;
        await decide({ gate, decision: "rejected", comment, approveReplan: auto, to });
      };
      const read = (n: string) => plainText(readable(join(dir, n)) ?? "");
      console.log("");
      review = [];
      // The idea is the block's own first words, whole.
      header(`Gate ${gate} · ${refString(play)}`, "");
      // All of this is what a yes covers, so it is read to its end before one is taken (read-to-end.ts).
      const lines: ReadLine[] = [];
      const show = (text: string, style?: ReadLine["style"], indent = 2) => void lines.push({ text, style, indent });
      // What the person is shown here is what approve says yes to, item by item: read once, and the approval is bound to its hash.
      const list = opened?.list ?? null;
      // The header above has its title.
      lines.push(...gateLines(block).slice(1).map(painted));
      // A segment, a search, a function or a routine is approved as its files say it, so they are read too.
      if (play.deliverable !== "workflow") {
        for (const file of gateArtifacts(play.deliverable, gate, !!play.workbook)) {
          show(file, bold, 0);
          show(read(file), undefined, 0);
        }
      }
      if (opened) show(`gate hash ${opened.hash} · the approval is bound to exactly this review`, dim);
      show(`d: every check, setting and id · the files, in ${dir}: ${gateReviewFiles(f, play, gate).join(", ")}`, dim);
      seen = await readAll(lines);
      if (gone()) continue;
      if (seen) {
        const now = gate === "A" ? assumedAnswers(loadQuestions(f, play)) : [];
        const asRead = (xs: typeof assumed) => JSON.stringify(xs.map((q) => [q.id, questionPrint(q), q.answer, q.answeredBy]));
        if (asRead(now) !== asRead(assumed)) {
          say(`An answer that nobody typed changed while you read ${refString(play)}, so here is its review again.`, bold);
          queue.splice(queue.indexOf(listed) + 1, 0, { ...listed });
          continue;
        }
        opened?.printed();
        // The review holds them, so an answer typed here may change one.
        if (gate === "A") markShown(f, play, assumed);
      }
      // Paged through once, and there to page through again beside the prompt.
      review?.push(...lines.map((l): Drawn => () => rowsAsRead([l], termWidth())));
      if (replan) {
        for (const l of replanLines(play, replan, "Reject it")) say(plainText(l), bold);
        if (!replanByReject(play, replan)) {
          leave();
          refused = true; // the command stays on screen to be read
          continue;
        }
        const raw = ((early ?? (await r.question("[r]eject · [s]kip › "))) ?? "").trim();
        const why = /^reject\s*[:,]?\s+(\S[\s\S]*)$/i.exec(raw)?.[1];
        if (why || ["r", "reject", "no", "n"].includes(word(raw))) await sendBack(why ?? ((await r.question("what should change? › ")) ?? "").trim());
        else leave(word(raw) === "approve" ? "It can't be approved until it is planned again. " : "");
        continue;
      }
      if (!seen && early === undefined) say(tooSmall(), red);
      // One key never approves: approving takes the whole word, as on the board.
      let asked = 0;
      const ask = async (text?: string) => {
        let raw = "";
        // Enter is what turned the pages above it, so one too many decides nothing and closes nothing.
        for (let blank = false; !raw; blank = true) {
          if (blank) say(`Nothing was decided. ${seen ? "Type approve, or r to reject" : "Type r to reject"}, or s to leave it at the gate.`);
          raw = (early ?? (await askAtGate(r, seen ? "type approve · [d]etails · [r]eject · [s]kip › " : "[d]etails · [r]eject · [s]kip › ", about, details, asked++ > 0, text)) ?? "s").trim();
          early = undefined;
        }
        const w = word(raw);
        // "reject: only US" already says why.
        const why = /^reject\s*[:,]?\s+(\S[\s\S]*)$/i.exec(raw)?.[1] ?? "";
        const d = w === "approve" ? "approve" : why || ["r", "reject", "no", "n"].includes(w) ? "r" : isSkip(raw) ? "s" : "?";
        return { d, raw, why };
      };
      let reply = await ask();
      if (reply.d !== "s" && gone()) continue;
      // Rulings typed after approve, or words the person let stand or set aside: they go along with the approval.
      let held: HeldWords | undefined;
      let how: "as is" | "approve" = "approve";
      let decided = false;
      let again = false;
      while (reply.d === "?") {
        if (held?.aside.length && held.canStand && /^(approve )?as[ -]is$/.test(word(reply.raw))) {
          how = "as is";
          reply = { ...reply, d: "approve" };
          break;
        }
        const words = await readAtGate(reply.raw, held);
        if (words === "left") {
          leave();
          decided = true;
          break;
        }
        if (words && "refused" in words) {
          const e = words.refused;
          held = holdWords(e, words.before);
          const choice = await chooseFor(r, e, held, false, about);
          if (typeof choice === "object") {
            reply = { ...reply, raw: choice.more };
            continue;
          }
          if (choice === "cancel") leave();
          if (choice === "reject") await sendBack(held.said);
          decided = choice === "cancel" || choice === "reject";
          how = choice === "as-is" ? "as is" : "approve";
          reply = { ...reply, d: "approve" };
        } else {
          // Say why it did nothing, then take the reply once more; a second one that is neither a ruling nor a choice leaves the gate as it is.
          say(!words ? "Type approve in full to approve. Nothing was approved." : "refusal" in words ? words.refusal : words.say);
          if (words && "comment" in words) held = holdRulings(words, words.before);
          else if (again) break;
          again = true;
          reply = await ask(words && "refusal" in words ? reply.raw : undefined);
        }
      }
      if (decided) continue;
      const { d } = reply;
      if (d === "s") leave();
      if (d === "?") {
        leave("That isn't approve, reject or skip. ");
        refused = true;
      }
      if (d === "approve") {
        let steps: ApprovalStep[];
        try {
          steps = approvalSteps(f, play, gate);
        } catch (e) {
          if (!(e instanceof FactoryError)) throw e;
          say(`Nothing decided: ${e.message}`, red);
          refused = true;
          continue;
        }
        let given: ReturnType<ApprovalStep["gives"]> | null = {};
        for (const step of steps) {
          const gives = await askStep(step);
          given = gives && givenWith(given, gives);
          if (!given) break;
        }
        if (!given) continue;
        const { comment: said, asIs } = approveWith(held, how);
        const rest = { gate, decision: "approved" as const, asIs, ...(list ? withConsents(list.asks) : {}), ...given };
        const open = gate !== "A" ? [] : held ? held.open : openDecisions(f, play).map((x) => x.name);
        if (open.length) {
          // Approving past open rulings needs the person's rulings on record (decideGate refuses otherwise).
          const ruling = (await reason(`your rulings on ${open.join(", ")}, each starting with its number or key, ; between them (ok = take every recommendation above) › `)) ?? "";
          const rulings = ruling.toLowerCase() === "ok" ? (said ? "rest as recommended" : "all as recommended") : ruling;
          if (rulings) await decide({ ...rest, comment: joinWords(said, rulings) }, held);
          else say("No ruling, so nothing was approved.");
        } else await decide({ ...rest, comment: said }, held);
      }
      if (d === "r") {
        await sendBack(reply.why || ((await r.question("what should change? › ")) ?? "").trim());
      }
    }
    if (refused) await r.question(dim("Enter to close › "));
  } finally {
    review = null;
    r.close();
  }
  return 0;
}

/**
 * Capture a raw idea: pick a client, type the idea, the play opens in its own tab. With a client (the key pressed
 * in that client's workspace or one of its play tabs), the idea is for that client and no pick is asked. `open` returns
 * false when it opened no tab.
 */
export async function ideaPopup(f: Factory, open: (play: PlayState) => unknown, opts: { asker?: Asker; client?: string } = {}): Promise<number> {
  const clients = listClients(f);
  if (!clients.length) {
    console.log("No clients yet, so there is nowhere to start a play.");
    console.log(nextLine("gw client add <id> --domain <company.com>"));
    await Bun.sleep(2000);
    return 1;
  }
  const r = opts.asker ?? rl();
  try {
    const given = opts.client && clients.includes(opts.client) ? opts.client : undefined;
    let client = given ?? clients[0]!;
    if (clients.length > 1 && !given) {
      clients.forEach((c, i) => console.log(`  ${i + 1}. ${c}`));
      // The client decides whose Clay workspace the play builds in: a pick that names no client is asked again,
      // never read as the first client. Blank or a closed popup creates nothing.
      for (;;) {
        const pick = ((await r.question(`client [1-${clients.length} or its id] › `)) ?? "").trim();
        if (!pick) return 0;
        const chosen = /^\d+$/.test(pick) ? clients[Number(pick) - 1] : clients.find((c) => c === pick);
        if (chosen) {
          client = chosen;
          break;
        }
        say(`That isn't a client here. Pick 1-${clients.length} or type a client id.`);
      }
    }
    console.log(dim(`client: ${client}`));
    const typed = ((await r.question("raw idea › ")) ?? "").trim();
    if (!typed) return 0;
    const read = await wordsTaken(r, "raw idea › ", typed, (words, { notASecret }) => checkIdea(words, client, { notASecret }));
    if (!read) return 1;
    let idea = read.words;
    let play: PlayState;
    try {
      const others = otherClientsNamed(f, client, idea);
      const chosen = others.length ? await whichClient((q) => r.question(q), say, client, others) : client;
      if (!chosen) return 0;
      // Whose rep an address is, the client the play is for says: asked once that is known.
      const kept = await wordsTaken(r, "raw idea › ", idea, (words, { notASecret, address }) => {
        const vouched = { notASecret: notASecret ?? read.vouched.notASecret, address };
        checkIdea(words, chosen, vouched);
        refuseIdeaAddresses(f, chosen, words, vouched);
        return vouched;
      });
      if (!kept) return 1;
      idea = kept.words;
      play = createPlay(f, chosen, idea, { notASecret: kept.taken.notASecret });
    } catch (e) {
      say(`Not created: ${(e as Error).message}`, red);
      say(`Your idea: "${oneLine(idea)}"`, dim);
      await r.question(dim("Enter to close › "));
      return 1;
    }
    const tab = open(play);
    say(`${green("✓")} Created ${refString(play)}.`);
    if (tab === false) console.log(nextLine(`gw run ${refString(play)} --detach`, "starts it in the background"));
    else say(`It is in the workspace gw:${play.client}, in the tab ${play.id}.`);
    await r.question(dim("Enter to close › ")); // the pane closes when this returns
    return 0;
  } finally {
    r.close();
  }
}

/** Sign in to a client's isolated Clay login, in this pane, by the person at the keyboard. */
function clayLogin(configHome: string): boolean {
  const r = runClay(["login", "--device"], { stdio: "inherit", env: { ...process.env, CLAY_CONFIG_HOME: configHome } });
  return r.status === 0;
}

/**
 * Onboard a client from a domain (Herdr tab): add it if needed, sign in to its Clay workspace here,
 * then run `gw client research` with live progress.
 */
export async function clientPopup(f: Factory, opts: { asker?: Asker; login?: (configHome: string) => boolean } = {}): Promise<number> {
  const r = opts.asker ?? rl();
  const login = opts.login ?? clayLogin;
  try {
    const domainIn = ((await r.question("company domain (e.g. acme.com) › ")) ?? "").trim();
    if (!domainIn) return 0;
    const domain = normalizeDomain(domainIn);
    const suggested = cleanClientId(domain.split(".")[0]!);
    const idIn = await r.question(`client id [${suggested}] › `);
    if (idIn === null) return 0;
    const id = idIn.trim() || suggested;
    if (!listClients(f).includes(id)) {
      const nameIn = await r.question(`company name [${suggested}] › `);
      if (nameIn === null) return 0;
      const name = nameIn.trim() || suggested;
      addClient(f, { id, name, domain });
      console.log(`Added client ${id}.`);
    }
    let client = loadClient(f, id);
    try {
      loginWorkspaces(f, id);
    } catch (e) {
      console.log(dim((e as Error).message.split("\n")[0]!));
      const go = ((await r.question("Sign in to this client's Clay workspace now? [Y/n] › ")) ?? "n").trim().toLowerCase();
      if (go === "n" || go === "no") return 1;
      if (!login(clayConfigHome(f, client))) {
        console.log("Clay sign-in did not finish. Run gw client research later.");
        return 1;
      }
    }
    // The same choice and ownership check as gw client login, asked here.
    const { pinClientWorkspace } = await import("../cli/client-setup.ts");
    try {
      await pinClientWorkspace(f, id, { log: (l) => console.log(l), ask: (q) => r.question(q) });
    } catch (e) {
      console.log((e as Error).message);
      return 1;
    }
    client = loadClient(f, id);
    const res = await onboardClient(f, id, {
      domain,
      log: (l) => console.log(l),
      onEvent: (type, data) => {
        if (type !== "agent.tool") return;
        const input = (data.input ?? {}) as Record<string, unknown>;
        console.log(dim(`  · ${String(data.name)} ${String(input.url ?? input.query ?? input.file_path ?? "").slice(0, 100)}`));
      },
    });
    console.log(bold(`\nOnboarded ${client.id}.`));
    console.log(`  ${join(clientDir(f, id), res.installed)}`);
    console.log(`  ${res.briefPath}`);
    const note = audiencesNote(await refreshWorkspace(f, id));
    if (note) console.log(dim(`  ${note}`));
    const fns = await shortlistFunctions(f, id, { log: (l) => console.log(l) });
    console.log(`  ${fns.path} (${fns.functions} functions)`);
    const { proposedStandards, recommendedIdeas } = await import("../cli/client-setup.ts");
    if (proposedStandards(f, id).length) {
      const { reviewSheet } = await import("../cli/client-sheet.ts");
      console.log("");
      if (!(await reviewSheet(f, id, (q) => r.question(q), console.log, undefined, opts.asker ? undefined : terminalSize))) console.log(dim(`Read it again and approve it later: gw client sheet ${id}`));
    } else {
      const { unapprovedLine } = await import("../cli/client-sheet.ts");
      const line = unapprovedLine(f, id);
      if (line) console.log(dim(line));
    }
    const ideas = recommendedIdeas(f, id);
    if (ideas.length) console.log(`\nRecommended first plays (prefix+i to start one):\n${ideas.map((x, n) => `  ${n + 1}. ${x}`).join("\n")}`);
    await r.question(dim("Enter to close › "));
    return 0;
  } finally {
    r.close();
  }
}
