/**
 * Passwords and keys pasted into an idea (ORCHID-757). An idea is written to the play's folder, goes into every stage's
 * prompt, and is often committed to git, so gw refuses one that holds a secret before anything is written. The refusal
 * names the kind of secret and never repeats it. Answers, corrections, decisions and gate comments are checked the same way.
 *
 * A finding is certain or likely. Certain: a key's own shape (`sk-ant-…`, `AKIA…`), a private key, or a URL or header
 * that signs in; nothing a person writes about a play looks like that, so it is always refused. Likely: a word such as
 * "password" or "token" with a value after it. Those words are ordinary in a GTM idea ("password reset emails",
 * "token-based pricing"), so the value has to read like a secret, and a person who knows better can go on.
 *
 * The rules read a copy of the text with its spaces, dashes and line ends made plain, because chat apps and documents
 * change them. What is saved is always the person's own text.
 *
 * Every quantifier that a paste can restart at each character is bounded, so the time grows with the length of the
 * text and no faster, and a rule runs only when the text holds one of its cues.
 */
import { FactoryError } from "./fsutil.ts";
import { printable } from "./printable.ts";
import { ESCAPES, oneLine, visible } from "./reasons.ts";
import type { TypedFlag } from "./typed-flags.ts";

export interface Finding {
  /** Named for a person: "a Slack token". */
  kind: string;
  /** Recognised by its shape, not only by the word beside it. */
  certain: boolean;
  /** The line it is on, from 1. */
  line: number;
  /** Where it is in `plain(text)`. */
  start: number;
  end: number;
}

/** The text as the rules read it: one kind of space, dash and line end, and nothing invisible. */
export function plain(text: string): string {
  if (/^[\t\n\x20-\x7e]*$/.test(text)) return text; // nothing here to make plain
  return text
    .normalize("NFC") // a Mac may write ñ as n and a mark
    .replace(/[\uff01-\uffee\u{1d400}-\u{1d7ff}]+/gu, (wide) => wide.normalize("NFKC"))
    .replace(/\u001b\[[0-?]{0,40}[ -/]{0,8}[@-~]/g, "")
    .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, "\n")
    .replace(/\p{Zs}/gu, " ")
    .replace(/[\p{Pd}\u2212]/gu, "-")
    .replace(/[\p{Cf}\u0000-\u0008\u000e-\u001f\u007f-\u009f\u034f\u115f\u1160\u3164\ufe00-\ufe0f]/gu, "");
}

// ---------------------------------------------------------------- certain

/** Not inside a longer word: `risk-…` never reads as `sk-…`. */
const START = "(?<![A-Za-z0-9])";

/**
 * Keys recognised by shape alone, each with how the refusal names it. The cues are what a text has to contain, in
 * lower case, before the pattern is worth running: looking for a fixed string is far cheaper than a pass with a regex.
 */
const SHAPES: readonly [cues: readonly string[], shape: RegExp, kind: string][] = [
  [["private key"], /-----BEGIN (?:[A-Z0-9]{1,20} ){0,4}PRIVATE KEY(?: BLOCK)?-----/g, "a private key"],
  [["sk-ant-"], new RegExp(`${START}sk-ant-[A-Za-z0-9_-]{16,}`, "g"), "an Anthropic API key"],
  [["sk-or-"], new RegExp(`${START}sk-or-(?:v\\d-)?[A-Za-z0-9]{32,}`, "g"), "an OpenRouter API key"],
  [["sk-"], new RegExp(`${START}sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}`, "g"), "an OpenAI API key"],
  [["sk-"], new RegExp(`${START}sk-(?=[A-Za-z]{0,60}[0-9])[A-Za-z0-9]{32,}`, "g"), "an OpenAI API key"],
  [["akia", "asia"], new RegExp(`${START}(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])`, "g"), "an AWS access key"],
  [["aws"], /aws_?secret_?(?:access_?)?key["']?\s{0,3}[:=]\s{0,3}["']?[A-Za-z0-9/+]{40}/gi, "an AWS secret key"],
  [["accountkey=", "accesskey="], /(?:Account|SharedAccess)Key=[A-Za-z0-9+/]{40,}={0,2}/gi, "an Azure storage key"],
  [["sig="], /[?&;]sig=[A-Za-z0-9%+/_-]{40,}/gi, "a signed link"],
  [["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"], new RegExp(`${START}(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})`, "g"), "a GitHub token"],
  [["xox", "xapp-"], new RegExp(`${START}(?:xox[a-z]-|xapp-)[A-Za-z0-9-]{10,}`, "g"), "a Slack token"],
  [["hooks.slack.com"], /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+/g, "a Slack webhook URL"],
  [["hooks.zapier.com"], /hooks\.zapier\.com\/hooks\/(?:catch|standard)\/\d+\/[A-Za-z0-9]{5,}/gi, "a Zapier webhook URL"],
  [["/api/webhooks/"], /discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{20,}/gi, "a Discord webhook URL"],
  [["li_at"], /(?<![A-Za-z0-9])li_at["']?[ \t]{0,3}[:=|\t][ \t]{0,3}["']?[A-Za-z0-9_-]{20,}/gi, "a LinkedIn session cookie"],
  [["aiza"], new RegExp(`${START}AIza[A-Za-z0-9_-]{35}`, "g"), "a Google API key"],
  [["gocspx-", "ya29."], new RegExp(`${START}(?:GOCSPX-[A-Za-z0-9_-]{20,}|ya29\\.[A-Za-z0-9_-]{20,})`, "g"), "a Google credential"],
  [["sk_", "rk_", "whsec_"], new RegExp(`${START}(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9+/=]{20,})`, "g"), "a Stripe key"],
  // The CRM most plays read: a private app token is what a client pastes when asked "how do we connect HubSpot?".
  [["pat-"], new RegExp(`${START}pat-[a-z]{2,4}[0-9]?-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{0,40}`, "g"), "a HubSpot access token"],
  // Sales tools and the services around them. Apollo, Clay, Instantly, Smartlead, HeyReach, Outreach and ZoomInfo
  // document no fixed prefix, so their keys are caught by the words beside them.
  [["sg."], new RegExp(`${START}SG\\.[A-Za-z0-9_-]{20,24}\\.[A-Za-z0-9_-]{39,50}`, "g"), "a SendGrid API key"],
  [["key-"], new RegExp(`${START}key-[a-z0-9]{32}(?![A-Za-z0-9])`, "g"), "a Mailgun API key"],
  [["ak_"], new RegExp(`${START}(?:v2_)?ak_(?:[A-Za-z0-9]{1,40}_)?[0-9a-f]{64}`, "g"), "a Salesloft API key"],
  [["sk_"], new RegExp(`${START}sk_[0-9a-f]{32}(?![A-Za-z0-9])`, "g"), "a Clearbit API key"],
  [["pat"], new RegExp(`${START}pat[A-Za-z0-9]{14}\\.[0-9a-f]{64}`, "g"), "an Airtable token"],
  [["ntn_", "secret_"], new RegExp(`${START}(?:ntn_[A-Za-z0-9]{40,}|secret_[A-Za-z0-9]{43}(?![A-Za-z0-9]))`, "g"), "a Notion token"],
  [["lin_api_", "lin_oauth_"], new RegExp(`${START}lin_(?:api|oauth)_[A-Za-z0-9]{32,}`, "g"), "a Linear API key"],
  [["hf_"], new RegExp(`${START}hf_[A-Za-z0-9]{30,}`, "g"), "a Hugging Face token"],
  [["gsk_"], new RegExp(`${START}gsk_[A-Za-z0-9]{40,}`, "g"), "a Groq API key"],
  [["pmak-"], new RegExp(`${START}PMAK-[0-9a-f]{24}-[0-9a-f]{34}`, "g"), "a Postman API key"],
  [["glpat-"], new RegExp(`${START}glpat-[A-Za-z0-9_-]{20,}`, "g"), "a GitLab token"],
  [["npm_"], new RegExp(`${START}npm_[A-Za-z0-9]{36}`, "g"), "an npm token"],
  [["eyj"], new RegExp(`${START}eyJ[A-Za-z0-9_-]{8,4000}\\.[A-Za-z0-9_-]{8,8000}\\.[A-Za-z0-9_-]{8,}`, "g"), "a sign-in token (JWT)"],
];

/** `scheme://user:password@host`; the userinfo stops at the first slash, so a port or an @handle in a path is not one. */
const URL_LOGIN = /(?<![A-Za-z0-9])[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/?#:@]{0,200}:([^\s/?#@]{1,400})@[^\s/?#@]/gi;

/** `Authorization: Bearer …`, and `Basic …`, which is a login in base64. */
const AUTH_HEADER = /authorization["']?[ \t]{0,3}[:=][ \t]{0,3}["']?(basic|bearer|token)[ \t]{1,3}([A-Za-z0-9._~+/=-]{12,400})/gi;

/** `curl -u user:password`, `--user user:password`. */
const CURL_LOGIN = /(?<![A-Za-z0-9])curl(?![A-Za-z0-9])(?:[^\n|]|\\\n){0,400}?\s(?:-[a-z]{0,8}u[ =]{0,3}|--(?:proxy-)?user[ =]{1,3})["']?([^\s:"']{1,200}):([^\s"']{0,200})/gi;

// ---------------------------------------------------------------- likely: a word, then a value

/** Emphasis in pasted notes: `**API Key:** …`. */
const STARS = "[*_`]{0,3}";
/** `password #1: …`, `password # 1: …`, `api key 2 is …`. */
const NTH = "(?:[ \\t]{0,3}(?:#[ \\t]{0,2})?\\d{1,2}(?=[ \\t]{0,3}[:=]|[ \\t]{1,3}(?:is|was)[ \\t]))?";
/** A # or #1 between "password:" and the value, as in a list or behind a comment sign. */
const HASH = "(?:#\\d{0,2}[ \\t]{1,3})?";
/** What may stand between the word and its value: `password (HubSpot): …`, `password for the CRM: …`. */
const ASIDE = "(?:[ \\t]{0,3}\\([^)\\n]{1,60}\\))?(?:[ \\t]{1,3}(?:for|to|on|of|in|at|from)[ \\t][^\\n.:;=|]{1,40}?)?" + NTH;
/** `password HubSpot: …`. */
const WORDS = "(?:[ \\t]{1,3}\\p{L}[\\p{L}\\p{N}.-]{0,30}){1,3}";
/** `… has been changed to …`. */
const SET_TO = "[ \\t]{1,3}(?:(?:has|had)[ \\t]been[ \\t]|(?:is|was|got)[ \\t])?(?:changed|reset|set|updated)[ \\t]to[ \\t:]{1,3}";
const IS = "[ \\t]{1,3}(?:is|was|are)(?:[ \\t]{1,3}(?:now|still|currently|just))?(?:[ \\t]{0,3}:)?[ \\t]{1,3}";
const COLON = "[ \\t]{0,3}(?::=|=>|[:=]-?)[ \\t]{0,3}";
/** A dash with space around it, an arrow, a table's bar, a tab, or the next line. */
const DASH = "[ \\t]{1,3}-{1,2}[ \\t]{1,3}|[ \\t]{0,3}(?:-{1,2}>|[→⇒➜➔»>|~])[ \\t|]{0,4}|[ \\t]{0,3}\\n[ \\t\\n]{0,8}|[ ]{0,3}\\t[ \\t]{0,3}";

const KEY_GIVES = `${STARS}["']?(?:${SET_TO}|${IS}|${COLON}|${DASH}|[ \\t]{1,3})${STARS}\\s{0,8}${HASH}["'“‘\`]?`;
const VALUE = "(?<value>[^\\s\"'”’`,;&|]{10,400})";

/** `api key: …`, `HUBSPOT_API_KEY=…`, `client secret is …`, `security token …`. */
const NAMED_KEY =
  "(?:(?:api|access|secret|auth|private|security)[ _-]?(?:key|token)|(?:client|app|api|shared|webhook)[ _-]?secret|refresh[ _-]?token)";
const NAMED_KEY_VALUE = new RegExp(`${NAMED_KEY}${ASIDE}(?:${WORDS}(?=[ \\t]{0,3}[:=]))?${KEY_GIVES}${VALUE}`, "giu");
const NAMED_KEY_FOR = new RegExp(`${NAMED_KEY}[ \\t]{1,3}for[ \\t]{1,3}[^\\s.:;=]{1,30}[ \\t]{1,3}${STARS}${VALUE}`, "giu");
/**
 * A bare "key" or "token" also names record ids, pricing and "the key accounts", so it needs a long generated value.
 * Not a link's own `?token=…`, which is how unsubscribe links and shared files look.
 */
const BARE_KEY_VALUE = new RegExp(`(?<![A-Za-z0-9?&])(?:key|token)(?![^\\n:=]{0,40}\\b(?:commit|sha|hash)\\b)${ASIDE}${KEY_GIVES}${VALUE}`, "giu");

const BEARER = /(?<![A-Za-z0-9])bearer[ \t]{1,3}(?<value>[A-Za-z0-9._~+/=-]{16,400})/gi;

const PASSWORD_WORD = "(?:pass(?:word|wd|phrase|code)|pwd|pw)";
/** What comes after a word for password: how the value is given, the value, and what follows it on the line. */
const PASSWORD_VALUE =
  `${STARS}["']?(?:(?<set>${SET_TO})|(?<is>${IS})|(?<colon>${COLON})|(?<far>${WORDS}(?:[ \\t]{0,3}[:=][ \\t]{0,3}|[ \\t]{1,3}(?:is|was)[ \\t]{1,3}))|(?<dash>${DASH})|(?<beside>[ \\t]{1,3}))` +
  `${STARS}[ \\t]{0,3}(?<newline>\\n[ \\t\\n]{0,8})?${HASH}(?<quote>["'“‘«„])?(?<value>[^\\s"“”«»\`|]{1,200})(?=(?<after>[^\\n]{0,40}))`;
const PASSWORD = new RegExp(`(?<![A-Za-z0-9])${PASSWORD_WORD}(?<plural>s)?${ASIDE}${PASSWORD_VALUE}`, "giu");

/** The word for password in other languages. Its value must not be an ordinary word: the rest of the sentence isn't English either. */
const PASSWORD_ELSEWHERE_WORDS =
  "contrase[ñn]a|mot de passe|mdp|passwort|kennwort|senha|palavra-passe|wachtwoord|parola|parolă|l[öo]senord|adgangskode|passord|has[łl]o|heslo|salasana|şifre|пароль|mật khẩu|kata sandi";
const PASSWORD_ELSEWHERE_CUES = ["contrase", "mot de passe", "mdp", "passwort", "kennwort", "senha", "palavra-passe", "wachtwoord", "parol", "senord", "adgangskode", "passord", "hasł", "haslo", "heslo", "salasana", "şifre", "пароль", "mật khẩu", "kata sandi", "パスワード", "密码", "密碼", "비밀번호"];
const PASSWORD_ELSEWHERE = new RegExp(
  `(?:(?<![\\p{L}\\p{N}])(?:${PASSWORD_ELSEWHERE_WORDS})|パスワード|密码|密碼|비밀번호)(?:[ \\t]{0,3}\\([^)\\n]{1,60}\\))?` +
    "(?:[ \\t]{1,3}(?:para|por|pour|für|von|vom|voor|van|för|til|zu|zum|zur|do|da|de|del|della|di|du|dla|для|от)[ \\t][^\\n.:;=]{1,40}?)?" +
    NTH +
    PASSWORD_VALUE,
  "giu",
);

/** `user: ops pass: …`. "Pass" alone is a play's word ("second pass: enrich"), so it counts only after a login's name. */
const USER_PASS = /(?<![A-Za-z0-9])(?:user(?:[ _-]?(?:name|id))?|login|e-?mail|account)[ \t]{0,3}[:=][ \t]{0,3}[^\s]{1,100}[\s,;|/]{1,4}pass[ \t]{0,3}[:=][ \t]{0,3}(?<value>\S{4,200})/gi;

/** `creds: svc_clay …`, `login is ops@acme.com / …`: the words after, the second of which may be the password. */
const LOGIN = /(?<![A-Za-z0-9])(?:(?<creds>creds?|credentials?)|log-?ins?|user(?:[ _-]?(?:name|id))?)[*_`]{0,3}(?:[ \t]{1,3}(?:is|are)[ \t]{1,3}|[ \t]{0,3}[:=][ \t]{0,3}|[ \t]{1,3}(?:-[ \t]{1,3})?)(?=(?<rest>[^\n]{1,200}))/gi;

/** `ops@acme.com / …`: an address and, right after it, what may be its password. */
const EMAIL_THEN = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}(?<sep>[ \t]{0,3}[/:|][ \t]{0,3}|[ \t]{1,3}-[ \t]{1,3}|\s{1,8})(?<value>\S{8,200})/g;

// ---------------------------------------------------------------- meetings and recordings

/** The link of a meeting or its recording, whose `?pwd=` opens only that. People paste whole invites and call notes as ideas. */
const MEETING_LINK =
  /(?<![A-Za-z0-9.-])(?:https?:\/\/)?(?:[a-z0-9-]{1,63}\.){0,4}(?:zoom\.us|zoomgov\.com|teams\.microsoft\.com|teams\.live\.com|meet\.google\.com|webex\.com|gotomeeting\.com|gong\.io|loom\.com)\/[^\s<>"']{0,2000}/gi;
const MEETING_HOSTS = ["zoom.us", "zoomgov.com", "teams.", "meet.google.com", "webex.com", "gotomeeting.com", "gong.io", "loom.com"];
const MEETING_CUES = ["meeting", "webinar", "recording", "conference", "gong", "loom", "zoom", "webex", "reuni", "réunion", "riunione", "besprechung", "vergadering"];
/** Stands for a link that was taken out, one for each of its characters, so everything after it stays where it was. */
const LINKED = "\u0000";
const MEETING = "(?:meeting|webinar|conference|reuni[óo]n|reuni[ãa]o|r[ée]union|riunione|besprechungs?|vergadering)";
const CODE_IS = "[*_]{0,3}(?:[ \\t]{1,3}is[ \\t]{1,3}|[ \\t]{0,3}[:=][ \\t]{0,3}|[ \\t]{1,3}-[ \\t]{1,3})[*_]{0,3}[ \\t]{0,3}\\S{1,64}";
/** The code that goes with a meeting or a recording: right after its link or its ID, or named as its own. */
const MEETING_CODES = [
  `(?:${LINKED}|(?:${MEETING}[ \\t-]{1,3}(?:id|number)|id[ \\t]{1,3}(?:de |da |do |della |van )?(?:la |de )?${MEETING})[*_]{0,3}[ \\t]{0,3}[:#]?[*_]{0,3}[ \\t]{0,3}\\d[\\d -]{6,18}\\d)[\\s|,;.()<>*_-]{0,16}(?:passcode|password|pwd|access code|${PASSWORD_ELSEWHERE_WORDS})${CODE_IS}`,
  // A line or two may stand between: the recording's title, or who was there. Then only "Passcode:", at the line's start.
  `${LINKED}(?:[^\\n]{0,160}\\n){1,3}[ \\t*_-]{0,6}(?:passcode|access code)${CODE_IS}`,
  `(?<![A-Za-z0-9])(?:meeting|webinar|recording|conference)[ \\t]{1,3}(?:passcode|password|pwd)${CODE_IS}`,
  `(?<![A-Za-z0-9])(?:gong|loom|zoom|webex|teams)(?:[ \\t]{1,3}(?:call|video|recording|meeting))?[ \\t]{1,3}passcode${CODE_IS}`,
].map((rule) => new RegExp(rule, "gi"));

// ---------------------------------------------------------------- does the value read like a secret?

/** Stand-ins people type instead of a value: `<password>`, `****`, `{{token}}`, `$TOKEN`, `xxxx`, `[redacted]`. */
const PLACEHOLDER = /^(?:[<[{(].*|[*•x.…_-]+|\$.*|%.*%|redacted|your[_-].*)$/i;
/** Stand-ins in a copied command: `user:password`, `USER:API_TOKEN`. */
const STAND_IN = /^(?:(?:my|your|the)?[-_]?(?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key)|[A-Z]+(?:_[A-Z]+)+)$/i;

/** A whole value in brackets, with or without space around it: `<hunter2>`, `<<hunter2>>`, `< hunter2 >`, `([hunter2])`. Brackets inside a value are part of it. */
const IN_BRACKETS = /(?<![^\s"'“‘«„:=|,;])(["'“‘«„]?)([<[{(]{1,3})([ \t]{0,3})([^\s<>[\]{}()"'“”‘’`]{4,400})([ \t]{0,3})([>\]})]{1,3})(?![^\s"'”’»|,;.!?])(?![ \t]*[:=])/g;
/** A stand-in with a digit in it: `<password1>`, `<api_key_2>`, `<abc123>`, `<min8chars>`, `<xxxx1234>`. */
const STANDS_IN = [
  /(?:^|[-_])(?:pass(?:word|wd|phrase|code)?|pwd|secret|token|key|value|field|string|text|name|user(?:name)?|login|account|client|option|step|version|var|variable|param|placeholder|example|sample|column|input|output|node|line|number|code|chars?)[-_]?\d{1,2}$/i,
  /^(?:abc|xyz|foo|bar|test|demo|dummy|example|sample|x{2,}|•+)[-_]?\d{0,8}$/i,
  /^(?:(?:at[-_]?least|min(?:imum)?|max(?:imum)?)[-_]?)?\d{1,3}\+?[-_]?(?:char(?:acter)?|digit|letter|symbol|word)s?(?:[-_]?(?:min|max|long|minimum|maximum))?$/i,
];
/**
 * Brackets make a stand-in of a word, and hide nothing of a password: `<your password>`, but not `<Summer2026!>`. They
 * become spaces, in front of a quote before them, so the word stays where it was. Two curly pairs, `{{…}}`, are a merge tag.
 */
function withoutBrackets(text: string): string {
  return text.replace(IN_BRACKETS, (all: string, quote: string, open: string, before: string, inner: string, after: string, close: string) =>
    !open.startsWith("{{") && !STANDS_IN.some((x) => x.test(inner)) && (/^\d{6,}$/.test(inner) || strength(inner) > 0 || looksGenerated(inner))
      ? " ".repeat(open.length + before.length) + quote + inner + " ".repeat(after.length + close.length)
      : all,
  );
}

/** What follows "password:" when it says something about passwords and doesn't give one away. */
const NOT_A_PASSWORD = new Set(
  (
    "required optional needed mandatory missing blank empty none null unknown default weak strong secure insecure safe unsafe wrong right correct incorrect invalid valid " +
    "same different unique long short simple easy hard old new stale public private secret hidden visible temporary permanent reset resets change changes login logins " +
    "true false text string field fields column manager managers policy only also still never always just about above below here there with without what when where which " +
    "dead broken gone over fatigue hygiene security identity access sharing sprawl rotation breach breaches"
  ).split(" "),
);
/** "password is 12-character", "2FA-protected", "SHA-256 hashed": digits, but a description. */
const DESCRIBES = /^(?:\d+%$|\d+[-+]?(?:char|digit|letter|symbol|day|week|month|year|hour|minute|time|step|factor|word)|(?:2fa|mfa|sso|otp|totp|oauth2?|saml|sha-?\d+|md5|bcrypt|base64|1password|lastpass|okta)(?:$|[-/]))/i;

/** Names with a digit in them that ideas about security, IT and sales are full of. */
const NAMES =
  /^(?:soc-?[123]|type-?[12]|iso-?\d*|27001|nist(?:-?\d+)*|cmmc-?\d?(?:\.\d)?|pci-?(?:dss)?-?\d?|dss\d?|fido-?2?|u2f|[23]fa|oauth-?\d?(?:\.\d)?|saml-?\d?(?:\.\d)?|(?:m|o|office|microsoft|dynamics)-?365|auth0|1password|log4(?:j|shell)|web[123]|[bcd]2[bcdg]|windows-?\d{1,4}|win\d{1,2}|cve(?:-\d+)*|sha-?\d+|md5|aes-?\d*|rsa-?\d*|argon2(?:id|i|d)?|base64|tls-?\d?(?:\.\d)?|ipv[46]|k8s|s3|ec2|h[12]|[hq][1-4]-?(?:fy)?-?\d{2,4}|q[1-4]|fy-?\d{2,4}|nis-?2|g2|a16z|yc-?[swfx]?\d{0,2}|k-?12|f\d{3,4}|fortune-?\d+|10-?k|tier-?\d|top-?\d+|l[123]|p[0-4]|v\d{1,2})$/i;
const QUANTITY = /^[~<>≥≤+$€£]{0,2}\d[\d.,]*(?:[-/]\d[\d.,]*){0,2}(?:%|x|[kmb]|bn|mm)?\+?$/i;
const EMAIL_OR_LINK = /:\/\/|^www\.|@[A-Za-z0-9-]+\.[A-Za-z]/i;
const LETTERS = /^\p{L}+(?:[-/&+.,'’]\p{L}+)*$/u;

export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;
/** Clay's own ids, which plays are full of: `wf_0t…`, `audseg_0t…`, `t_0s…`. */
export const CLAY_ID = /^[a-z]{1,8}_0[a-z0-9]+$/i;
/** A record in the client's CRM. */
export const SALESFORCE_ID = /^[0a][A-Za-z0-9]{2}[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/;

/** Digits, but a name ("SOC2", "Okta/Auth0", "B2B-SaaS"), or before more words a phrase with a small number ("top-10 banks"). */
function isName(value: string, wordFollows: boolean): boolean {
  if (NAMES.test(value)) return true;
  const parts = value.split(/[-/&+.,:'’]/).filter(Boolean);
  const named = parts.some((x) => NAMES.test(x));
  return parts.length > 1 && parts.every((x) => NAMES.test(x) || /^\p{L}+$/u.test(x) || ((named || wordFollows) && /^\d{1,3}$/.test(x)));
}

/** A run of `mixed` or more letters and digits together: what a generated token has and a hyphenated phrase or a name doesn't. */
export function looksGenerated(value: string, mixed = 10): boolean {
  if (PLACEHOLDER.test(value) || /^https?:\/\//i.test(value)) return false;
  return value.split(/[^A-Za-z0-9]+/).some((run) => (run.length >= mixed && /[0-9]/.test(run) && /[A-Za-z]/.test(run)) || run.length >= 28);
}

/** After "api key" and the like, an id-shaped value is the key. */
const isNamedKey = (value: string) => looksGenerated(value) || UUID.test(value);
/**
 * After a bare "key" or "token": longer than a Salesforce id (18 characters), and no plain UUID or Clay id, because
 * those are records. `0x…` is an address on a blockchain.
 */
const isBareKey = (value: string) => !CLAY_ID.test(value) && !/^0x[0-9a-f]+$/i.test(value) && (looksGenerated(value, 20) || (UUID.test(value) && /^[_-][A-Za-z0-9]{4}/.test(value.slice(36))));

/** How much a value looks like a password by itself: 3 `Summer2026!`, 2 `Winter2026`, 1 `hunter2`, 0 anything else. */
export function strength(raw: string, wordFollows = false): 0 | 1 | 2 | 3 {
  const value = raw.replace(/[.,;:?)\]'"’]+$/, "");
  const bare = value.replace(/!+$/, "");
  if (value.length < 6 || !/[0-9]/.test(value) || !/\p{L}/u.test(value)) return 0;
  if (PLACEHOLDER.test(value) || STAND_IN.test(value) || EMAIL_OR_LINK.test(value) || DESCRIBES.test(value) || QUANTITY.test(bare) || isName(bare, wordFollows)) return 0;
  if (CLAY_ID.test(value) || SALESFORCE_ID.test(value) || UUID.test(value) || /^\d[\d.,]*\p{L}{1,3}$/u.test(bare)) return 0;
  if (value.length >= 8 && /[!@#$%^&*?~]/.test(value)) return 3;
  if (value.length >= 8 && /\p{Ll}/u.test(value) && /\p{Lu}/u.test(value) && !/[-/_]/.test(value)) return 2;
  return /^[A-Za-z0-9]+$/.test(value) ? 1 : 0;
}

/** Whether the value after a word for password is one. `elsewhere`: the word wasn't English, so no plain word counts. */
function isPassword(g: Record<string, string | undefined>, elsewhere = false): boolean {
  const { value: raw = "", after = "", quote } = g;
  if (PLACEHOLDER.test(raw) || STAND_IN.test(raw)) return false;
  const value = raw.replace(/[.,;:)\]'’]+$/, "");
  const bare = value.replace(/[!?]+$/, "").replace(/^[#@&]/, "");
  if (value.length < 4 || EMAIL_OR_LINK.test(value) || DESCRIBES.test(bare)) return false;
  const wordFollows = /^[ \t]+[\p{L}\p{N}(]/u.test(after);
  const ends = !wordFollows || /[.,;)\]]$/.test(raw);
  const given = g.colon !== undefined || g.set !== undefined || (g.is !== undefined && g.plural === undefined);
  if (LETTERS.test(bare)) {
    // One plain word is a password only in its own quotes, or alone after "password:", with at most the rest of the login behind it. "Passwords are dead." is an idea.
    if (elsewhere || g.plural || g.newline || !given || NOT_A_PASSWORD.has(bare.toLowerCase()) || /^\p{Lu}{2,6}$/u.test(bare)) return false;
    if (quote) return /^["'”’]/.test(after) || /['’]$/.test(raw);
    const last = /^[ \t]*[.!]?$/.test(after) || (/[,;]$/.test(raw) && /^[ \t]*(?:user|login|e-?mail|url|site|host|thank|thx)/i.test(after));
    return g.colon !== undefined && last && !/(?:ed|ing|able|ible|less|ly|based)$/i.test(bare);
  }
  if (/^\d+$/.test(bare)) return given && !g.newline && !(elsewhere && bare.length < 6) && !(/^(?:19|20)\d\d$/.test(bare) && wordFollows);
  if (QUANTITY.test(bare) || isName(bare, wordFollows)) return false;
  if (given && !g.newline && !g.plural) return !(elsewhere && /^\d{1,2}[-]?\p{L}+$/u.test(bare));
  const s = strength(raw, wordFollows);
  return s === 3 || (s === 2 && ends) || (s === 1 && ends && g.beside === undefined && !g.plural);
}

/** The password in `creds: svc_clay …` or `login is ops / …`, as its place in `rest`. */
function loginValue(rest: string, creds: boolean): [start: number, end: number] | null {
  const words = [...rest.matchAll(/\S+/g)].slice(0, creds ? 6 : 4).filter((w) => !/^[-/|,:]+$/.test(w[0]));
  for (const [i, w] of words.slice(0, creds ? 5 : 2).entries()) {
    // `ops:Summer2026!` and `ops/Summer2026!` are both halves in one word.
    const inner = /^[^\s:/]{1,64}[:/](?=(.{8,}))/.exec(w[0]);
    const from = i === 0 ? (inner ? inner[0].length : -1) : 0;
    if (from < 0) continue;
    const s = strength(w[0].slice(from));
    const paired = from > 0 || /[/|:,-][ \t]*$/.test(rest.slice(0, w.index)) || /@/.test(words[0]![0]);
    if (s === 3 || (s === 2 && (creds || paired)) || (s === 1 && creds && words.length === 2)) return [w.index + from, w.index + w[0].length];
  }
  return null;
}

const PASSWORD_HEAD = new RegExp(`(?:^|\\s)${PASSWORD_WORD}s?$|^(?:${PASSWORD_ELSEWHERE_WORDS})$`, "iu");
const KEY_HEAD = /(?:^|[\s_-])(?:key|token|secret)$/i;

/** The secrets in a pasted table's column: a row of headings with "Password" or "API key" in it, then the rows under it. */
function* inColumns(text: string): Generator<{ kind: string; start: number; end: number }> {
  let at = 0;
  let head: { mark: string; cells: number; password: number; key: number } | null = null;
  for (const line of text.split("\n")) {
    const start = at;
    at += line.length + 1;
    if (line.length > 2_000) {
      head = null;
      continue;
    }
    if (head && line.includes(head.mark)) {
      const cells = line.split(head.mark);
      if (/^[\s|:-]+$/.test(line)) continue; // |---|---|
      let from = start;
      for (const [i, cell] of cells.entries()) {
        const value = cell.trim().replace(/^["'`*]+|["'`*]+$/g, "");
        const kind = i === head.password && strength(value) ? "a password" : i === head.key && isNamedKey(value) && !CLAY_ID.test(value) ? "an API key or token" : null;
        if (kind && (head.mark !== "," || cells.length === head.cells)) yield { kind, start: from, end: from + cell.length };
        from += cell.length + 1;
      }
      continue;
    }
    head = null;
    const mark = ["|", "\t", ","].find((m) => line.includes(m));
    if (!mark) continue;
    const names = line.split(mark).map((c) => c.trim().replace(/^["'`*]+|["'`*:]+$/g, ""));
    if (names.length > 20 || names.some((n) => n.length > 40)) continue;
    const password = names.findIndex((n) => PASSWORD_HEAD.test(n));
    const key = names.findIndex((n) => KEY_HEAD.test(n));
    if (password >= 0 || key >= 0) head = { mark, cells: names.length, password, key };
  }
}

/** Enough to refuse a text and to blank a command; a paste with more is one big secret. */
const MOST = 100;

/** Any shape's cue: one look for all of them, since most text has none. */
const ANY_CUE = new RegExp(SHAPES.flatMap(([cues]) => cues).map((cue) => cue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));

/**
 * Every secret `pasted` seems to hold, in the order the rules found them; of two at one place, the surer. Read as it is
 * written first, so reading past brackets can only find more.
 */
export function findSecrets(pasted: string): Finding[] {
  const text = plain(pasted);
  const bare = withoutBrackets(text);
  const found = secretsIn(text);
  if (bare !== text) for (const x of secretsIn(bare)) if (found.length < MOST && !found.some((y) => y.start < x.end && x.start < y.end)) found.push(x);
  return found;
}

/** The same, with every bracket read as part of the text. */
export function secretsIn(text: string): Finding[] {
  const lower = text.toLowerCase();
  const has = (...cues: readonly string[]) => cues.some((cue) => lower.includes(cue));
  const found: Finding[] = [];
  const add = (kind: string, certain: boolean, start: number, end: number) => {
    if (found.length < MOST && !found.some((x) => x.start < end && start < x.end)) found.push({ kind, certain, start, end, line: 0 });
  };
  /** The place of a match's value, which every rule here ends with. */
  const place = (m: RegExpMatchArray, value: string): [number, number] => [m.index! + m[0].length - value.length, m.index! + m[0].length];

  if (ANY_CUE.test(lower)) for (const [cues, shape, kind] of SHAPES) if (has(...cues)) for (const m of text.matchAll(shape)) add(kind, true, m.index, m.index + m[0].length);
  if (has("://")) for (const m of text.matchAll(URL_LOGIN)) if (!PLACEHOLDER.test(m[1]!) && !STAND_IN.test(m[1]!)) add("a URL with a password in it", true, m.index, m.index + m[0].length);
  if (has("authorization")) {
    for (const m of text.matchAll(AUTH_HEADER)) {
      const basic = m[1]!.toLowerCase() === "basic";
      if (basic ? holdsLogin(m[2]!) : looksGenerated(m[2]!)) add(basic ? "a password" : "a bearer token", true, ...place(m, m[2]!));
    }
  }
  if (has("curl")) {
    for (const m of text.matchAll(CURL_LOGIN)) {
      const [, user = "", password = ""] = m;
      if (password.length >= 3 && !PLACEHOLDER.test(password) && !STAND_IN.test(password)) add("a password", true, ...place(m, password));
      else if (!password && looksGenerated(user, 20)) add("an API key or token", true, ...place(m, `${user}:`)); // the key as the user, with no password
    }
  }

  if (has("bearer")) for (const m of text.matchAll(BEARER)) if (looksGenerated(m.groups!.value!)) add("a bearer token", false, ...place(m, m.groups!.value!));
  if (has("key", "token", "secret")) {
    for (const rule of [NAMED_KEY_VALUE, NAMED_KEY_FOR]) for (const m of text.matchAll(rule)) if (isNamedKey(m.groups!.value!)) add("an API key or token", false, ...place(m, m.groups!.value!));
  }
  if (has("key", "token")) for (const m of text.matchAll(BARE_KEY_VALUE)) if (isBareKey(m.groups!.value!)) add("an API key or token", false, ...place(m, m.groups!.value!));

  const [english, elsewhere, address, login] = [has("pass", "pw"), has(...PASSWORD_ELSEWHERE_CUES), has("@"), has("cred", "login", "log-in", "user")];
  if (english || elsewhere || address || login) {
    // A meeting's link and code open one call, not an account. What is taken out leaves its length and its line ends.
    const blank = (s: string) => s.replace(/[^\n]/g, " ");
    let said = has(...MEETING_HOSTS) ? text.replace(MEETING_LINK, (link) => LINKED.repeat(link.length)) : text;
    if (said !== text || has(...MEETING_CUES)) for (const code of MEETING_CODES) said = said.replace(code, blank);
    if (english) for (const m of said.matchAll(PASSWORD)) if (isPassword(m.groups!)) add("a password", false, ...place(m, m.groups!.value!));
    if (elsewhere) for (const m of said.matchAll(PASSWORD_ELSEWHERE)) if (isPassword(m.groups!, true)) add("a password", false, ...place(m, m.groups!.value!));
    if (english) for (const m of said.matchAll(USER_PASS)) if (strength(m.groups!.value!) >= 2) add("a password", false, ...place(m, m.groups!.value!));
    if (login) {
      for (const m of said.matchAll(LOGIN)) {
        const at = loginValue(m.groups!.rest!, m.groups!.creds !== undefined);
        const from = m.index + m[0].length;
        if (at) add("a password", false, from + at[0], from + at[1]);
      }
    }
    if (address) {
      for (const m of said.matchAll(EMAIL_THEN)) {
        const s = strength(m.groups!.value!);
        if (s === 3 || (s === 2 && /[/:|-]/.test(m.groups!.sep!))) add("a password", false, ...place(m, m.groups!.value!));
      }
    }
  }
  if ((english || elsewhere || has("key", "token", "secret")) && /[|\t,]/.test(text)) for (const x of inColumns(text)) add(x.kind, false, x.start, x.end);

  if (found.length) {
    const ends = [...text.matchAll(/\n/g)].map((m) => m.index);
    for (const x of found) x.line = 1 + ends.filter((end) => end < x.start).length;
  }
  return found;
}

/** `Basic …` is `user:password` in base64; "Authorization: Basic requirements" isn't. */
function holdsLogin(base64: string): boolean {
  try {
    return /^[\x20-\x7e]*:[\x20-\x7e]+$/.test(atob(base64));
  } catch {
    return false;
  }
}

/** Every kind of secret `text` holds, named for a person ("a Slack token"). Empty when there is none. */
export function secretKinds(text: string): string[] {
  return [...new Set(findSecrets(text).map((x) => x.kind))];
}

const inWords = (kinds: string[]) => (kinds.length === 1 ? kinds[0]! : `${kinds.slice(0, -1).join(", ")} and ${kinds.at(-1)}`);

/** "a password on line 3 and an API key or token on line 5": what was found and where, in the order of the text. */
export function whatAndWhere(found: readonly Finding[], most = 4): string {
  const lines = new Map<string, Set<number>>();
  for (const x of [...found].sort((a, b) => a.line - b.line)) lines.set(x.kind, (lines.get(x.kind) ?? new Set()).add(x.line));
  return inWords(
    [...lines].map(([kind, on]) => {
      const shown = [...on].slice(0, most).map(String);
      if (on.size > most) shown.push(`${on.size - most} more`);
      return `${kind} on line${on.size > 1 ? "s" : ""} ${inWords(shown)}`;
    }),
  );
}

/** The refusal's error code, in `--json`. */
export const SECRET_CODE = "contains_secret";

/** The flag that says a person or an agent has read the line and it holds no secret. */
export const NOT_A_SECRET = "--not-a-secret";

/** The command some words were typed in: what the person said about a secret in them, and what a refusal may print of it. */
export interface Vouched {
  /** Every flag as typed, so a command printed in its place keeps them (typed-flags.ts). */
  typed?: readonly TypedFlag[];
  /** `--not-a-secret`: they read the line, and it holds none. */
  notASecret?: boolean;
  goOn?: string;
  /** The words weren't typed: they are in a file, which `what` names, and stay there. What a person does next. */
  inFile?: string;
  /** Told which words `--not-a-secret` let through ("--comment"), for the play's record. Never the words. */
  used?: (what: string) => void;
}

/** Refused because the text holds a secret. The message never repeats it. */
export class SecretError extends FactoryError {
  readonly code = SECRET_CODE;
}

/**
 * Throws when `text` holds a password or key. Call it before anything is written. `what` starts the sentence: "This
 * idea". With `notASecret` only a certain finding is refused; `goOn` is the command that says so, where there is one.
 */
export function refuseSecrets(text: string | null | undefined, what: string, opts: Vouched = {}): void {
  const found = text ? findSecrets(text) : [];
  const certain = found.filter((x) => x.certain);
  if (!found.length) return;
  if (opts.notASecret && !certain.length) return opts.used?.(what);
  const told = opts.notASecret ? certain : found;
  // In one line of text its number says nothing, except where the person is asked to read it again.
  const holds = certain.length && !plain(text!).includes("\n") ? inWords([...new Set(told.map((x) => x.kind))]) : whatAndWhere(told);
  const onward = certain.length ? "" : opts.goOn ? ` If you have read it there and it is no secret, go on with ${NOT_A_SECRET}.\nnext: ${opts.goOn}` : " If it is no secret, say it in other words.";
  if (opts.inFile) throw new SecretError(`${what} looks like it holds ${holds}, so nothing was accepted. ${opts.inFile}${onward}`);
  throw new SecretError(`${what} looks like it holds ${holds}, so nothing was saved. Take it out and send the rest again; connect the tool in Clay instead, because agents never need its login.${onward}`);
}

/** One word or line a person typed, to show back in a message: safe to print, short, and never a secret. */
export function shownBack(typed: string, max = 80): string {
  if (findSecrets(typed).length) return "…";
  const line = printable(typed);
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

const FLAG = /^--[a-z][a-z-]*(?=$|=)/;

/** What was typed around the flag names of a command. */
const typedWords = (args: readonly string[]) => args.map((a) => a.replace(FLAG, "").replace(/^=/, "")).filter(Boolean);

/**
 * Refuses a command whose words hold a secret only when they are read together: "password:" in its --note and the
 * password in its value. `texts` are its words as they are saved, each refused by name where it is saved.
 */
export function refuseSplitSecret(args: readonly string[], texts: readonly (string | undefined)[], opts: Vouched): void {
  if (!texts.some((t) => t && findSecrets(t).length)) refuseSecrets(typedWords(args).join(" "), "This command", opts);
}

/** Whether the arguments of a command hold a secret, each by itself or together, also with a flag typed in between. */
export function holdsSecret(args: readonly string[]): boolean {
  const words = typedWords(args);
  return [args.join(" "), words.join(" "), ...words].some((text) => findSecrets(text).length > 0);
}

/**
 * An error's text without any secret that was typed in the command, however it got there: an id, a gate or a date gw
 * couldn't use is named in many messages, and in lower case in some.
 */
export function withoutTypedSecrets(message: string, args: readonly string[]): string {
  if (!holdsSecret(args)) return message;
  const typed = new Set<string>();
  for (const said of [args.join(" "), typedWords(args).join(" "), ...typedWords(args)]) {
    const text = plain(said);
    for (const x of findSecrets(said)) for (const part of [text.slice(x.start, x.end), ...text.slice(x.start, x.end).split(/\s+/)]) if (part.length > 3) typed.add(part);
  }
  const all = [...typed].sort((a, b) => b.length - a.length).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return all.length ? message.replace(new RegExp(all.join("|"), "gi"), "…") : message;
}

/** What stands where something was left out. */
export const HIDDEN = "…";

/** Words that turn a sentence round: "x-check: not found" must never read "x-check: … found". */
const TURNS = new Set("not no never none nothing nobody neither nor cannot can't won't don't doesn't isn't mustn't without unless except only must may nicht kein keine nie niemals ohne nur".split(" "));
const hide = (value: string) => value.split(/(\s+)/).map((w) => (/^\s*$/.test(w) || TURNS.has(w.toLowerCase().replace(/’/g, "'").replace(/^[("']+|[)"',.:;!?]+$/g, "")) ? w : HIDDEN)).join("").replace(/…(?:\s+…)+/g, HIDDEN);
/** `?key=…&next=…`: every value of a link's query, whatever its name. */
const QUERY_VALUE = /((?:[?&#]|\\u0026)(?:amp;)?[A-Za-z0-9_.~%[\]-]{1,80}=)([^\s&#"'<>\\)]+)/g;
/** A field that signs in, by its name: any `X-…` header, and names such as `Authorization`, `auth_token`, `api-key`. */
const SIGNS_IN = `(?:x-[a-z0-9-]{1,60}|(?:set-)?cookie|(?:[a-z0-9]{1,30}[-_]){0,4}(?:auth|authorization|token|api[-_]?key|access[-_]?key|secret|session(?:[-_]?id)?|signature|credentials?|passw(?:or)?d|pwd)(?:[-_][a-z0-9]{1,30}){0,3})`;
/** `"X-Auth": "…"`, also with its quotes escaped or as a pair. */
const QUOTED_FIELD = new RegExp(`(?<![A-Za-z0-9_-])((\\\\?["'])${SIGNS_IN}\\2\\s{0,5}(?::|=>?|,)\\s{0,5}b?)(?:(\\\\?["'])((?:(?!\\3)[^\\n]){0,4000})(\\3|$)|([^\\s,}\\])]{1,4000}))`, "gim");
/** `X-Auth: …` on a line of its own or in a sentence: with the word before a token (`Bearer …`), or the value alone on the next line. */
const BARE_FIELD = new RegExp(`(?<![A-Za-z0-9_?&#;-])(${SIGNS_IN}[ \\t]{0,5}(?:=>|:=|[:=])(?:[ \\t]{0,5}\\n(?=[ \\t]{0,20}(?=\\S{0,200}\\d)\\S{1,4000}[ \\t]*(?:\\n|$)))?[ \\t]{0,20})((?:bearer|basic|token|digest|apikey)[ \\t]{1,5})?([^\\s,;}\\])"']{1,4000})`, "gi");
/** `password "…"`, with nothing between the two. */
const SPACED_FIELD = /(?<![A-Za-z0-9_-])((?:pass(?:word|wd|phrase|code)|pwd|secret|token|(?:api|access)[ _-]?key)[ \t]{1,5}(["'`]))([^"'`\n]{1,400})(?=\2)/gi;
const COOKIES = /(?<![A-Za-z0-9_-])((?:set-)?cookie["']?[ \t]{0,5}[:=][ \t]{0,5})[\w.$-]{1,200}=[^\s;"'}]{0,4000}(?:;[ \t]{0,5}[\w.$-]{1,200}=[^\s;"'}]{0,4000}){0,200}/gi;
/** A generated run of letters and digits standing alone: a key that is missing, one Clay calls invalid, or a part of a link's path. */
const GENERATED = /(?<![A-Za-z0-9_~+=-])[A-Za-z0-9_~+=-]{16,4000}/g;

/** `user:password@host`, with or without `https://` before it. One pass over each word. */
const withoutLogins = (text: string) => text.replace(/[^\s"'<>]+/g, (word) => {
  const at = word.lastIndexOf("@");
  return at > 0 && word.slice(0, at).includes(":") && /[\w[]/.test(word[at + 1] ?? "") ? `${HIDDEN}${word.slice(at)}` : word;
});

/** `text` (as `plain` gives it) without what may sign in: a link's query, a login before a host, a field that holds a token, a generated key. Its lines stay. */
const signedOut = (text: string): string => withoutLogins(text)
  .replace(COOKIES, `$1${HIDDEN}`)
  .replace(QUOTED_FIELD, (_all, name: string, _q, quote: string | undefined, value: string | undefined, end: string | undefined, alone: string | undefined) => (quote ? `${name}${quote}${hide(value!)}${end || quote}` : `${name}${hide(alone!)}`))
  .replace(BARE_FIELD, (_all, name: string, _kind, value: string) => `${name}${hide(value)}`)
  .replace(SPACED_FIELD, (_all, name: string, _q, value: string) => `${name}${hide(value)}`)
  .replace(QUERY_VALUE, (_all, name: string, value: string) => `${name}${hide(value)}`)
  .replace(GENERATED, (x) => (looksGenerated(x, 16) && !UUID.test(x) && !CLAY_ID.test(x) && !SALESFORCE_ID.test(x) ? HIDDEN : x));

/**
 * An error Clay or a step gave, on one line and without what may sign in: a step's error often repeats the call it made.
 * Null when something that looks like a secret is left even so, or when nothing is left to read.
 */
export function masked(text: string): string | null {
  // The escape codes go first, whole: without its escape character, a window title in one would read as words.
  const shown = hideSecrets([oneLine(signedOut(plain(text.replace(ESCAPES, ""))))])[0] ?? null;
  return shown?.includes(HIDDEN) && !/[\p{L}\p{N}]/u.test(shown) ? null : shown;
}

/** The lines of a file, each as it is written, but without what may sign in and without control characters. As many lines as were given. */
export function maskedLines(lines: readonly string[]): string[] {
  const clean = lines.map((l) => visible(l.replaceAll("\t", "    ")));
  let text = signedOut(plain(clean.join("\n")));
  // What the rules for typed secrets still find goes too, wherever it stands; a line break in it stays.
  for (let again = 0, found = findSecrets(text); found.length && again < 5; again++, found = findSecrets(text)) {
    for (const x of [...found].sort((a, b) => b.start - a.start)) text = `${text.slice(0, x.start)}${text.slice(x.start, x.end).split("\n").map((part) => (part ? HIDDEN : "")).join("\n")}${text.slice(x.end)}`;
  }
  const out = text.split("\n");
  // A line nothing was taken from keeps its own dashes and spaces.
  return clean.map((l, i) => (out[i] === plain(l) ? l : out[i] ?? HIDDEN));
}

/** An error as it may be saved and shown: on one line, without control characters. What looks like a secret is never kept. */
export const errorShown = (text: string): string => masked(text) ?? "its error holds what looks like a secret, so it isn't shown here";

/**
 * The arguments of a command to show back, null for each that may hold a secret. Once there is one, which words belong
 * to it is a guess: only flag names, a gate, a question id, and the command with the client or play it starts with are kept.
 */
export function hideSecrets(args: readonly string[]): (string | null)[] {
  if (!holdsSecret(args)) return [...args];
  const start = args.findIndex((a, i) => i > 2 || !/^[a-z][a-z0-9-]*(?:\/[a-z0-9-]+)?$/.test(a) || (i === 2 && !a.includes("/")));
  const first = start < 0 ? args.length : start;
  const safe = holdsSecret(args.slice(0, first)) ? 0 : first;
  return args.map((a, i) => (i < safe || a.replace(FLAG, "") === "" || /^(?:[AB]|Q\d{1,3})$/.test(a) ? a : null));
}
