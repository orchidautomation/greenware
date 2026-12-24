/**
 * Passwords and keys pasted into a play's text (ORCHID-757). An idea, an answer or a gate comment is written to the
 * play's folder, goes into every stage's prompt, and is often committed to git, so gw refuses one that holds a secret
 * before anything is written. The refusal names the kind of secret and never repeats it.
 *
 * Two kinds of rule. A key's own shape (`sk-ant-…`, `AKIA…`) is enough by itself: nothing a person writes about a
 * play looks like that. Words such as "password" or "bearer" are ordinary in a GTM idea ("password reset emails",
 * "token-based pricing"), so those rules also need a value after them that reads like a secret and not like a sentence.
 *
 * Every quantifier that a paste can restart at each character is bounded, so the time grows with the length of the
 * text and no faster, and a rule runs only when the text holds one of its cues.
 */
import { FactoryError } from "./fsutil.ts";

/** Not inside a longer word: `risk-…` never reads as `sk-…`. */
const START = "(?<![A-Za-z0-9])";

/**
 * Keys recognised by shape alone, each with how the refusal names it. The cues are what a text has to contain, in
 * lower case, before the pattern is worth running: looking for a fixed string is far cheaper than a pass with a regex.
 */
const SHAPES: readonly [cues: readonly string[], shape: RegExp, kind: string][] = [
  [["private key"], /-----BEGIN (?:[A-Z0-9]{1,20} ){0,4}PRIVATE KEY(?: BLOCK)?-----/, "a private key"],
  [["sk-ant-"], new RegExp(`${START}sk-ant-[A-Za-z0-9_-]{16,}`), "an Anthropic API key"],
  [["sk-"], new RegExp(`${START}sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}`), "an OpenAI API key"],
  [["sk-"], new RegExp(`${START}sk-(?=[A-Za-z]{0,60}[0-9])[A-Za-z0-9]{32,}`), "an OpenAI API key"],
  [["akia", "asia"], new RegExp(`${START}(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])`), "an AWS access key"],
  [["aws"], /aws_?secret_?(?:access_?)?key["']?\s{0,3}[:=]\s{0,3}["']?[A-Za-z0-9/+]{40}/i, "an AWS secret key"],
  [["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"], new RegExp(`${START}(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})`), "a GitHub token"],
  [["xox", "xapp-"], new RegExp(`${START}(?:xox[a-z]-|xapp-)[A-Za-z0-9-]{10,}`), "a Slack token"],
  [["hooks.slack.com"], /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+/, "a Slack webhook URL"],
  [["aiza"], new RegExp(`${START}AIza[A-Za-z0-9_-]{35}`), "a Google API key"],
  [["gocspx-", "ya29."], new RegExp(`${START}(?:GOCSPX-[A-Za-z0-9_-]{20,}|ya29\\.[A-Za-z0-9_-]{20,})`), "a Google credential"],
  [["sk_", "rk_", "whsec_"], new RegExp(`${START}(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9+/=]{20,})`), "a Stripe key"],
  // The CRM most plays read: a private app token is what a client pastes when asked "how do we connect HubSpot?".
  [["pat-"], new RegExp(`${START}pat-[a-z]{2,4}[0-9]?-[0-9a-f]{8}-[0-9a-f]{4}-`), "a HubSpot access token"],
  // Sales tools and the services around them. Apollo, Clay, Instantly, Smartlead, HeyReach, Outreach and ZoomInfo
  // document no fixed prefix, so their keys are caught by the words beside them.
  [["sg."], new RegExp(`${START}SG\\.[A-Za-z0-9_-]{20,24}\\.[A-Za-z0-9_-]{39,50}`), "a SendGrid API key"],
  [["key-"], new RegExp(`${START}key-[a-z0-9]{32}(?![A-Za-z0-9])`), "a Mailgun API key"],
  [["ak_"], new RegExp(`${START}(?:v2_)?ak_(?:[A-Za-z0-9]{1,40}_)?[0-9a-f]{64}`), "a Salesloft API key"],
  [["sk_"], new RegExp(`${START}sk_[0-9a-f]{32}(?![A-Za-z0-9])`), "a Clearbit API key"],
  [["glpat-"], new RegExp(`${START}glpat-[A-Za-z0-9_-]{20,}`), "a GitLab token"],
  [["npm_"], new RegExp(`${START}npm_[A-Za-z0-9]{36}`), "an npm token"],
  [["eyj"], new RegExp(`${START}eyJ[A-Za-z0-9_-]{8,4000}\\.[A-Za-z0-9_-]{8,8000}\\.[A-Za-z0-9_-]{8,}`), "a sign-in token (JWT)"],
];

/** `scheme://user:password@host`; the userinfo stops at the first slash, so a port or an @handle in a path is not one. */
const URL_LOGIN = /(?<![A-Za-z0-9])[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/?#:@]{0,200}:([^\s/?#@]{1,400})@[^\s/?#@]/gi;

const BEARER = /(?<![A-Za-z0-9])bearer[ \t]{1,3}([A-Za-z0-9._~+/=-]{16,})/gi;

/** Emphasis in pasted notes: `**API Key:** …`. */
const STARS = "[*_]{0,3}";
/** "is", ":" or "=", then the value: on the same line or the next, maybe quoted. */
const GIVES = `${STARS}["']?(?:[ \\t]{1,3}(?:is|was)(?:[ \\t]{0,3}:)?[ \\t]{1,3}|[ \\t]{0,3}[:=][ \\t]{0,3})${STARS}(?:\\s{1,8})?["'“‘\`]?`;
/** Or only a space, a dash, an arrow or a new line: `api key 9f8b…`. */
const BESIDE = `${STARS}(?:[ \\t]{1,3}(?:[–—→>-]{1,2}[ \\t]{1,3})?|[ \\t]{0,3}\\r?\\n[ \\t]{0,8})["'“‘\`]?`;
const FOR = "(?:[ \\t]{1,3}(?:for|to|on|of|from)[ \\t][^\\n.:;=]{1,40}?)?";
const VALUE = "([^\\s\"'”’`,;&]{12,400})";

/** `api key: …`, `HUBSPOT_API_KEY=…`, `client secret is …`, `security token …`. */
const NAMED_KEY =
  /(?:api|access|secret|auth|private|security)[ _-]?(?:key|token)|(?:client|app|api|shared|webhook)[ _-]?secret|refresh[ _-]?token/.source;
const NAMED_KEY_VALUES = [new RegExp(`(?:${NAMED_KEY})${FOR}${GIVES}${VALUE}`, "gi"), new RegExp(`(?:${NAMED_KEY})${BESIDE}${VALUE}`, "gi"), new RegExp(`(?:${NAMED_KEY})[ \\t]{1,3}for[ \\t]{1,3}[^\\s.:;=]{1,30}${BESIDE}${VALUE}`, "gi")];

/**
 * A bare "key" or "token" also names record ids, pricing and "the key accounts", so it needs a long generated value.
 * Not a link's own `?token=…`, which is how unsubscribe links and shared files look.
 */
const BARE_KEY = "(?<![A-Za-z0-9?&])(?:key|token)";
const BARE_KEY_VALUES = [new RegExp(`${BARE_KEY}(?![^\\n:=]{0,40}\\b(?:commit|sha|hash)\\b)${FOR}${GIVES}${VALUE}`, "gi"), new RegExp(`${BARE_KEY}${BESIDE}${VALUE}`, "gi")];

/** `password: …`, `password is …`, `password for the CRM = …`. The value is the next word, on the same line or the next. */
const PASSWORD = new RegExp(
  `(?<![A-Za-z0-9])(?:pass(?:word|wd|phrase|code)|pwd|pw)s?${STARS}["']?(?:[ \\t]{1,3}(?:for|to|on|of)[ \\t][^\\n.:;=]{1,40}?)?(?:[ \\t]{1,3}(?:is|was|are)(?:[ \\t]{0,3}:)?[ \\t]{1,3}|[ \\t]{0,3}[:=][ \\t]{0,3})${STARS}[ \\t]{0,3}(\\r?\\n[ \\t]{0,8})?(["'“‘\`])?([^\\s"“”\`]{1,200})([^\\n]{0,40})`,
  "gi",
);

/** `user: ops pass: …`. "Pass" alone is a play's word ("second pass: enrich"), so it counts only after a login's name. */
const USER_PASS = /(?<![A-Za-z0-9])(?:user(?:[ _-]?(?:name|id))?|login|e-?mail|account)[ \t]{0,3}[:=][ \t]{0,3}[^\s]{1,100}[\s,;|/]{1,4}pass[ \t]{0,3}[:=][ \t]{0,3}(\S{4,200})/gi;

/** `password …` and `login ops@acme.com …`, with only a space before the value. */
const PASSWORD_BESIDE = /(?<![A-Za-z0-9])(?:pass(?:word|wd|phrase|code)|pwd|pw)[ \t]{1,3}["'“‘`]?(\S{8,200})/gi;
const LOGIN_BESIDE = /(?<![A-Za-z0-9])(?:login|user(?:name)?|credentials|creds)[ \t]{0,3}(?:is|are|[:=])?[ \t]{0,3}[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}[ \t]{1,3}(\S{8,200})/gi;

/** `ops@acme.com / …`: an address and, right after it, what may be its password. */
const EMAIL_THEN = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}[ \t]{0,3}[/:|][ \t]{0,3}(\S{8,200})/g;

/** The word for password in other languages, before a colon. Its value must not be an ordinary word: the rest of the sentence isn't English either. */
const PASSWORD_ELSEWHERE_WORDS =
  "contrase[ñn]a|mot de passe|mdp|passwort|kennwort|senha|palavra-passe|wachtwoord|parola|parolă|l[öo]senord|adgangskode|passord|has[łl]o|heslo|salasana|şifre|пароль|mật khẩu|kata sandi";
const PASSWORD_ELSEWHERE_CUES = ["contrase", "mot de passe", "mdp", "passwort", "kennwort", "senha", "palavra-passe", "wachtwoord", "parol", "senord", "adgangskode", "passord", "hasł", "haslo", "heslo", "salasana", "şifre", "пароль", "mật khẩu", "kata sandi", "パスワード", "密码", "密碼", "비밀번호"];
const PASSWORD_ELSEWHERE = new RegExp(
  `(?:(?<![\\p{L}\\p{N}])(?:${PASSWORD_ELSEWHERE_WORDS})|パスワード|密码|密碼|비밀번호)` +
    "(?:[ \\t]{1,3}(?:para|por|pour|für|von|vom|voor|van|för|til|zu|zum|zur|do|da|de|del|della|di|du|dla|для|от)[ \\t][^\\n.:;=：]{1,40}?)?" +
    `${STARS}[ \\t\\u00a0\\u202f]{0,3}[:=：]${STARS}[ \\t\\u00a0\\u202f]{0,3}(\\r?\\n[ \\t]{0,8})?["'“‘«„\`]?([^\\s"“”«»\`]{1,200})`,
  "giu",
);

/** `curl -u user:password`, `--user user:password`, and the header that says the same in base64. */
const CURL_LOGIN = /(?<![A-Za-z0-9])curl(?![A-Za-z0-9])(?:[^\n|]|\\\r?\n){0,400}?\s(?:-[a-z]{0,8}u[ =]{0,3}|--(?:proxy-)?user[ =]{1,3})["']?([^\s:"']{1,200}):([^\s"']{0,200})/gi;
const BASIC = /authorization["']?[ \t]{0,3}[:=][ \t]{0,3}["']?basic[ \t]{1,3}([A-Za-z0-9+/=]{12,400})/gi;
/** Stand-ins in a copied command: `user:password`, `USER:API_TOKEN`. */
const STAND_IN = /^(?:(?:my|your|the)?[-_]?(?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key)|[A-Z]+(?:_[A-Z]+)+)$/i;

/** A meeting's own link, whose `?pwd=` only opens that meeting. People paste whole invites as ideas. */
const MEETING_LINK =
  /(?<![A-Za-z0-9.-])(?:https?:\/\/)?(?:[a-z0-9-]{1,63}\.){0,4}(?:zoom\.us|zoomgov\.com|teams\.microsoft\.com|teams\.live\.com|meet\.google\.com|webex\.com|gotomeeting\.com)\/[^\s<>"']{0,2000}/gi;
const MEETING_HOSTS = ["zoom.us", "zoomgov.com", "teams.", "meet.google.com", "webex.com", "gotomeeting.com"];
const MEETING_CUES = ["meeting", "webinar", "recording", "conference", "reuni", "réunion", "riunione", "besprechung", "vergadering"];
const LINKED = "\u0000";
const MEETING = "(?:meeting|webinar|conference|reuni[óo]n|reuni[ãa]o|r[ée]union|riunione|besprechungs?|vergadering)";
/** The code that goes with a meeting: right after its link or its ID, or named as the meeting's. */
const MEETING_CODE = new RegExp(
  `(?:(?:${LINKED}|(?:${MEETING}[ \\t-]{1,3}(?:id|number)|id[ \\t]{1,3}(?:de |da |do |della |van )?(?:la |de )?${MEETING})[*_]{0,3}[ \\t]{0,3}[:#]?[*_]{0,3}[ \\t]{0,3}\\d[\\d -]{6,18}\\d)[\\s|,;.()<>*_-]{0,16}|(?<![A-Za-z0-9])(?:meeting|webinar|recording|conference)[ \\t]{1,3})(?:passcode|password|pwd|${PASSWORD_ELSEWHERE_WORDS})[*_]{0,3}(?:[ \\t]{1,3}is[ \\t]{1,3}|[ \\t]{0,3}[:=][ \\t]{0,3})[*_]{0,3}[ \\t]{0,3}\\S{1,64}`,
  "gi",
);

/** Stand-ins people type instead of a value: `<password>`, `****`, `{{token}}`, `$TOKEN`, `xxxx`, `[redacted]`. */
const PLACEHOLDER = /^(?:[<[{(].*|[*•x.…_-]+|\$.*|%.*%|redacted|your[_-].*)$/i;

/** What follows "password is" in a sentence about passwords, not one that gives a password away. */
const NOT_A_PASSWORD = new Set(
  (
    "required optional needed mandatory missing blank empty none null unknown default weak strong secure insecure safe unsafe wrong right correct incorrect invalid valid " +
    "same different unique long short simple easy hard old new stale public private secret hidden visible temporary permanent reset resets change changes login logins " +
    "true false text string field fields column manager managers policy only also still never always just about above below here there with without what when where which " +
    "1password lastpass bitwarden okta dashlane keeper vault"
  ).split(" "),
);
/** "password is 12-character", "2FA-protected", "SHA-256 hashed": digits, but a description. */
const DESCRIBES = /^(?:\d+%$|\d+[-+]?(?:char|digit|letter|symbol|day|week|month|year|hour|minute|time|step|factor|word)|(?:2fa|mfa|sso|otp|totp|oauth2?|saml|sha-?\d+|md5|bcrypt|base64|1password|lastpass|okta)(?:$|[-/]))/i;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;
/** Clay's own ids, which plays are full of: `wf_0t…`, `audseg_0t…`, `t_0s…`. */
const CLAY_ID = /^[a-z]{1,8}_0[a-z0-9]+$/i;

/** A run of `mixed` or more letters and digits together: what a generated token has and a hyphenated phrase or a name doesn't. */
function looksGenerated(value: string, mixed = 10): boolean {
  if (PLACEHOLDER.test(value) || /^https?:\/\//i.test(value)) return false;
  return value.split(/[^A-Za-z0-9]+/).some((run) => (run.length >= mixed && /[0-9]/.test(run) && /[A-Za-z]/.test(run)) || run.length >= 28);
}

/** After "api key" and the like, an id-shaped value is the key. */
const isNamedKey = (value: string) => looksGenerated(value) || UUID.test(value);
/**
 * After a bare "key" or "token": longer than a Salesforce id (18 characters), and no plain UUID or Clay id, because
 * those are records.
 */
const isBareKey = (value: string) => !CLAY_ID.test(value) && (looksGenerated(value, 20) || (UUID.test(value) && /^[_-][A-Za-z0-9]{4}/.test(value.slice(36))));

/** Letters, digits, and either a symbol or both cases: `Summer2026!`, and not `VP`, `+1`, `$50M`, `marketing-2026`, a link or another address. */
function strongPassword(raw: string): boolean {
  const value = raw.replace(/[.,;:)\]'"’]+$/, "");
  if (value.length < 8 || PLACEHOLDER.test(value) || /^[$~<>+(]?\$?\d+[^A-Za-z]*[kmb]?\b/i.test(value) || /:\/\/|@.+\.|^www\./i.test(value)) return false;
  if (DESCRIBES.test(value)) return false;
  return /[0-9]/.test(value) && /[A-Za-z]/.test(value) && (/[!@#$%^&*?]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value) && !/[-/]/.test(value)));
}

function looksLikePassword(m: RegExpMatchArray): boolean {
  const [, newline, quote, raw = "", after = ""] = m;
  if (PLACEHOLDER.test(raw)) return false;
  const value = raw.replace(/[.,;:)\]'’]+$/, "");
  const bare = value.replace(/[!?]+$/, "");
  if (value.length < 4 || NOT_A_PASSWORD.has(bare.toLowerCase()) || DESCRIBES.test(bare)) return false;
  const word = /^\p{L}+(?:[-'’]\p{L}+)*$/u.test(value) && !/\p{Ll}\p{Lu}/u.test(value);
  if (!word) return true; // a digit, a symbol or odd capitals: hunter2, Tr0ub4dor&3
  if (newline) return false; // "Password:" as a heading, with the next paragraph under it
  if (/(?:ed|ing|able|ible|less|ly|based)$/i.test(value)) return false;
  // One plain word is a password only when it is quoted or the phrase ends there: "password: swordfish", not "password: teams that…".
  return quote !== undefined || /[.,;)\]]$/.test(raw) || !/^[ \t]*[\p{L}\p{N}(]/u.test(after);
}

/** After another language's word for password: a digit, a symbol or odd capitals, because gw can't tell its ordinary words. */
function looksLikePasswordElsewhere(newline: string | undefined, raw: string): boolean {
  if (newline) return strongPassword(raw);
  const value = raw.replace(/[.,;:)\]'’!?]+$/, "");
  if (value.length < 4 || PLACEHOLDER.test(raw) || DESCRIBES.test(value) || /^https?:\/\//i.test(value) || /^\d{1,2}[-–]?\p{L}+$/u.test(value)) return false;
  return !/^\p{L}+(?:[-'’]\p{L}+)*$/u.test(value) || /\p{Ll}\p{Lu}/u.test(value);
}

/** Every kind of secret `text` holds, named for a person ("a Slack token"), in the order they are checked. Empty when there is none. */
export function secretKinds(pasted: string): string[] {
  const text = pasted.normalize("NFC"); // a Mac may write ñ as n and a mark
  const lower = text.toLowerCase();
  const has = (...cues: readonly string[]) => cues.some((cue) => lower.includes(cue));
  const kinds = new Set<string>();
  for (const [cues, shape, kind] of SHAPES) if (has(...cues) && shape.test(text)) kinds.add(kind);
  if (has("://")) for (const m of text.matchAll(URL_LOGIN)) if (!PLACEHOLDER.test(m[1]!)) kinds.add("a URL with a password in it");
  if (!kinds.size) {
    // A key already named by its shape often sits behind one of these words too: say it once.
    if (has("bearer")) for (const m of text.matchAll(BEARER)) if (looksGenerated(m[1]!)) kinds.add("a bearer token");
    if (has("key", "token", "secret")) for (const rule of NAMED_KEY_VALUES) for (const m of text.matchAll(rule)) if (isNamedKey(m[1]!)) kinds.add("an API key or token");
    if (has("key", "token")) for (const rule of BARE_KEY_VALUES) for (const m of text.matchAll(rule)) if (isBareKey(m[1]!)) kinds.add("an API key or token");
  }
  if (has("curl")) {
    for (const [, user = "", password = ""] of text.matchAll(CURL_LOGIN)) {
      if (password.length >= 3 && !PLACEHOLDER.test(password) && !STAND_IN.test(password)) kinds.add("a password");
      else if (!password && !kinds.size && looksGenerated(user, 20)) kinds.add("an API key or token"); // the key as the user, with no password
    }
  }
  if (has("authorization")) for (const m of text.matchAll(BASIC)) if (!PLACEHOLDER.test(m[1]!)) kinds.add("a password");

  const [english, elsewhere, address] = [has("pass", "pw"), has(...PASSWORD_ELSEWHERE_CUES), has("@")];
  if (!english && !elsewhere && !address) return [...kinds];
  // A meeting's link and code open one call, not an account.
  const linked = has(...MEETING_HOSTS) ? text.replace(MEETING_LINK, LINKED) : text;
  const said = linked !== text || has(...MEETING_CUES) ? linked.replace(MEETING_CODE, " ") : text;
  if (english) for (const m of said.matchAll(PASSWORD)) if (looksLikePassword(m)) kinds.add("a password");
  if (elsewhere) for (const m of said.matchAll(PASSWORD_ELSEWHERE)) if (looksLikePasswordElsewhere(m[1], m[2]!)) kinds.add("a password");
  for (const [run, rule] of [[english, USER_PASS], [english, PASSWORD_BESIDE], [address, LOGIN_BESIDE], [address, EMAIL_THEN]] as const) {
    if (run) for (const m of said.matchAll(rule)) if (strongPassword(m[1]!)) kinds.add("a password");
  }
  return [...kinds];
}

/** The refusal's error code, in `--json`. */
export const SECRET_CODE = "contains_secret";

/** Refused because the text holds a secret. The message never repeats it. */
export class SecretError extends FactoryError {
  readonly code = SECRET_CODE;
}

/**
 * Throws when `text` holds a password or key. Call it before anything is written. `what` starts the sentence:
 * "This idea", "This answer", "--comment".
 */
export function refuseSecrets(text: string | null | undefined, what: string): void {
  const kinds = text ? secretKinds(text) : [];
  if (!kinds.length) return;
  const named = kinds.length === 1 ? kinds[0]! : `${kinds.slice(0, -1).join(", ")} and ${kinds.at(-1)}`;
  throw new SecretError(`${what} looks like it holds ${named}, so nothing was saved. Take it out and send the rest again; connect the tool in Clay instead, because agents never need its login.`);
}
