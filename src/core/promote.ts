/**
 * `gw blueprint promote`: draft a blueprint from a play that passed Gate B, with the client's specifics scrubbed.
 *
 * The scrub is deterministic code, never an LLM judgment: every rule is a literal or a regular expression, applied
 * in a fixed order, and a residual check runs the same detectors over the result before anything is saved. Each
 * replacement is recorded (kind, placeholder, the original value, how often, which source file) so a person can
 * read what was removed before accepting the draft. Two kinds of rule: what the factory knows about this client (its
 * names, domain, answers, people), and what is private in any text (tokens, links, addresses, phone numbers, ids). A
 * name written out with nothing to look it up in can't be found by code, so the capitalised words left in the draft
 * that aren't everyday, Clay or tool words are listed with their lines for the person to check (`names`). So is what the
 * draft still shows of each answer (`choices`): the client's numbers, places, labels and everyday words stay as written.
 *
 * Nothing here writes until `saveDraft`, which the CLI calls only with `--accept` at a terminal. The saved draft is
 * `<factory>/blueprints/<id>/blueprint.draft.md`, which the resolver ignores (it reads `blueprint.md` only), so a
 * draft never reaches a play until a person reviews it and renames it. The saved report names what was replaced
 * but never the original values: blueprints are shared across clients and committed to the factory's repo.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { factoryBlueprintsDir, PACKAGE_BLUEPRINTS_DIR, resolveBlueprints } from "./blueprints.ts";
import { clientDir, type Factory, FactoryError, loadClient, PACKAGE_ROOT } from "./factory.ts";
import { writeAtomic } from "./fsutil.ts";
import { currentApproval, loadApproval } from "./gates.ts";
import { loadPlay, playDir, type PlayRef, refString } from "./play.ts";
import { type AnswerChoices, answerChoices, isPlace } from "./promote-choices.ts";
import { loadQuestions } from "./questions.ts";
import { loadReps } from "./reps.ts";
import { Breakdown, Contract } from "./schemas.ts";

export const DRAFT_FILE = "blueprint.draft.md";
export const REPORT_FILE = "scrub-report.md";
/**
 * Near the top of every draft, and left in when it becomes blueprint.md: the agents that read the blueprint for another
 * client's play must not take this play's numbers for theirs. A person deletes it once the text no longer holds any.
 */
export const EXAMPLES_LINE =
  "> **Examples only:** the numbers, places, labels and schedules below came from the play this blueprint was drafted from. Don't copy them into a plan: each must come from this client's own answers and context.";

/** Clay id prefixes, by what the id names. A word starting with one of these and an underscore is treated as an id. */
const ID_KINDS: [prefixes: string[], kind: string][] = [
  [["audseg", "aud", "seg"], "audience id"],
  [["wfrs", "wfn", "wf"], "workflow id"],
  [["fn"], "function id"],
  [["sch"], "schedule id"],
  [["snap", "ver"], "snapshot id"],
  [["ws"], "workspace id"],
  [["t"], "table id"],
  [["f"], "field id"],
];
export const ID_PREFIX_KIND = new Map(ID_KINDS.flatMap(([ps, kind]) => ps.map((p) => [p, kind] as const)));
/** An id: a known prefix, an underscore, then at least one letter or digit, not glued to a preceding word. */
export const ID_RE = new RegExp(`(?<![A-Za-z0-9_])(${[...ID_PREFIX_KIND.keys()].join("|")})_[A-Za-z0-9][A-Za-z0-9_-]*`, "g");
export const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
/** Literal values shorter than this are not replaced (a bare "No" or "45" would rewrite unrelated text); the report lists them. */
export const MIN_LITERAL = 3;

/** Id prefixes only `gw blueprint promote` scrubs: the real-plan corpus (real-plans.ts) keeps its own list beside ID_RE. */
const MORE_ID_KINDS: Record<string, string> = {
  trg: "trigger id", sig: "signal id", fld: "field id", audf: "audience field id", aa: "account id", td: "test dataset id", usr: "user id",
  wfr: "run id", wfts: "test dataset id", wfe: "workflow id", wfg: "workflow id", wfs: "workflow id", wfrv: "workflow id", nd: "node id",
  aar: "action id", aarl: "action id", wb: "workbook id", sevx: "signal event id", psc: "search id",
};
/**
 * A run of letters and digits no word is: 6 or more with a digit among the letters, 5 or more digits, or 8 or more with
 * two capitals and a small letter. A length of time (`45days`), a numbered word (`persona2`) and a hash's name (`sha256`) are labels.
 */
const RANDOM_RUN = "(?!\\d+(?:d|days?|w|weeks?|mo|months?|h|hrs?|hours?|mins?|k|m)(?![A-Za-z0-9]))(?![a-z]+\\d(?![A-Za-z0-9]))(?!(?:sha|base|utf|md|oauth)\\d+(?![A-Za-z0-9]))(?:(?=[A-Za-z]*\\d)(?=\\d*[A-Za-z])[A-Za-z0-9]{6,}|\\d{5,}|(?=[A-Za-z]*[a-z])(?=[A-Za-z]*[A-Z][A-Za-z]*[A-Z])[A-Za-z]{8,})";
const MORE_IDS: RegExp[] = [
  new RegExp(`(?<![A-Za-z0-9_])(?:${Object.keys(MORE_ID_KINDS).join("|")})_[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)*`, "g"),
  // Any other prefix, when what follows an underscore isn't a word: `run_8Kd02LmQ` is an id, `fit_score` and `tier_1` aren't.
  new RegExp(`(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9]{0,15}_(?:[A-Za-z0-9]{1,40}[_-]){0,6}?${RANDOM_RUN}(?![A-Za-z0-9])(?:[_-][A-Za-z0-9]+)*`, "g"),
  /(?<![A-Za-z0-9])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![A-Za-z0-9])/gi,
];

const SECRETS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bbearer\s+(?:(?=[\w.~+/=-]*[\d_])[\w.~+/=-]{8,}|[\w.~+/=-]{16,})/gi,
  /\bBasic\s+(?=[A-Za-z0-9+/]*[\d=])[A-Za-z0-9+/]{12,}={0,2}/g,
  // Keys that name themselves: Stripe, OpenAI and Anthropic, Slack, GitHub, GitLab, AWS, Google, HubSpot, SendGrid, JWTs and others.
  /\b[spr]k_(?:live|test)_\w{4,}/g,
  /\b(?:sk|xox[a-z]|xapp|glpat)-[\w-]{8,}/g,
  /\b(?:gh[pousr]|github_pat|whsec|shpat|shpss|npm|hf|sbp|dop_v1|lin_api)_\w{12,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{12,}/g,
  /\bAIza[\w-]{20,}/g,
  /\bya29\.[\w-]+/g,
  /\beyJ[\w-]{8,}(?:\.[\w-]+){0,2}/g,
  /\bpat-[a-z]{2}\d-[\w-]{8,}/g,
  /\bSG\.[\w-]{8,}\.[\w-]{8,}/g,
  // `api key: 4f9…`, `password = "…"`: the value alone, so the draft still says what goes there.
  /(?<=\b(?:api[ _-]?key|access[ _-]?key|secret(?:[ _-]?key)?|token|password|passwd|passcode|pwd|x-[a-z-]*key|authorization)["'`*]*\s*(?:[:=]|\bis\b)\s*["'`*]*)(?=[^\s"'`,;|<>{}()[\]]*\d)[^\s"'`,;|<>{}()[\]]{6,}/gi,
  /(?<=\b(?:api[ _-]?key|secret|token|password|passwd|passcode|pwd)["'`*]*\s*[:=]\s*["'`])[^"'`\n{}]{6,}(?=["'`])/gi,
  // Anything long and random enough to be a key nobody has a prefix for.
  /(?<![A-Za-z0-9])(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])(?=(?:[a-z]*\d){4})[a-z0-9]{24,}(?![A-Za-z0-9])/g,
];

/** Top-level domains a bare `name.tld` is read as an address by. Ones that read as a field or a word (`.name`, `.is`) are left out. */
const TLD = "com|net|org|io|ai|co|dev|app|xyz|biz|inc|tech|cloud|shop|agency|studio|gg|sh|us|uk|eu|de|fr|nl|ca|au|es|se|dk|ch|pl|pt|ie|nz|sg|jp|kr|br|mx|za|il|gov|edu|example";
const DOMAIN = `(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.){1,6}(?:${TLD})`;
/** What a link runs on over: anything but space, quotes and brackets, a \`{{variable}}\` included, and no closing punctuation. */
const LINK_REST = "(?:\\{\\{[^{}\\n]*\\}\\}|[^\\s<>\"'`|\\[\\]{}])*(?:\\}\\}|[^\\s<>\"'`|\\[\\]{}.,;:!?)*_])";
const LINKS: RegExp[] = [
  new RegExp(`\\b(?:[a-z][a-z0-9+.-]*://|www\\.)${LINK_REST}`, "gi"),
  new RegExp(`(?<![A-Za-z0-9_-])${DOMAIN}(?::\\d+)?/${LINK_REST}`, "gi"),
];
/** A link that is a credential itself: a webhook, a login in the address, a key in the query. Never printed whole. */
const SECRET_LINK = new RegExp(`\\b[a-z][a-z0-9+.-]*://(?=[^\\s/]*(?:hook|@)|\\S*/(?:web)?hooks?(?![a-z])|\\S*[?&][\\w-]*(?:token|key|sig|signature|secret|password|auth)=)${LINK_REST}`, "gi");
const BARE_DOMAIN = new RegExp(`(?<![A-Za-z0-9_-])${DOMAIN}(?![A-Za-z0-9-])`, "gi");

/** Vendors' public documentation. A whole host is listed only when nothing on it belongs to a customer. */
const HELP_PAGE = new RegExp(
  `^(?:https?://)?(?:${[
    "(?:docs|developers|university|community)\\.clay\\.com", "(?:www\\.)?clay\\.com/(?:university|docs|learn)", "docs\\.greenware\\.sh", "(?:knowledge|developers)\\.hubspot\\.com",
    "(?:help|developer|trailhead)\\.salesforce\\.com", "docs\\.slack\\.dev", "(?:www\\.)?slack\\.com/help", "(?:www\\.)?linkedin\\.com/help", "(?:developers|support)\\.google\\.com",
    "(?:learn|support)\\.microsoft\\.com", "docs\\.github\\.com", "(?:docs|knowledge)\\.apollo\\.io", "(?:help|developer)\\.instantly\\.ai",
  ].join("|")})(?:/[\\w./-]*)?(?:#[\\w.-]*)?$`,
  "i",
);
/** Tools a plan names by their address. The bare domain only: a path or a subdomain on one is somebody's account. */
const TOOL_DOMAIN = /^(?:www\.|api\.|app\.)?(?:clay\.com|greenware\.sh|hubspot\.com|salesforce\.com|slack\.com|linkedin\.com|google\.com|gmail\.com|github\.com|apollo\.io|instantly\.ai|smartlead\.ai|outreach\.io|salesloft\.com|amplemarket\.com|zoominfo\.com|clearbit\.com|crunchbase\.com|typeform\.com|calendly\.com|attio\.com|notion\.so)$/i;

const PHONE_GAP = "[ \\t\u00a0().\u2010-\u2013-]*";
const PHONES: RegExp[] = [
  new RegExp(`(?<![\\w+])\\+(?:${PHONE_GAP}\\d){8,15}(?!\\d)`, "g"),
  /(?<![\w.-])(?:1[ .-]?)?(?:\(\d{3}\)[ \u00a0]?|\d{3}[ .\u00a0\u2010-\u2013-])\d{3}[ .\u00a0\u2010-\u2013-]\d{4}(?![\w-])/g,
  // National numbers with a leading 0: 020 7946 0958, 06 12 34 56 78.
  /(?<![\w.+-])0\d{1,4}(?=(?:[ .-]?\d){7,10}(?!\d))(?:[ .-]\d{2,8})+(?!\d)/g,
  /(?<![\w.+-])\d{10,15}(?![\w-]|\.\d)/g,
  /(?<=\b(?:call|phone|tel|mobile|cell|fax|whatsapp|sms|text)\b[^\n\d+]{0,12})(?!\d{4}-\d\d-\d\d)\(?\d(?:[ ().-]{0,2}\d){6,14}(?![\w-])/gi,
];

export type ScrubKind = "answer" | "id" | "email" | "client" | "domain" | "play" | "person" | "secret" | "link" | "phone";

export interface Replacement {
  kind: ScrubKind;
  placeholder: string;
  /** The value that was removed. Shown at the terminal; never written to `blueprints/`. */
  original: string;
  /** Where the placeholder's value comes from when the blueprint is used (an intake question, the Plan stage, …). */
  suppliedBy: string;
  count: number;
  /** The play files it was found in. */
  sources: string[];
}

export interface Draft {
  /** The blueprint id the draft is for. */
  id: string;
  /** The blueprint the draft revises (the one the play used), or null for a new blueprint. */
  revises: string | null;
  /** Where `saveDraft` writes it. */
  path: string;
  reportPath: string;
  markdown: string;
  replacements: Replacement[];
  /** Answer values too short to replace safely: a person checks these by hand. */
  unscrubbed: { question: string; value: string }[];
  /** Anything the residual check still finds in the draft. Saving refuses while this is non-empty. `leakLines` finds each one's lines. */
  leaks: string[];
  /** Capitalised words left in the draft that code can't tell from a customer's or a person's name: a person checks each. */
  names: LeftoverName[];
  /** What the draft still shows of each answer (numbers, places, labels, everyday words), by question: a check list, never a leak. */
  choices: AnswerChoices[];
  /**
   * The `## ` headings of the factory blueprint being revised that the play's plan doesn't produce, copied into the
   * draft unchanged after the generated sections. Empty for a shipped blueprint or a new one.
   */
  kept: string[];
}

export interface Rule {
  kind: ScrubKind;
  /** A literal (matched case-insensitively, on word edges) or a regex with the g flag. */
  match: string | RegExp;
  placeholder: (value: string) => string;
  suppliedBy: (value: string) => string;
  /** A match that is public (a vendor's help page): left as written, and no later rule touches it. */
  keep?: (value: string) => boolean;
  /** Where in a text this rule's placeholder is written without its braces: `$.{{client}}.id` is no path, `$.client.id` is. */
  identifiers?: (text: string) => Span[];
}

/** From `start` up to `end`, in a text. `whole`: a match that is all of it isn't inside an identifier, it is the value. */
interface Span {
  start: number;
  end: number;
  whole?: boolean;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A literal as a case-insensitive regex that doesn't match inside a longer word. A space in it matches a line break too. */
export function literalRe(value: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRe(value).replace(/\s+/g, "\\s+")}(?![A-Za-z0-9])`, "gi");
}

/** Enough of a secret to recognise it by, never the secret: this is printed, and an agent may be the one reading. */
const masked = (secret: string): string => `${secret.slice(0, Math.min(8, Math.floor(secret.length / 3)))}…`;

/** A found value as it may be printed: a secret masked, and so is any secret inside a longer value, such as a webhook in an answer. */
const printable = (kind: ScrubKind, value: string): string =>
  kind === "secret" ? masked(value) : [SECRET_LINK, ...SECRETS].reduce((text, re) => text.replace(re, masked), value);

/**
 * What an id becomes. The default is a `{{table id 1}}` placeholder, numbered per kind; the real-plan corpus passes
 * one that keeps the id's shape (`t_synth0001`), so checks that read ids still run on the scrubbed text.
 */
export type IdFormat = (id: { prefix: string; kind: string; n: number }) => string;
const placeholderId: IdFormat = ({ kind, n }) => `{{${kind} ${n}}}`;

const HELD = 0xf0000;

/** Runs the rules over each source text in order and keeps a tally of what it replaced. */
export class Scrubber {
  private readonly byKey = new Map<string, Replacement>();
  private readonly idNumbers = new Map<string, string>();
  private readonly counters = new Map<string, number>();
  constructor(
    private readonly rules: Rule[],
    private readonly idFormat: IdFormat = placeholderId,
  ) {}

  scrub(text: string, source: string): string {
    let out = text;
    // What a rule wrote stands as one private-use character until the end, so no later rule rewrites a placeholder.
    const done: string[] = [];
    const hold = (final: string) => String.fromCodePoint(HELD + done.push(final) - 1);
    for (const rule of this.rules) {
      const re = typeof rule.match === "string" ? literalRe(rule.match) : rule.match;
      const before = out;
      let spans: Span[] | null = null;
      out = before.replace(re, (value: string, ...args: unknown[]) => {
        if (rule.keep?.(value)) return hold(value);
        const placeholder = rule.kind === "id" ? this.idPlaceholder(value) : rule.placeholder(value);
        const key = `${rule.kind}\u0000${value.toLowerCase()}`;
        const r = this.byKey.get(key) ?? { kind: rule.kind, placeholder, original: printable(rule.kind, value), suppliedBy: rule.suppliedBy(value), count: 0, sources: [] };
        r.count += 1;
        if (!r.sources.includes(source)) r.sources.push(source);
        this.byKey.set(key, r);
        if (!rule.identifiers) return hold(placeholder);
        spans ??= rule.identifiers(before);
        const start = args.find((x): x is number => typeof x === "number")!;
        const end = start + value.length;
        const inside = spans.some((x) => x.start <= start && end <= x.end && !(x.whole && x.start === start && x.end === end));
        return hold(inside ? placeholder.replace(/[{}]/g, "").replace(/\W+/g, "_") : placeholder);
      });
    }
    // A later match can span an earlier one (an answer around a held address), so what it holds may hold others.
    const restore = (x: string): string => x.replace(/[\u{F0000}-\u{FFFFD}]/gu, (c) => restore(done[c.codePointAt(0)! - HELD] ?? c));
    return restore(out);
  }

  /**
   * Distinct ids get distinct numbers, in the order first seen, so the draft keeps which node uses which. The default
   * format numbers per kind; a custom one (the corpus's) numbers per prefix, so `wf_` and `wfrs_` ids stay apart.
   */
  private idPlaceholder(value: string): string {
    const known = this.idNumbers.get(value);
    if (known) return known;
    const prefix = value.slice(0, Math.max(0, value.indexOf("_")));
    const kind = ID_PREFIX_KIND.get(prefix) ?? MORE_ID_KINDS[prefix] ?? "id";
    const counter = this.idFormat === placeholderId ? `kind ${kind}` : `prefix ${prefix}`;
    const n = (this.counters.get(counter) ?? 0) + 1;
    this.counters.set(counter, n);
    const p = this.idFormat({ prefix, kind, n });
    this.idNumbers.set(value, p);
    return p;
  }

  replacements(): Replacement[] {
    return [...this.byKey.values()];
  }
}

/** Everything the scrub removes, as literals and patterns. Exported for the residual check and the tests. */
export interface ScrubTerms {
  answers: { question: string; values: string[] }[];
  clientNames: string[];
  domains: string[];
  playId: string;
  people: string[];
  /**
   * Short brand names that are also everyday words ("Target" for Target Corp). Replaced where they are capitalised, and
   * never a leak: the draft's own headings may use the word.
   */
  wordNames?: string[];
}

/** What a company name or a client id ends with that people leave out when they say it. */
const COMPANY_WORDS = new Set(
  "inc incorporated corp corporation co company llc llp ltd limited plc gmbh ag sa sas sarl bv nv ab as oy pty pte srl spa kk group holdings holding partners international global technologies technology tech software systems solutions services labs lab studio studios agency digital media consulting industries enterprises ventures hq io ai app ops revops gtm marketing sales team workspace sandbox demo test us usa uk eu emea apac na".split(" "),
);

/** The short names behind full ones: "Acme Corporation" and `acme-corp` are both said "Acme". Only names not already in `names`. */
export function shortBrands(names: string[]): string[] {
  const known = new Set(names.map((n) => n.toLowerCase()));
  const out = new Map<string, string>();
  for (const name of names) {
    const words = name.split(/[\s,._-]+/).filter((w) => /[a-z0-9]/i.test(w));
    if (words.length > 1 && words[0]!.toLowerCase() === "the") words.shift();
    while (words.length > 1 && COMPANY_WORDS.has(words.at(-1)!.toLowerCase().replace(/[^a-z]/g, ""))) words.pop();
    // An id's dashes are a name's spaces, and either is written closed up.
    for (const brand of [words.join(" "), words.join("-"), words.join("")]) {
      const key = brand.toLowerCase();
      if (brand.length >= MIN_LITERAL && !known.has(key) && !out.has(key)) out.set(key, brand);
    }
  }
  return [...out.values()];
}

/** An answer and its comma/semicolon parts, without a trailing "(source)" note, longest first. */
export function answerValues(answer: string): string[] {
  const whole = answer.trim();
  const bare = whole.replace(/\s*\([^()]*\)\s*$/, "").trim();
  // The comma in "2,000" separates nothing.
  const parts = bare.split(/;|(?<!\d),|,(?!\d{3}(?!\d))/).map((s) => s.trim());
  return [...new Set([whole, bare, ...parts])].filter(Boolean).sort((a, b) => b.length - a.length);
}

/** The play files a draft is built from. */
const PLAY_SOURCES = ["breakdown.json", "plan.md", "build.md", "workflow.mmd", "contract.json", "questions.json", "spec.md"];

/** "jane.doe@x.com" → "Jane Doe"; null unless the local part is two or more alphabetic words (not "sales@" or "j@"). */
export function nameFromEmail(email: string): string | null {
  const parts = email.slice(0, email.indexOf("@")).split(/[._-]/);
  if (parts.length < 2 || !parts.every((x) => /^[A-Za-z]{2,}$/.test(x))) return null;
  return parts.map((x) => x[0]!.toUpperCase() + x.slice(1).toLowerCase()).join(" ");
}

export function scrubTerms(f: Factory, ref: PlayRef): ScrubTerms {
  const client = loadClient(f, ref.client);
  const q = loadQuestions(f, ref);
  const answers = (q?.questions ?? [])
    .filter((x) => (x.status === "answered" || x.status === "assumed") && x.answer)
    .map((x) => ({ question: x.id, values: answerValues(x.answer!) }));
  const people = new Set<string>();
  for (const gate of ["A", "B"] as const) {
    const by = loadApproval(f, ref, gate)?.by?.trim();
    if (by) people.add(by);
  }
  // A first.last address names a person: scrub the name wherever it is written out, too. The client's context is
  // read for addresses (never copied into the draft) so a contact it lists is scrubbed in the play's text.
  const dir = playDir(f, ref);
  const texts = [...PLAY_SOURCES.map((x) => readIf(join(dir, x))), loadPlay(f, ref).idea, readIf(join(clientDir(f, ref.client), "CLAUDE.md"))];
  for (const text of texts) for (const m of text.matchAll(EMAIL_RE)) {
    const name = nameFromEmail(m[0]);
    if (name) people.add(name);
  }
  // The client's reps, by the list a person confirmed: a plan may name one in its text.
  for (const r of loadReps(f, ref.client).reps) if (r.name) people.add(r.name);
  const clientNames = [...new Set([client.name, client.id, client.clayWorkspaceName].filter((x): x is string => !!x && x.trim().length >= MIN_LITERAL))];
  // "acme" of acme.example is the brand too.
  const site = client.domain?.replace(/^www\./, "").split(".")[0];
  const short = shortBrands([...clientNames, ...(site && site.length >= MIN_LITERAL ? [site] : [])]);
  if (site && site.length >= MIN_LITERAL && ![...clientNames, ...short].some((x) => x.toLowerCase() === site.toLowerCase())) short.push(site);
  const isWord = (name: string) => name.split(/[\s-]+/).every((w) => everydayWords().has(w.toLowerCase()));
  return {
    answers,
    clientNames: [...clientNames, ...short.filter((x) => !isWord(x))],
    wordNames: short.filter(isWord),
    domains: client.domain ? [client.domain] : [],
    playId: ref.id,
    people: [...people],
  };
}

/** What each literal kind becomes. `gw blueprint promote` uses these; the real-plan corpus swaps in its own. */
export const PROMOTE_PLACEHOLDERS: Record<"email" | "domain" | "play" | "client" | "person", string> = {
  email: "{{email}}",
  domain: "{{client domain}}",
  play: "{{play}}",
  client: "{{client}}",
  person: "{{person}}",
};

/** The scrub rules for `terms`, in the order they run. */
export function rulesFor(terms: ScrubTerms, placeholders: Record<"email" | "domain" | "play" | "client" | "person", string> = PROMOTE_PLACEHOLDERS): Rule[] {
  const longestFirst = <T extends { value: string }>(xs: T[]) => xs.sort((a, b) => b.value.length - a.value.length);
  const answerRules: Rule[] = longestFirst(
    terms.answers.flatMap((a) => a.values.filter((v) => v.length >= MIN_LITERAL).map((value) => ({ value, question: a.question }))),
  ).map(({ value, question }) => ({ kind: "answer", match: value, placeholder: () => `{{${question}}}`, suppliedBy: () => `intake question ${question}` }));
  const literal = (kind: ScrubKind, values: string[], placeholder: string, suppliedBy: string): Rule[] =>
    longestFirst(values.map((value) => ({ value }))).map(({ value }) => ({ kind, match: value, placeholder: () => placeholder, suppliedBy: () => suppliedBy }));
  return [
    // Emails first, so a domain or a name inside an address goes with the whole address.
    { kind: "email", match: EMAIL_RE, placeholder: () => placeholders.email, suppliedBy: () => "the client's context" },
    { kind: "id", match: ID_RE, placeholder: () => "{{id}}", suppliedBy: (v) => `the client's workspace, chosen at Plan (${ID_PREFIX_KIND.get(v.slice(0, v.indexOf("_"))) ?? "id"})` },
    ...answerRules,
    ...literal("domain", terms.domains, placeholders.domain, "the client's settings"),
    ...literal("play", [terms.playId], placeholders.play, "the new play's id"),
    ...literal("client", terms.clientNames, placeholders.client, "the client's settings"),
    ...literal("person", terms.people, placeholders.person, "the client's context"),
  ];
}

const patternRules = (kind: ScrubKind, res: RegExp[], placeholder: string, suppliedBy: string, keep?: Rule["keep"]): Rule[] =>
  res.map((match) => ({ kind, match, placeholder: () => placeholder, suppliedBy: () => suppliedBy, ...(keep ? { keep } : {}) }));

const isHelpPage = (link: string): boolean => HELP_PAGE.test(link) && !SECRETS.some((re) => link.search(re) >= 0);

/** What is private in any text, in the order the rules run: a link goes whole before the token or id inside it. */
const PRIVATE = {
  before: [
    ...patternRules("secret", [SECRET_LINK], "{{secret link}}", "a Clay connection, never the plan"),
    ...patternRules("link", LINKS, "{{link}}", "the client's context", isHelpPage),
    ...patternRules("secret", SECRETS, "{{secret}}", "a Clay connection, never the plan"),
  ],
  numbers: [
    ...MORE_IDS.map((match): Rule => ({ kind: "id", match, placeholder: () => "{{id}}", suppliedBy: (v) => `the client's workspace, chosen at Plan (${MORE_ID_KINDS[v.slice(0, Math.max(0, v.indexOf("_")))] ?? "id"})` })),
    ...patternRules("phone", PHONES, "{{phone}}", "the client's context"),
  ],
  // After the client's own domain, which has its own placeholder.
  after: patternRules("domain", [BARE_DOMAIN], "{{company domain}}", "the client's context", (d) => TOOL_DOMAIN.test(d)),
};

/** "target" → a regex for "Target", never "target". */
const capitalisedRe = (name: string): RegExp =>
  new RegExp(`(?<![A-Za-z0-9])${name.split(/([\s-]+)/).map((w) => escapeRe(w.charAt(0).toUpperCase() + w.slice(1))).join("").replace(/\s+/g, "\\s+")}(?![A-Za-z0-9])`, "g");

/** What the scrub may stand next to in an identifier: a word character, or what an earlier rule replaced. */
const ID_CHAR = "[\\w\u{F0000}-\u{FFFFD}]";
/** `$.result.industry`, `$.rows[0].id`, and the inside of a `{{node.result.industry}}` the play wrote. */
const PATH_RE = new RegExp(`\\$(?:\\.(?:${ID_CHAR}|-)+|\\[[^\\]\\n]*\\])+|\\{\\{[^{}\\n]*\\}\\}`, "gu");
/** `result.industry` and `industry_code`: words joined by a dot or an underscore. */
const JOINED_RE = new RegExp(`${ID_CHAR}+(?:\\[\\d*\\]|[.-](?=${ID_CHAR})${ID_CHAR}+)*`, "gu");
const MERMAID_RE = /^[ \t]*```mermaid[^\n]*\n[\s\S]*?(?:^[ \t]*```|(?![\s\S]))/gm;
/** Text a person reads in a Mermaid graph: quoted, between a node's brackets or an edge's bars, or a comment. */
const MERMAID_TEXT = /%%[^\n]*|"[^"]*"|\|(?:"[^"]*"|[^|"\n])*\||\[(?:"[^"]*"|[^\]"\n])*\]|\((?:"[^"]*"|[^)"\n])*\)|\{(?:"[^"]*"|[^}"\n])*\}/g;

const spansOf = (text: string, re: RegExp): Span[] => [...text.matchAll(re)].map((m) => ({ start: m.index, end: m.index + m[0].length, whole: true }));

/** Field paths, and everything in a Mermaid graph that isn't text to read: node ids, arrows, keywords. */
function identifiers(text: string): Span[] {
  const graph = [...text.matchAll(MERMAID_RE)].flatMap((block) => {
    const out: Span[] = [];
    let start = block.index;
    for (const m of block[0].matchAll(MERMAID_TEXT)) {
      out.push({ start, end: block.index + m.index });
      start = block.index + m.index + m[0].length;
    }
    return [...out, { start, end: block.index + block[0].length }];
  });
  return [...spansOf(text, PATH_RE), ...graph];
}

/** An answer is prose, so it is never a segment of a dotted or snake_case name either. */
const answerIdentifiers = (text: string): Span[] => [...identifiers(text), ...spansOf(text, JOINED_RE).filter((x) => /[._]/.test(text.slice(x.start, x.end)))];

/** A play called `look` or `closed-won`: its id is also what people write, so only its use as an id is the client's. */
const isWordyId = (id: string): boolean => id.length < MIN_LITERAL || id.split("-").every((w) => /^[a-z]+$/.test(w) && isKnownWord(w));

/**
 * A wordy play id where it is used as an id: `acme/look`, `[GREENWARE] look: Status`, play `look`, and as a segment of a
 * key (`audience.held.look-no-ae`). Ids are lowercase, so "Look up" and a `LOOK` node never match.
 */
function playIdRe(terms: ScrubTerms): RegExp {
  const id = escapeRe(terms.playId);
  const refs = ["plays", ...terms.clientNames, ...terms.clientNames.map((x) => x.toLowerCase())].map(escapeRe).join("|");
  const joiner = "(?:a|an|and|as|at|by|for|in|is|of|on|or|out|the|to|up|with)-";
  // The id is looked for first, and what is read around it is bounded: a very long dashed text stays quick.
  return new RegExp(
    `(?=${id})(?:${[
      `(?<=(?:(?<![A-Za-z0-9])(?:${refs})|\\})/)${id}(?![A-Za-z0-9])`,
      `(?<=\\[GREENWARE\\]\\s?)${id}(?=\\s*(?:[:"'\`\\])|,;]|$)|-[a-z0-9])`,
      `(?<=\\b[Pp]lays?(?: id)?["'\`]?\\s*[:=]?\\s*["'\`])${id}(?=["'\`])`,
      `(?<=\\baudience\\.[a-z]+\\.(?:[a-z0-9-]{0,80}-)?)${id}(?![A-Za-z0-9_])`,
      // Another key of words and dots, or a whole code span, when a dash joins the id to the rest: `result.look` is a field.
      `(?<=[a-z0-9_]\\.(?:[a-z0-9-]{0,80}-)?)${id}(?=-[a-z0-9])|(?<=[a-z0-9_]\\.(?:[a-z0-9-]{0,80}-))${id}(?![A-Za-z0-9_])`,
      `(?<=\`(?:[a-z0-9]{1,40}-){0,6})${id}(?=(?:-[a-z0-9]{1,40}){1,6}\`)|(?<=\`(?:[a-z0-9]{1,40}-){1,6})${id}(?=\`)`,
      `(?<![\\w.$-])${id}(?=-(?!${joiner})[a-z0-9]+-(?!${joiner})[a-z0-9])`,
    ].join("|")})`,
    "gm",
  );
}

/**
 * An answer (or a part of one) no rule can replace without breaking text that has nothing to do with it: up to three
 * everyday words ("weekly", "account owner"), a label (`field_service`) or a short number ("100"). A longer phrase
 * matches only where it is quoted, and capitals past the first word ("Mark Price") read as a name: both are replaced.
 */
function isEveryday(value: string): boolean {
  if (/^[$€£]?\d{1,4}%?$/.test(value) || /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(value)) return true;
  const words = value.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (!words.length || words.length > 3 || /[^\p{L}\p{N}\s_'’&/+.-]/u.test(value)) return false;
  return words.every((w) => /^\p{L}/u.test(w) && inVocabulary(w)) && !words.slice(1).some((w) => /^\p{Lu}\p{Ll}/u.test(w));
}

/** `terms` without what promote doesn't look for as a literal: everyday answers, and a wordy play id. */
function literalTerms(terms: ScrubTerms): ScrubTerms & { wordyPlay: RegExp | null } {
  const wordy = terms.playId !== "" && isWordyId(terms.playId);
  return { ...terms, answers: terms.answers.map((a) => ({ ...a, values: a.values.filter((v) => !isEveryday(v)) })), wordyPlay: wordy ? playIdRe(terms) : null };
}

/** `gw blueprint promote`'s rules: the client's own values (`rulesFor`) and everything private in any text. */
export function draftRules(terms: ScrubTerms): Rule[] {
  const { wordyPlay, ...literals } = literalTerms(terms);
  const [email, id, ...all] = rulesFor(literals) as [Rule, Rule, ...Rule[]];
  const own = all.map((r) => (r.kind === "play" && wordyPlay ? { ...r, match: wordyPlay } : r));
  const shaped = [...PRIVATE.before, email, id, ...PRIVATE.numbers].map((r) => r.match as RegExp);
  // An answer holding an address or an id ("Post to https://… when signed") goes first and whole: once that part was
  // replaced, the rest of the answer would match nothing. One that is only an address keeps the address's placeholder.
  const holdsOne = (answer: string) => shaped.some((re) => [...answer.matchAll(re)].some((m) => m[0].length < answer.length));
  const isWhole = (r: Rule) => r.kind === "answer" && typeof r.match === "string" && holdsOne(r.match);
  const words = patternRules("client", (terms.wordNames ?? []).map(capitalisedRe), PROMOTE_PLACEHOLDERS.client, "the client's settings");
  return [...own.filter(isWhole), ...PRIVATE.before, email, id, ...PRIVATE.numbers, ...own.filter((r) => !isWhole(r)), ...words, ...PRIVATE.after].map((r) => ({
    ...r,
    identifiers: r.kind === "answer" ? answerIdentifiers : identifiers,
  }));
}

const lineOf = (text: string, index: number): number => text.slice(0, index).split("\n").length;

/** Each private value in `text` as a leak, one per value: what one rule finds, the next ones don't look at. */
function privateLeaks(text: string, rules: Rule[]): string[] {
  const found = new Set<string>();
  let rest = text;
  for (const rule of rules) {
    rest = rest.replace(rule.match as RegExp, (value: string, ...args: unknown[]) => {
      const at = args.find((x): x is number => typeof x === "number")!;
      const shown = printable(rule.kind, value);
      // A masked value can't be searched for afterwards, so its line is named here.
      if (!rule.keep?.(value)) found.add(shown === value ? `${rule.kind} ${value}` : `${rule.kind} ${shown} on line ${lineOf(text, at)}`);
      return value.replace(/[^\n]/g, "\u0000"); // the same length, so later positions still hold
    });
  }
  return [...found];
}

/**
 * What the residual check still finds in `text`: tokens, ids, emails, and every scrubbed literal (answers too short to
 * replace are excluded; the draft lists those for a person to check). Empty when the text is clean.
 */
export function findLeaks(text: string, terms: ScrubTerms): string[] {
  const found = new Set<string>(privateLeaks(text, PRIVATE.before.filter((r) => r.kind === "secret")));
  for (const m of text.matchAll(ID_RE)) found.add(`id ${m[0]}`);
  for (const m of text.matchAll(EMAIL_RE)) found.add(`email ${m[0]}`);
  const literals: [string, string[]][] = [
    ["answer", terms.answers.flatMap((a) => a.values.filter((v) => v.length >= MIN_LITERAL))],
    ["client", terms.clientNames],
    ["domain", terms.domains],
    ["play", [terms.playId]],
    ["person", terms.people],
  ];
  for (const [kind, values] of literals)
    for (const v of values) {
      const at = literalRe(v).exec(text)?.index;
      if (at === undefined) continue;
      const shown = printable("answer", v);
      found.add(shown === v ? `${kind} "${v}"` : `${kind} "${shown}" on line ${lineOf(text, at)}`);
    }
  return [...found].sort();
}

const NO_TERMS: ScrubTerms = { answers: [], clientNames: [], domains: [], playId: "", people: [] };

/**
 * What a blueprint draft may not hold: `findLeaks`, plus links, phone numbers, company domains and every other id. The
 * placeholders promote writes are blanked first, so an answer of "email" isn't found inside `{{email}}`. Without
 * `terms` it checks for what is private in any text.
 */
export function draftLeaks(markdown: string, terms: ScrubTerms = NO_TERMS): string[] {
  const own = new Set(terms.answers.map((a) => a.question));
  const text = markdown.replace(/\{\{([^{}\n]*)\}\}/g, (all: string, name: string) => (own.has(name) || PLACEHOLDER.test(name) ? "{".repeat(all.length) : all));
  const [email, id] = rulesFor(NO_TERMS) as [Rule, Rule];
  const { wordyPlay, ...replaced } = literalTerms(terms);
  const literals = terms === NO_TERMS ? [] : findLeaks(text, replaced).filter((l) => !l.startsWith("secret ") && !(wordyPlay && l.startsWith("play ")));
  for (const m of wordyPlay ? text.matchAll(wordyPlay) : []) literals.push(`play "${m[0]}" on line ${lineOf(text, m.index)}`);
  return [...new Set([...literals, ...privateLeaks(text, [...PRIVATE.before, email, id, ...PRIVATE.numbers, ...PRIVATE.after])])].sort();
}
const PLACEHOLDER = /^(?:email|client|client domain|company domain|play|person|secret|secret link|link|phone|(?:[a-z]+ )*id \d+|fill in: .*)$/;

/** The lines of `markdown` a leak is on, so a person can go to it. */
export function leakLines(markdown: string, leak: string): number[] {
  const own = / on line (\d+)$/.exec(leak);
  if (own) return [Number(own[1])];
  const value = leak.replace(/^\w+ /, "").replace(/^"([\s\S]*)"$/, "$1");
  return [...new Set([...markdown.matchAll(literalRe(value))].map((m) => lineOf(markdown, m.index)))];
}

/** A leak with its lines: `client "acme" on line 12`. */
export function describeLeak(markdown: string, leak: string): string {
  const lines = / on line \d+$/.test(leak) ? [] : leakLines(markdown, leak);
  return lines.length ? `${leak} on ${onLines(lines)}` : leak;
}

const onLines = (lines: number[]): string => `line${lines.length === 1 ? "" : "s"} ${lines.join(", ")}`;

/** `200–2,000 (lines 20, 31), Canada (line 31)`: a value on many lines shows its first six. */
export function describeChoices(c: AnswerChoices): string {
  const some = (lines: number[]) => (lines.length > 7 ? `${onLines(lines.slice(0, 6))} and ${lines.length - 6} more` : onLines(lines));
  return c.values.map((v) => `${v.value} (${some(v.lines)})`).join(", ");
}

export interface LeftoverName {
  name: string;
  /** Lines of the draft, from 1. */
  lines: number[];
}

/** Tools and products a plan names. Lowercase; a name of several words is listed by each word. */
const TOOL_WORDS = new Set(
  "clay claygent claygents sculptor greenware herdr hubspot salesforce slack linkedin gmail google microsoft teams outlook excel sheets zapier make n8n segment snowflake bigquery databricks postgres airtable notion asana jira linear zendesk intercom typeform calendly chili piper stripe apollo zoominfo clearbit cognism lusha prospeo findymail hunter dropcontact datagma leadmagic icypeas wiza rocketreach contactout smartlead instantly outreach salesloft amplemarket lemlist heyreach gong chorus clari attio pipedrive zoho dynamics marketo pardot iterable braze customer.io mixpanel amplitude posthog heap g2 capterra crunchbase pitchbook builtwith similarweb semrush ahrefs trigify warmly rb2b koala bombora 6sense demandbase openai anthropic claude gpt chatgpt gemini perplexity meta facebook instagram twitter youtube tiktok reddit github gitlab python javascript typescript mermaid january february march july september october november december monday tuesday wednesday thursday friday saturday sunday english america american europe european usa emea apac".split(" "),
);
/** Everyday words the shipped texts happen not to use in lowercase. */
const MORE_WORDS =
  "clarify decompose deviation geography geographies justification unlike alternatively region director president manager representative defer restrict preferred series loser losers used please thanks note notes todo owner approved rejected yes no monday today tomorrow yesterday";

let everyday: Set<string> | null = null;
let shippedMarks: Set<string> | null = null;
/** The lowercase words of the shipped blueprints and knowledge: a word they use is GTM or Clay vocabulary, not somebody's name. */
function everydayWords(): Set<string> {
  if (everyday) return everyday;
  const read = (dir: string) => (existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).filter((p) => p.endsWith(".md")).map((p) => readFileSync(join(dir, p), "utf8")).join("\n") : "");
  const blueprints = read(PACKAGE_BLUEPRINTS_DIR);
  // Not the words of a link: a profile's address holds a person's name in lowercase.
  const text = `${blueprints}\n${read(join(PACKAGE_ROOT, "knowledge", "synthesis"))}`.replace(/\S*(?::\/\/|www\.|@)\S*/g, " ");
  const words = text.matchAll(/(?<![\p{L}\p{N}_])\p{Ll}\p{L}*/gu);
  everyday = new Set([...MORE_WORDS.split(" "), ...[...words].map((m) => m[0])]);
  everyday.delete("acme"); // the knowledge's example client
  // Acronyms and node or signal names written in the blueprints: ICP, B2B, JobChange.
  shippedMarks = new Set([...blueprints.matchAll(/(?<![\p{L}\p{N}_])\p{Lu}[\p{L}\p{N}]*[\p{Lu}\p{N}][\p{L}\p{N}]*/gu)].map((m) => m[0]));
  return everyday;
}

function isKnownWord(word: string): boolean {
  return word.length <= 2 || /^\p{Lu}{1,3}\d+$/u.test(word) || inVocabulary(word); // OR, A1, F08: a node or assertion label
}

function inVocabulary(word: string): boolean {
  const words = everydayWords();
  if (shippedMarks!.has(word) || shippedMarks!.has(word.replace(/s$/, ""))) return true;
  const w = word.toLowerCase();
  const stems = [w, w.replace(/s$/, ""), w.replace(/e[sd]$/, ""), w.replace(/[sd]$/, ""), w.replace(/ing$/, ""), w.replace(/ing$/, "e"), w.replace(/ly$/, "")];
  return stems.some((x) => words.has(x) || TOOL_WORDS.has(x));
}

const NAME_WORD = "\\p{Lu}[\\p{L}\\p{N}]*(?:(?:-|&|['’](?!s\\b))[\\p{L}\\p{N}]+)*";
const NAME_RE = new RegExp(`(?<![\\p{L}\\p{N}_])${NAME_WORD}(?: (?:(?:of|de|del|da|di|la|van|von|der|bin|&) )?${NAME_WORD})*(?![\\p{L}\\p{N}_])`, "gu");

/**
 * Capitalised words in `text` that may be a customer's or a person's name, with their lines. Everyday, Clay and tool
 * words are left out, so a name made only of those ("Target", "Mark") isn't listed: the person still reads the draft.
 */
export function leftoverNames(text: string): LeftoverName[] {
  const found = new Map<string, LeftoverName>();
  for (const [i, line] of text.split("\n").entries()) {
    // A placeholder or a public link ends a name and is never part of one.
    const bare = line.replace(/\{\{[^{}]*\}\}|https?:\/\/[^\s)>]+/g, "·");
    for (const m of bare.matchAll(NAME_RE)) {
      const words = m[0].split(" ");
      const starts = /(?:^|[.!?:;|>\])*"“-])\s*$/.test(bare.slice(0, m.index));
      const known = (w: string) => w === "&" || !/^\p{Lu}/u.test(w) || w.split(/[-&]/).every(isKnownWord);
      if (words.every(known)) continue;
      // The capital that opens a sentence belongs to no name: "Ask Priya Raman".
      while (starts && known(words[0]!)) words.shift();
      const name = words.join(" ");
      const entry = found.get(name.toLowerCase()) ?? { name, lines: [] };
      if (!entry.lines.includes(i + 1)) entry.lines.push(i + 1);
      found.set(name.toLowerCase(), entry);
    }
  }
  return [...found.values()];
}

/** The body of a `## Heading` section (up to the next `## `), or "" when absent. */
function section(md: string, heading: string): string {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading || l.startsWith(`${heading} `));
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
}

/** A `## ` heading's name for matching: without the `## `, a trailing "(…)" note and case. */
function headingKey(heading: string): string {
  return heading.slice(3).replace(/\s*\([^()]*\)\s*$/, "").trim().toLowerCase();
}

/** A markdown file's `## ` sections, each from its heading line up to the next `## ` (or the end), in order. */
function sections(md: string): { heading: string; text: string }[] {
  const out: { heading: string; text: string }[] = [];
  for (const line of md.split("\n")) {
    if (line.startsWith("## ")) out.push({ heading: line.trim(), text: line });
    else if (out.length) out[out.length - 1]!.text += `\n${line}`;
  }
  return out.map((x) => ({ heading: x.heading, text: x.text.trimEnd() }));
}

function readIf(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/**
 * Why a play can't be promoted, or null when it can: it must be a workflow play whose Gate B approval is current
 * (approved, and the verified artifacts unchanged since).
 */
export function promoteRefusal(f: Factory, ref: PlayRef): string | null {
  const play = loadPlay(f, ref);
  const where = `it is at ${play.stage} (${play.status})`;
  if (play.deliverable !== "workflow") return `${refString(ref)} builds a ${play.deliverable ?? "deliverable not decided yet"}, not a workflow; only workflow plays become blueprints.`;
  const a = loadApproval(f, ref, "B");
  if (!a) return `${refString(ref)} hasn't passed Gate B; ${where}. Promote a play after Gate B is approved.`;
  if (a.decision !== "approved") return `${refString(ref)} was rejected at Gate B; ${where}. Promote a play after Gate B is approved.`;
  if (!currentApproval(f, ref, "B")) return `${refString(ref)}'s Gate B approval no longer covers its verified artifacts (they changed after approval); ${where}.`;
  return null;
}

const ID_FORMAT = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Draft a blueprint from a play that passed Gate B. Reads the play; writes nothing.
 * `as`: the id for a new blueprint. Without it the draft revises the blueprint the play used.
 */
export function draftBlueprint(f: Factory, ref: PlayRef, opts: { as?: string } = {}): Draft {
  const refusal = promoteRefusal(f, ref);
  if (refusal) throw new FactoryError(refusal);
  const play = loadPlay(f, ref);
  if (opts.as !== undefined && !ID_FORMAT.test(opts.as)) throw new FactoryError(`blueprint ids are lowercase letters, digits and dashes; got "${opts.as}"`);
  const id = opts.as ?? play.blueprint;
  if (!id) throw new FactoryError(`${refString(ref)} didn't use a blueprint, so there is nothing to revise; name a new one with --as <id>.`);
  const base = resolveBlueprints(f.root).find((b) => b.id === (opts.as ?? play.blueprint));
  const revises = base ? base.id : null;

  const dir = playDir(f, ref);
  const breakdown = Breakdown.safeParse(JSON.parse(readIf(join(dir, "breakdown.json")) || "null"));
  if (!breakdown.success) throw new FactoryError(`${refString(ref)} has no readable breakdown.json`);
  const b = breakdown.data;
  const contract = Contract.safeParse(JSON.parse(readIf(join(dir, "contract.json")) || "null"));
  const plan = readIf(join(dir, "plan.md"));
  const build = readIf(join(dir, "build.md"));
  const graph = readIf(join(dir, "workflow.mmd")).trim();
  const questions = loadQuestions(f, ref)?.questions ?? [];

  const terms = scrubTerms(f, ref);
  const s = new Scrubber(draftRules(terms));
  const baseMd = base ? readFileSync(join(base.dir, "blueprint.md"), "utf8") : "";
  const baseLine = (label: string) => baseMd.split("\n").find((l) => l.startsWith(`**${label}:**`))?.slice(label.length + 5).trim() ?? "";
  const fill = (what: string) => `{{fill in: ${what}}}`;
  const orFill = (text: string, what: string) => (text.trim() ? text.trim() : fill(what));

  const title = base ? base.title : s.scrub(b.job, "breakdown.json");
  const lines: string[] = [
    `# Blueprint: ${title} (\`${id}\`)`,
    "",
    `> Draft by \`gw blueprint promote\` from a play that passed Gate B${revises ? `, revising \`${revises}\`` : ""}. Client specifics are replaced with \`{{placeholders}}\`; ${REPORT_FILE} lists them. Review every line, then rename this file to blueprint.md. Keep the "Examples only" line until none of the play's own numbers, places, labels or schedules are left.`,
    "",
    EXAMPLES_LINE,
    "",
    `**Job:** ${s.scrub(b.job, "breakdown.json")}`,
    "",
    `**Matches ideas like:** "${s.scrub(play.idea, "idea.md")}"${baseLine("Matches ideas like") ? `, ${baseLine("Matches ideas like")}` : ""}`,
    "",
    `**Not this blueprint:** ${baseLine("Not this blueprint") || fill("ideas this blueprint should not match, and the blueprint that fits them")}`,
    "",
    "## Trigger and source",
    `- Trigger: ${s.scrub(b.trigger, "breakdown.json")}`,
    ...b.destinations.map((d) => `- Destination: ${s.scrub(d, "breakdown.json")}`),
    `- No-Audiences path: ${fill("the source when the client has no Audiences, or none and why")}`,
    ...(section(plan, "## Audiences") ? ["", s.scrub(section(plan, "## Audiences"), "plan.md")] : []),
    "",
    "## Node graph (reference)",
    orFill(s.scrub(section(plan, "## Primitives"), "plan.md"), "the nodes in order"),
    ...(graph ? ["", s.scrub(`\`\`\`mermaid\n${graph}\n\`\`\``, "workflow.mmd")] : []),
    "",
    "## Intake questions (Clarify asks only what the client context can't answer)",
    ...(questions.length
      ? questions.map((x, i) => `${i + 1}. ${s.scrub(x.question, "questions.json")} (supplies \`{{${x.id}}}\`)`)
      : ["1. " + fill("the questions Clarify asks")]),
    "",
    "## Gates",
    orFill(s.scrub(section(plan, "## Gates"), "plan.md"), "what must happen before what"),
    "",
    "## Cost levers",
    ...(section(plan, "## Cost estimate") ? [`The source play's estimate (rewrite as levers: what to cap, defer or filter first):`, "", s.scrub(section(plan, "## Cost estimate"), "plan.md")] : [fill("how to keep the credits down")]),
    "",
    "## Contract (starting assertions)",
    ...(contract.success && contract.data.assertions.length
      ? contract.data.assertions.map((a) => {
          const threshold = a.threshold ? ` Threshold: ${s.scrub(a.threshold, "contract.json")}.` : "";
          return `- **${a.id} (${a.kind}):** ${s.scrub(a.statement, "contract.json")}.${threshold} Evidence: ${s.scrub(a.evidence, "contract.json")}.`;
        })
      : [`- **A1 (deterministic):** ${fill("the first assertion")}`]),
    "",
    "## Reusable functions",
    orFill(s.scrub(section(plan, "## Function reuse"), "plan.md"), "functions this blueprint reuses, or none"),
    "",
    "## Deviations in the source play",
    orFill([s.scrub(section(plan, "## Blueprint"), "plan.md"), s.scrub(section(build, "## Deviations from plan"), "build.md")].filter((x) => x.trim()).join("\n\n"), "none declared"),
    "",
  ];
  // A factory blueprint holds the team's own edits; a section the play's plan doesn't produce (a house rule, say)
  // goes into the draft as written, so renaming the draft doesn't delete it. A shipped blueprint is left as before.
  const produced = new Set(lines.filter((l) => l.startsWith("## ")).map(headingKey));
  const carried = base?.source === "factory" ? sections(baseMd).filter((x) => !produced.has(headingKey(x.heading))) : [];
  const generated = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  const markdown = carried.length ? `${generated.trimEnd()}\n\n${carried.map((x) => x.text).join("\n\n")}\n` : generated;
  const target = join(factoryBlueprintsDir(f.root), id);
  // What came word for word from a shipped blueprint is public already, whatever this client is called; so are promote's own lines.
  const shipped = [lines[2]!, EXAMPLES_LINE, ...(base?.source === "package" ? [base.title, baseLine("Matches ideas like"), baseLine("Not this blueprint")].filter(Boolean) : [])];
  const checked = shipped.reduce((text, public_) => text.replaceAll(public_, " ".repeat(public_.length)), markdown);
  // Headings and placeholders are promote's words, not the play's.
  const written = checked.replace(/^## .*$|\{\{[^{}\n]*\}\}/gm, (x) => " ".repeat(x.length));
  const choices = answerChoices(written, terms.answers.map((a) => ({ question: a.question, text: a.values[0] ?? "", everyday: a.values.filter((v) => v.length >= MIN_LITERAL && isEveryday(v)) })));
  const shown = (question: string, value: string) => choices.some((c) => c.question === question && c.values.some((v) => v.value === value));
  return {
    id,
    revises,
    path: join(target, DRAFT_FILE),
    reportPath: join(target, REPORT_FILE),
    markdown,
    replacements: s.replacements(),
    unscrubbed: terms.answers.flatMap((a) => a.values.filter((v) => v.length < MIN_LITERAL).map((value) => ({ question: a.question, value }))).filter((u) => !shown(u.question, u.value)),
    leaks: draftLeaks(checked, terms),
    names: leftoverNames(checked).filter((n) => !isPlace(n.name) || !terms.answers.some((a) => shown(a.question, n.name))),
    choices,
    kept: carried.map((x) => x.heading),
  };
}

/** The report as saved next to the draft: what was replaced and where it comes from, without the original values. */
export function savedReport(d: Draft): string {
  const rows = d.replacements.map((r) => `| ${r.kind} | \`${r.placeholder}\` | ${r.suppliedBy} | ${r.count} | ${r.sources.join(", ")} |`);
  return [
    `# Scrub report: \`${d.id}\``,
    "",
    "The client's ids, names, addresses, secrets and answers in the source play were replaced with placeholders. What was replaced is not kept here.",
    "",
    "| Kind | Placeholder | Supplied by | Times | Found in |",
    "|---|---|---|---|---|",
    ...(rows.length ? rows : ["| (none) | | | | |"]),
    "",
    ...(d.unscrubbed.length ? [`Answers too short to replace safely (check by hand): ${d.unscrubbed.map((u) => u.question).join(", ")}.`, ""] : []),
    ...(d.choices.length
      ? ["Still in the draft from each answer (check by hand: keep what suits every client, replace the rest):", "", ...d.choices.map((c) => `- ${c.question}: ${describeChoices(c)}`), ""]
      : []),
    ...(d.names.length
      ? ["Capitalised names left in the draft (check by hand: replace any that is a customer, a person or a company; then delete this file):", "", ...d.names.map((n) => `- ${n.name}: ${onLines(n.lines)}`), ""]
      : []),
    ...(d.kept.length
      ? [`Kept from the current blueprint.md (the play's plan doesn't produce these sections; copied into the draft unchanged, at the end):`, "", ...d.kept.map((h) => `- ${h}`), ""]
      : []),
  ].join("\n");
}

/**
 * Save a draft to `<factory>/blueprints/<id>/`. The CLI calls this only with `--accept` at a terminal.
 * Refuses when the residual check found anything, or when a draft is already waiting there.
 */
export function saveDraft(d: Draft): { draft: string; report: string } {
  if (d.leaks.length) throw new FactoryError(`Not saved: the draft still has client specifics (${d.leaks.map((l) => describeLeak(d.markdown, l)).join("; ")}). Nothing was written.`);
  if (existsSync(d.path)) throw new FactoryError(`Not saved: a draft is already waiting at ${d.path}. Review it (rename it to blueprint.md) or delete it, then promote again.`);
  mkdirSync(join(d.path, ".."), { recursive: true });
  writeAtomic(d.path, d.markdown);
  writeAtomic(d.reportPath, savedReport(d));
  return { draft: d.path, report: d.reportPath };
}
