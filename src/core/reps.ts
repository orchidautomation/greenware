import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type ClayCallResult, clayxReads } from "../clay/clayx.ts";
import { writeSignedRecord } from "./artifacts.ts";
import type { ClientPart, ReadBack, SheetFact, SheetSection } from "./client-facts.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, sha256, writeAtomic } from "./fsutil.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { refuseInStage } from "./questions.ts";
import { visible } from "./reasons.ts";
import type { ClientConfig } from "./schemas.ts";
import { withClientLock } from "./standards.ts";
import { normalizeSuppressionEmail } from "./suppression.ts";

/**
 * A client's sales reps (ORCHID-772): one list of who each CRM owner ID is, confirmed once by a person and used by every
 * play that hands something to a rep.
 *
 * `clients/<id>/reps/reps.json` is signed, and written only here, under the client's lock. `who.py` beside it is the code
 * step the list becomes in a workflow (WHO_NODE), generated so Build copies it and types no address itself. Its `send_to`
 * is the only value a send may be addressed to, and it is empty unless that person may get the row.
 *
 * The folder holds staff contact details. The factory's .gitignore keeps it out of git, a stage sees only its own
 * client's, and events and decisions name owner IDs, never people.
 */

/** The workflow step that decides who gets a row. A draft may have several, each named so and then ": <what for>". */
export const WHO_NODE = "[GREENWARE] who gets this";
/** The same code before the CRM lookup, for whom to look up: the owner, or who takes over. */
export const isWho = (name: string): boolean => name === WHO_NODE || name.startsWith(`${WHO_NODE}: `);
export const FIND_NODE = "[GREENWARE] who to look up";
export const REPS_DIR = "reps";
const REPS_FILE = "reps.json";
export const WHO_CODE = "who.py";
/** The same for a workflow that uses no CRM, so nothing can say whether somebody left. */
export const WHO_CODE_NO_CRM = "who-no-crm.py";
/** What the step gives, all text. `send_to` (the CRM ID) and `send_to_email` are "" unless the row may go to that person; `reason` then says why. */
export const WHO_OUTPUTS = { send_to: "string", send_to_email: "string", rep_name: "string", took_over_from: "string", look_up: "string", reason: "string" } as const;

const OwnerId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "a CRM owner ID is letters, digits, _ or -");
const Rep = z.object({
  ownerId: OwnerId,
  /** Null only for someone who left and whom nobody named. */
  name: z.string().min(1).nullable(),
  email: z.string().min(3).nullable(),
  status: z.enum(["active", "left"]),
  /** Who gets the accounts of someone who left. */
  replacedBy: OwnerId.optional(),
  /** What Clay said otherwise when this was confirmed: whom it named (`whoKey`), and what stood behind it (`Behind`). A person has settled that much, so it is asked again only once more stands behind it. */
  despite: z.array(z.object({ who: z.string(), by: z.array(z.string()) })).optional(),
  /** Clay had a user linked to this owner ID who is this person, when it was confirmed. */
  linked: z.literal(true).optional(),
  /** The person who confirmed this entry, and when. */
  by: z.string().min(1),
  at: z.string().min(1),
}).refine((r) => r.status === "left" || (r.name && r.email), { message: "an active rep needs a name and a work email" });
export type Rep = z.infer<typeof Rep>;

const Count = z.number().int().nonnegative();
/** What one source says of an owner: so many deals, whose own owner fields hold it, or one Clay user linked to the owner ID. */
const OwnerSays = z.object({
  name: z.string().min(1).optional(),
  email: z.string().min(3).optional(),
  won: Count,
  open: Count,
  /** Set for a Clay user: how Clay has them. */
  user: z.enum(["active", "not active", "unknown"]).optional(),
});
type OwnerSays = z.infer<typeof OwnerSays>;

const FoundOwner = z.object({
  ownerId: OwnerId,
  won: Count,
  open: Count,
  /** How many companies have them as the owner, where that is what Clay holds (`found.source`), and how many of those have a won or an open deal, where that was counted. Companies, never deals: `won` and `open` are 0 then. */
  companies: z.object({ all: Count, won: Count.optional(), open: Count.optional() }).optional(),
  /** Who Clay says this is, when all it says agrees: a proposal until a person confirms it. */
  name: z.string().min(1).optional(),
  email: z.string().min(3).optional(),
  from: z.string().min(1).optional(),
  /** Whether Clay has them as an active user. Without it nobody knows whether they still work there. */
  active: z.literal(true).optional(),
  /** Everything Clay says of who this is, one entry for each source and value. */
  says: z.array(OwnerSays).optional(),
});
export type FoundOwner = z.infer<typeof FoundOwner>;

export const RepsRecord = z.object({
  reps: z.array(Rep),
  /** What the last read of the client's deals found. Null before one worked. */
  found: z.object({ at: z.string().min(1), owners: z.array(FoundOwner), noOwner: z.number().int().nonnegative(), partial: z.boolean(), /** Clay answered for every one of its users, so one that isn't there is gone. */ users: z.literal(true).optional(),
    /** The company field the owners were read from, for a client whose deals in Clay have no owner. `dealFields`: the fields those deals do have. */
    source: z.object({ field: z.string().min(1), label: z.string().min(1), dealFields: z.array(z.string()) }).optional() }).nullable(),
  /** Every version of who.py, oldest first, with whose work goes to whom in it, so a draft built on an older one can be judged. */
  versions: z.array(z.object({ hash: z.string().min(1), at: z.string().min(1), receives: z.array(z.object({ ownerId: OwnerId, to: OwnerId, name: z.string().min(1), email: z.string().min(3) })) })),
  mac: z.string().optional(),
});
export type RepsRecord = z.infer<typeof RepsRecord>;

const EMPTY: RepsRecord = { reps: [], found: null, versions: [] };
const dirOf = (f: Factory, clientId: string) => join(clientDir(f, clientId), REPS_DIR);

/** The client's reps. A file that was edited or can't be read stops whoever needs it: it never counts as "no reps". */
export function loadReps(f: Factory, clientId: string): RepsRecord {
  const path = join(dirOf(f, clientId), REPS_FILE);
  if (!existsSync(path)) return EMPTY;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const parsed = RepsRecord.safeParse(raw);
    if (parsed.success && verifyRecord(f.root, raw)) return parsed.data;
  } catch {
    /* not JSON: the same answer */
  }
  throw new FactoryError(`clients/${clientId}/${REPS_DIR}/${REPS_FILE} was edited by hand or isn't this factory's, so it isn't used. Put back the file as Greenware last wrote it, from a backup. Deleting it instead loses every confirmed rep: each has to be confirmed again (gw client reps ${clientId}), and every play already built has to go back to Build before it can be published`);
}

/** One ID for one owner: Salesforce writes the same ID with 15 characters or with 18. */
export const ownerKey = (id: string): string => (/^005[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(id) ? id.slice(0, 15) : id);
const sameOwner = (a: string, b: string) => ownerKey(a) === ownerKey(b);
export const repOf = (reps: readonly Rep[], ownerId: string): Rep | undefined => reps.find((r) => sameOwner(r.ownerId, ownerId));
export const repName = (r: Pick<Rep, "name" | "ownerId">): string => r.name ?? `owner ${r.ownerId}`;

/** Who gets a rep's accounts: the rep, the one named to take over, or nobody and why. It never goes past the person named. */
export function handsTo(reps: readonly Rep[], rep: Rep): { to: Rep } | { held: string } {
  if (rep.status === "active") return { to: rep };
  const next = rep.replacedBy ? repOf(reps, rep.replacedBy) : undefined;
  if (!next) return { held: `${repName(rep)} left and nobody is named to take over` };
  return next.status === "active" ? { to: next } : { held: `${repName(rep)} left, and so did ${repName(next)}, who was to take over` };
}

/** The reps who left and whose accounts reach nobody. */
export const heldReps = (reps: readonly Rep[]): { rep: Rep; why: string }[] => reps.flatMap((rep) => {
  const h = handsTo(reps, rep);
  return "held" in h ? [{ rep, why: h.held }] : [];
});

/** Owners of won or open deals that no entry covers, the busiest first. What Clay calls one counts only when it reads as a name: "Sam Idris (left)" is a question for a person. */
export const unknownOwners = (r: RepsRecord): FoundOwner[] => (r.found?.owners ?? []).filter((o) => !repOf(r.reps, o.ownerId))
  .map((o) => (o.name && notAName(o.name) ? { ownerId: o.ownerId, won: o.won, open: o.open, ...(o.companies ? { companies: o.companies } : {}), ...(o.says ? { says: o.says } : {}) } : o));

// ---------------------------------------------------------------------------------------------------------------------
// What Clay says of who an owner is

const flat = (x: string | null | undefined): string => (x ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/** One person Clay names for an owner ID, with every source that does. */
export interface Candidate {
  name: string | null;
  email: string | null;
  won: number;
  open: number;
  /** Clay users linked to the owner ID who are this person. */
  users: number;
  /** One of those is active in Clay, or is there and isn't. */
  active: boolean;
  gone: boolean;
  /** Nothing in Clay names them any more as a user, and one did when they were confirmed. */
  missing?: true;
}

/** Everybody Clay names for this owner. One that gives only a name or only an address is the one other person it fits, if it fits just one. */
export function candidatesOf(o: Pick<FoundOwner, "says">): Candidate[] {
  const out: Candidate[] = [];
  const add = (c: Candidate, x: OwnerSays) => { c.won += x.won; c.open += x.open; c.users += x.user ? 1 : 0; c.active ||= x.user === "active"; c.gone ||= x.user === "not active"; };
  const whole = (x: OwnerSays) => (x.name && x.email ? 0 : 1);
  for (const x of [...(o.says ?? [])].sort((a, b) => whole(a) - whole(b))) {
    const same = out.filter((c) => flat(c.name) === flat(x.name) && c.email === (x.email ?? null));
    const fits = same.length || !whole(x) ? same : out.filter((c) => c.name && c.email && (x.name ? flat(c.name) === flat(x.name) : c.email === x.email));
    const c = fits.length === 1 ? fits[0]! : { name: x.name ?? null, email: x.email ?? null, won: 0, open: 0, users: 0, active: false, gone: false };
    add(c, x);
    if (fits.length !== 1) out.push(c);
  }
  return out.sort((a, b) => b.won + b.open - (a.won + a.open) || b.users - a.users);
}

/** A name as Clay has it. Anybody may have typed it, so one that isn't a name stands in quotes, without what a command or a sentence is made of. */
const nameSaid = (name: string): string => (notNameLike(name) ? `"${name.slice(0, 80).replace(/[^\p{L}\p{M}\p{N} .,'’()-]+/gu, " ").replace(/\s+/g, " ").trim()}"` : name);
const personOf = (c: Pick<Candidate, "name" | "email">): string => [c.name && nameSaid(c.name), c.email].filter(Boolean).join(", ");
const sourcesOf = (c: Candidate): string => {
  const deals = [...(c.won ? [plural(c.won, "won deal")] : []), ...(c.open ? [plural(c.open, "open deal")] : [])].join(" and ");
  if (c.missing) return "Clay no longer has a user for them";
  return [deals, c.users ? `${c.users === 1 ? "Clay's user link" : `${c.users} Clay users linked to this ID`}${c.gone ? ", not active in Clay" : ""}` : ""].filter(Boolean).join("; ");
};
/** Who Clay names, each with the deals and the user link that say so. */
export const candidatesLine = (all: readonly Candidate[]): string => all.map((c) => `${personOf(c)} (${sourcesOf(c)})`).join("; ");
/** Whether what Clay says of an owner needs a person: it names several people, or one it no longer has as active. */
const inDoubt = (all: readonly Candidate[]): boolean => all.length > 1 || all.some((c) => c.gone);
/** Everybody Clay names for an owner nobody has confirmed, when it names more than one or somebody who isn't active there; else none. */
export const doubtOf = (o: Pick<FoundOwner, "says">): Candidate[] => { const all = candidatesOf(o); return inDoubt(all) ? all : []; };

/** The one person Clay names for an owner with only a name or only an address, as it can be shown: whoever confirms them gives the rest. Null when it names nobody, several, or all of it. */
export function partlySaid(o: FoundOwner): { name: string | null; email: string | null; says: string } | null {
  const all = candidatesOf(o);
  return all.length === 1 && !inDoubt(all) && !(o.name && o.email) ? { name: all[0]!.name && nameSaid(all[0]!.name), email: all[0]!.email, says: candidatesLine(all) } : null;
}

/** Why Clay names nobody for some owners who aren't on the list, for the person who is asked who they are; null when it names somebody for each. */
export function namelessLine(r: RepsRecord): string | null {
  const n = unknownOwners(r).filter((o) => !candidatesOf(o).length);
  if (!n.length) return null;
  const them = n.length === 1 ? "that ID" : "those IDs";
  return `Clay gave no name for ${n.length === 1 ? `owner ${n[0]!.ownerId}` : `${n.length} ${ownerWord(r.found)}s`}: ${r.found!.source ? "Greenware reads only the owner's ID from a company" : "the deals it holds have only the owner's ID"}, and ${r.found!.users ? `none of its users is linked to ${them}` : `it couldn't say whether one of its users is linked to ${them}`}. The CRM has the names, but Clay reads them only in a workflow step, and running one isn't free, so Greenware asks you`;
}

/** What an owner owns in Clay, as the person is asked about them. */
export const ownerWord = (found: RepsRecord["found"]): string => (found?.source ? "account owner" : "deal owner");

const whoKey = (c: Candidate): string => `${flat(c.name)}|${c.email ?? ""}`;
/** What stands behind a person Clay names: deals, most of the deals that name anybody, a Clay user, one it has as not active, or a user that is gone. */
type Behind = "deals" | "most deals" | "user" | "not active" | "no user";
const behind = (c: Candidate, all: readonly Candidate[]): Behind[] => {
  const deals = c.won + c.open;
  return [...(deals ? ["deals" as const] : []), ...(deals * 2 > all.reduce((n, x) => n + x.won + x.open, 0) ? ["most deals" as const] : []), ...(c.users ? ["user" as const] : []), ...(c.gone ? ["not active" as const] : []), ...(c.missing ? ["no user" as const] : [])];
};
const samePerson = (rep: Pick<Rep, "name" | "email">, c: Candidate): boolean => (c.email && rep.email ? c.email === rep.email : !!c.name && !!rep.name && flat(c.name) === flat(rep.name));
/** Whom Clay names that isn't who the list says. An address settles who somebody is; without one on both sides, the name does. */
const otherThan = (rep: Rep, all: readonly Candidate[]): Candidate[] => all.filter((c) =>
  (c.email && rep.email ? c.email !== rep.email : !!c.name && !!rep.name && flat(c.name) !== flat(rep.name)) || (c.gone && rep.status === "active"));

type Found = RepsRecord["found"];
/** Everything Clay says of an owner that isn't what the list says of this rep, each with what stands behind it. */
function againstList(rep: Rep, found: Found): { c: Candidate; by: Behind[] }[] {
  const o = found?.owners.find((x) => sameOwner(x.ownerId, rep.ownerId));
  if (!o) return [];
  const all = candidatesOf(o);
  // A user is missed only when Clay answered for all of them: a read that failed says nothing.
  const missing: Candidate[] = rep.linked && rep.status === "active" && found!.users && !all.some((c) => c.users && samePerson(rep, c)) ? [{ name: rep.name, email: rep.email, won: 0, open: 0, users: 0, active: false, gone: false, missing: true }] : [];
  return [...otherThan(rep, all), ...missing].map((c) => ({ c, by: behind(c, all) }));
}
/** What of it a person has already settled: the same person, with nothing new behind them. */
const isSettled = (rep: Pick<Rep, "despite">, x: { c: Candidate; by: Behind[] }): boolean => !!rep.despite?.some((d) => d.who === whoKey(x.c) && x.by.every((b) => d.by.includes(b)));

/** Reps on the list of whom Clay now says something else than they were confirmed with, or more than before. What a person settled isn't among it. */
export const changedReps = (r: RepsRecord): { rep: Rep; now: Candidate[] }[] => r.reps.flatMap((rep) => {
  const now = againstList(rep, r.found).filter((x) => !isSettled(rep, x)).map((x) => x.c);
  return now.length ? [{ rep, now }] : [];
});

// ---------------------------------------------------------------------------------------------------------------------
// The workflow step

/**
 * The step's code. It alone decides who gets a row: `send_to` holds the owner, or who takes over, and only when the CRM's
 * answer is about that same person and says they are active. Whatever is missing or unclear leaves it empty, with the reason.
 */
export function whoCode(reps: readonly Rep[], asksCrm = true): string {
  const rows = [...reps].sort((a, b) => (a.ownerId < b.ownerId ? -1 : 1)).map((rep) => {
    const h = handsTo(reps, rep);
    const out = "to" in h ? [h.to.ownerId, h.to.email!, h.to.name!, h.to === rep ? "" : repName(rep), ""] : ["", "", "", "", `held: ${h.held}`];
    return `    ${JSON.stringify(ownerKey(rep.ownerId))}: (${out.map((x) => JSON.stringify(x)).join(", ")}),`;
  });
  return `# ${WHO_NODE}
# Generated by Greenware from the client's rep list. Copy it unchanged: only a person changes who gets what (gw client reps).
${asksCrm ? CRM_LINE : NO_CRM_LINE}
REPS = {
    # owner ID: who gets it (ID, email, name), who they took over from, why nobody does
${rows.join("\n")}
}

def _key(value):
    if isinstance(value, (list, tuple)):
        value = value[0] if len(value) == 1 else None
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    key = "" if value is None else str(value).strip()
    return key[:15] if key.startswith("005") and key.isalnum() and len(key) == 18 else key

def _active(answer, key):
    """True or False when the CRM's answer says so of this very person, else None."""
    said, rest = [], [answer]
    while rest:
        x = rest.pop()
        if isinstance(x, dict):
            if key in (_key(x.get("Id")), _key(x.get("id"))):
                for name, active in (("IsActive", "true"), ("archived", "false")):
                    if name in x:
                        word = str(x[name]).strip().lower()
                        said.append(word == active if word in ("true", "false") else None)
            rest.extend(x.values())
        elif isinstance(x, (list, tuple)):
            rest.extend(x)
    return None if not said or None in said else all(said)

def _get(context, name):
    try:
        return context.get_input(name)
    except Exception:
        return None

# look_up is never empty: with nobody to ask about it is an ID that matches nobody, so the lookup finds nothing and doesn't fail.
def handler(context):
    key = _key(_get(context, "owner_id"))
    to, email, name, before, reason = REPS.get(key) or ("", "", "", "", "held: owner " + key + " isn't on the client's rep list" if key else "held: this record has no owner")
    answer = _get(context, "crm")
    if to and CRM and answer is None:
        reason = "not decided yet: ask the CRM about owner " + to
    elif to and CRM:
        failed = isinstance(answer, dict) and answer.get("success") is False
        active = None if failed else _active(answer, _key(to))
        if active is not True:
            reason = "held: the CRM " + ("says owner " + to + " isn't active" if active is False else "didn't say whether owner " + to + " is active")
    sends = bool(to) and not reason
    return {"send_to": to if sends else "", "send_to_email": email if sends else "", "rep_name": name if sends else "", "took_over_from": before if sends else "", "look_up": to or ("0" if (key or next(iter(REPS), "")).isdigit() else "000000000000000AAA"), "reason": reason}
`;
}
const CRM_LINE = "CRM = True";
const NO_CRM_LINE = "CRM = False";
/** Whether a step's code goes by the list alone. */
export const trustsList = (code: string): boolean => code.includes(`\n${NO_CRM_LINE}`);

/** One hash for one list, with or without the CRM. */
export const codeHash = (code: string): string => sha256([code.replace(/\r\n/g, "\n").replace(`\n${NO_CRM_LINE}\n`, `\n${CRM_LINE}\n`).trim()]);
/** The hash of the code the list makes now, or null before there is a list. */
export const currentRepsHash = (r: RepsRecord): string | null => r.versions.at(-1)?.hash ?? null;

/** Write the list and its code step together. Only inside the client's lock. */
function save(f: Factory, clientId: string, next: Omit<RepsRecord, "versions" | "mac">, before: RepsRecord): RepsRecord {
  const dir = dirOf(f, clientId);
  const code = whoCode(next.reps);
  const hash = codeHash(code);
  const receives = next.reps.flatMap((r) => { const h = handsTo(next.reps, r); return "to" in h ? [{ ownerId: r.ownerId, to: h.to.ownerId, name: h.to.name!, email: h.to.email! }] : []; });
  const versions = currentRepsHash(before) === hash ? before.versions : [...before.versions, { hash, at: nowIso(), receives }];
  // Written once, with the folder: a person who decides to commit the list deletes it, and it stays deleted.
  if (!existsSync(dir)) writeAtomic(join(dir, ".gitignore"), "*\n");
  const { mac: _, ...record } = writeSignedRecord(f, join(dir, REPS_FILE), "reps.json", { reps: next.reps, found: next.found, versions });
  writeAtomic(join(dir, WHO_CODE), code);
  writeAtomic(join(dir, WHO_CODE_NO_CRM), whoCode(next.reps, false));
  return record;
}

// ---------------------------------------------------------------------------------------------------------------------
// What a person says about a rep

export interface RepSaid {
  ownerId: string;
  name: string | null;
  email: string | null;
  status: "active" | "left";
  /** Whoever takes over, as typed. */
  next: string | null;
}

export const REP_FORM = '"Riley Novak, riley@acme.example, active", or for someone who left "left, Riley Novak takes over"';
const LEFT = /^(?:(?:has|they|they've|she|he)\s+)*left(?:\s+(?:the\s+)?(?:company|team))?$/i;
const TAKES_OVER = /^(?:(?:replaced|covered)\s+by\s+|now\s+)?(.+?)(?:\s+(?:takes?|taking|took)\s+over)?$/i;
const NOBODY = /^(?:nobody|no[\s-]?one|none|hold(?:\s+(?:their|the|all))?(?:\s+(?:accounts?|work|rows|deals))?)$/i;
const clean = (s: string) => visible(s).replace(/\s+/g, " ").trim().replace(/^["'`]+|["'`.]+$/g, "").trim();

/** Words that say someone is gone, or that nobody is sure. In a name they may still be a surname, which quotes settle. */
const GONE_OR_UNSURE = /(?<![\p{L}\p{M}])(?:left|leav(?:e|es|ing)|gone|quit|resign(?:ed|s|ing)?|retir(?:ed|es|ing)|fired|former(?:ly)?|ex|inactive|disabled|deactivated|departed|terminated|vacant|vacancy|unsure|unknown|unclear|tb[acd]|maybe|perhaps|possibly|probably|ask|check|nobody|none|no|not|until|since|hold|held|longer|anymore|away|sabbatical|secondment|someone|whoever|unassigned|replaced|replacement|temp|temporary|interim)(?![\p{L}\p{M}])/iu;
const NAME = /^\p{L}(?:[\p{L}\p{M}.'’·・]|[-–](?=\p{L})| (?=\p{L}))*$/u;
/** Why this can't be a name whatever anybody says of it, or null. */
const notNameLike = (name: string): string | null => (name.length > 80 ? "is too long for a name" : NAME.test(name) ? null : "holds more than a name (letters, spaces, hyphens and apostrophes)");
/** Why this isn't taken for the name of someone who works there, or null. */
const notAName = (name: string): string | null => notNameLike(name) ?? (GONE_OR_UNSURE.test(name) ? `says "${GONE_OR_UNSURE.exec(name)![0]}"` : null);

/** What a person's words say in full: these words, and no others, save it as it reads. */
export function repWords(s: RepSaid): string {
  if (s.status === "active") return `${notAName(s.name!) ? `"${s.name}"` : s.name}, ${s.email}, active`;
  return [s.name, s.email, "left", `${s.next ?? "nobody"} takes over`].filter(Boolean).join(", ");
}
const same = (a: string, b: string) => { const flat = (s: string) => visible(s).replace(/\s+/g, " ").trim().replace(/\.$/, "").toLowerCase(); return flat(a) === flat(b); };
/** Whether the words already say everything they save, so there is nothing to show back. */
export const saysInFull = (s: RepSaid, words: string): boolean => same(repWords(s), words);
/** What saving it would mean, as it is shown before anything is: what happens to the person's work comes first. */
export const repReading = (s: RepSaid): string => (s.status === "active"
  ? `${s.name} still works there and gets the work, at ${s.email} (owner ${s.ownerId})`
  : `${s.name ?? `owner ${s.ownerId}`} left, and ${s.next ? `${s.next} gets their work` : "nobody gets their work: it is held"}${s.name ? ` (owner ${s.ownerId})` : ""}`);

/** One rep in a person's words: a name and a work email, or that they left and who takes over. Never guesses at the rest. */
export function readRep(ownerId: string, text: string): RepSaid {
  const bad = (why: string): never => { throw new FactoryError(`Owner ${ownerId}: ${why}. Write ${REP_FORM}.`); };
  if (!OwnerId.safeParse(ownerId).success) throw new FactoryError(`"${visible(ownerId).slice(0, 70)}" isn't a CRM owner ID (letters, digits, _ or -).`);
  const blank = /<[^<>@]*>/.exec(text);
  if (blank) bad(`${blank[0]} is a blank to fill in, so nothing was saved`);
  // "left; Riley" can't reach here from a gate, where a semicolon ends an answer, but "Name <address>" can.
  const typed = text.replace(/<([^<>\s]+@[^<>\s]+)>/g, ", $1").split(",");
  const parts = typed.map(clean).filter(Boolean);
  const at = parts.findIndex((p) => LEFT.test(p));
  const who = (at < 0 ? parts : parts.slice(0, at)).filter((p) => !/^active$/i.test(p));
  const emails = who.filter((p) => p.includes("@"));
  const names = who.filter((p) => !p.includes("@"));
  if (emails.length > 1 || names.length > 1) bad("that is more than one name or address");
  const email = emails[0] ? normalizeSuppressionEmail(emails[0]) : null;
  if (emails[0] && !email) bad(`"${emails[0]}" isn't an email address`);
  const name = names[0] ?? null;
  const odd = name ? notNameLike(name) : null;
  if (odd) bad(`"${name!.slice(0, 80)}" ${odd}`);
  if (at < 0) {
    if (!name || !email) bad(`${name ? "the work email" : email ? "the name" : "the name and work email"} is missing`);
    const said: RepSaid = { ownerId, name, email, status: "active", next: null };
    const doubt = notAName(name!);
    if (doubt && !typed.some((p) => same(p, `"${name}"`))) throw new FactoryError(`Owner ${ownerId}: "${name}" ${doubt}, and that would save them as active, so nothing was saved. If they left, write "left, Riley Novak takes over" or "left, nobody takes over". If it is the full name of someone who works there, put it in quotes: ${ownerId} = ${repWords(said)}`);
    return said;
  }
  const after = parts.slice(at + 1);
  if (after.length > 1) bad("one person takes over");
  const next = after[0] ? TAKES_OVER.exec(after[0])![1]! : null;
  return { ownerId, name, email, status: "left", next: next && NOBODY.test(next) ? null : next };
}

/** What every surface shows before it saves words that don't say it in full. */
export const readsAs = (said: readonly RepSaid[]): string => said.map(repReading).join("; ").replace(/^owner/, "Owner");

/** The list with what a person said laid over it. Throws, changing nothing, when it can't be used as said. Only a difference that was there to see (`seen`) is settled by it. */
function withSaid(reps: readonly Rep[], found: Found, said: readonly RepSaid[], by: string, seen: Found = found): Rep[] {
  const at = nowIso();
  const out = [...reps];
  const put = (rep: Rep) => {
    const i = out.findIndex((r) => sameOwner(r.ownerId, rep.ownerId));
    if (i < 0) out.push(rep);
    else out[i] = rep;
  };
  for (const s of said) {
    if (said.filter((x) => sameOwner(x.ownerId, s.ownerId)).length > 1) throw new FactoryError(`Owner ${s.ownerId} is there twice. Say each owner once.`);
    const was = repOf(out, s.ownerId);
    const o = found?.owners.find((x) => sameOwner(x.ownerId, s.ownerId));
    const rep: Rep = { ownerId: was?.ownerId ?? s.ownerId, name: s.name ?? was?.name ?? o?.name ?? null, email: s.email ?? was?.email ?? o?.email ?? null, status: s.status, by, at };
    const linked = !!o && candidatesOf(o).some((c) => c.users && samePerson(rep, c));
    // Whether a user is missed is asked of the rep as they were: whoever confirms them again has seen that.
    const despite = againstList(was?.linked ? { ...rep, linked: true } : rep, seen).map(({ c, by: kinds }) => ({ who: whoKey(c), by: kinds }));
    const kept = despite.some((d) => d.by.includes("no user"));
    put({ ...rep, ...(despite.length ? { despite } : {}), ...(linked || (was?.linked && samePerson(was, { name: rep.name, email: rep.email } as Candidate) && !kept) ? { linked: true as const } : {}) });
  }
  for (const s of said) {
    if (!s.next) continue;
    const typed = s.next.toLowerCase();
    const fits = out.filter((r) => sameOwner(r.ownerId, s.next!) || r.email === typed || r.name?.toLowerCase() === typed);
    const next = fits[0];
    if (fits.length > 1) throw new FactoryError(`"${s.next}" is the name of ${fits.length} reps on the list. Say who takes over by owner ID or email.`);
    if (!next) throw new FactoryError(`"${s.next}" isn't on the rep list, so nobody can take over from owner ${s.ownerId} yet. Add them first, with their owner ID, name and work email.`);
    if (sameOwner(next.ownerId, s.ownerId)) throw new FactoryError(`Owner ${s.ownerId} can't take over from themselves. Name someone else.`);
    if (next.status === "left") throw new FactoryError(`${repName(next)} left too, so they can't take over from owner ${s.ownerId}. Name someone who is active.`);
    put({ ...repOf(out, s.ownerId)!, replacedBy: next.ownerId });
  }
  return out;
}

/** What a new rep list means for one play that hands work to reps. */
export interface AffectedPlay {
  /** `client/play` */
  play: string;
  /** `published` and `built` hold the earlier list, `unknown` holds it and may be published, `building` may hold either, and `waiting` will be built with the new one. */
  state: "published" | "unknown" | "built" | "building" | "waiting";
  /** It hands some work to somebody who shouldn't get it now. */
  sendsToEarlier: boolean;
  /** What happens to it, in a line for a person. */
  says: string;
  /** What to run now, when there is something. For a published play it starts a new one: nothing here changes or stops a live workflow. */
  command: string | null;
}

/** One play a changed list means something for, as every surface prints it. */
export const playLine = (x: AffectedPlay): string => `${x.says}${x.command ? `: ${x.command}` : ""}`;

/** What a save changed, for whoever is told about it. */
export interface RepsSaved {
  record: RepsRecord;
  /** The plays the new list means something for. Each was told, in its own log. */
  plays: AffectedPlay[];
  /** What Clay says otherwise that this save settled, a line for each: it isn't asked again unless more stands behind it. */
  settled: string[];
  /** Both in lines to print, each play with its command. */
  after: string[];
}

/** Save what a person said about these reps, each confirmed by them now, and tell the plays that hand work to them. `from`: the play whose gate they said it at, which needs no telling. `seen`: what Clay had said when they said it, where that was read again since. */
export function saveReps(f: Factory, clientId: string, said: readonly RepSaid[], by: string, from?: string, seen?: Found): RepsSaved {
  refuseInStage("Who a client's reps are");
  loadClient(f, clientId);
  const { before, record, changed } = withClientLock(f, clientId, () => {
    const before = loadReps(f, clientId);
    const record = save(f, clientId, { reps: withSaid(before.reps, before.found, said, by, seen === undefined ? before.found : seen), found: before.found }, before);
    return { before, record, changed: currentRepsHash(record) !== currentRepsHash(before) };
  });
  const settled = said.flatMap((s) => {
    const rep = repOf(record.reps, s.ownerId)!;
    const was = repOf(before.reps, s.ownerId);
    // Somebody else now, or gone: that is no keeping.
    if (was && repLine(before.reps, was) !== repLine(record.reps, rep)) return [];
    const now = againstList(rep, record.found).filter((x) => isSettled(rep, x)).map((x) => x.c);
    return now.length ? [`Kept as you said: owner ${rep.ownerId} is ${repLine(record.reps, rep)}. Clay says ${candidatesLine(now)}. You are asked again only when more in Clay says so`] : [];
  });
  if (!changed) return { record, plays: [], settled, after: settled };
  // Loaded here, not at the top: play-reps.ts is built on this module.
  const { announceReps } = require("./play-reps.ts") as typeof import("./play-reps.ts");
  const plays = announceReps(f, clientId, from);
  return { record, plays, settled, after: [...settled, ...plays.map(playLine)] };
}

/** Give a client that has no list an empty one, whose step holds every row. Read by a play that routes to reps before anyone is confirmed. */
export function ensureReps(f: Factory, clientId: string): void {
  withClientLock(f, clientId, () => {
    const now = loadReps(f, clientId);
    if (!now.versions.length) save(f, clientId, { reps: now.reps, found: now.found }, now);
  });
}

/** What would be saved, checked without writing: for a gate, which must refuse before it changes anything. */
export function checkReps(f: Factory, clientId: string, said: readonly RepSaid[]): void {
  const now = loadReps(f, clientId);
  withSaid(now.reps, now.found, said, "check");
}

/** The proposals a yes confirms: owners whose name and work email Clay gave. A yes counts only for the hash it was shown with. */
export const proposedReps = (r: RepsRecord): RepSaid[] =>
  unknownOwners(r).flatMap((o) => (o.name && o.email ? [{ ownerId: o.ownerId, name: o.name, email: o.email, status: "active" as const, next: null }] : []));
export const proposalsHash = (r: RepsRecord): string => sha256([canonical(unknownOwners(r).flatMap((o) => (o.name && o.email ? [[o.ownerId, o.name, o.email, o.active === true]] : [])))]);

// ---------------------------------------------------------------------------------------------------------------------
// Reading the owners from Clay

/** Deals read for each of won and open. A client with more is told the counts are partial. */
export const MAX_DEALS = 2_000;
const PAGE = 100;
/** Clay users asked for their CRM ID: one read each. */
const MAX_USERS = 200;

type Raw = Record<string, unknown>;
const rows = (r: ClayCallResult | undefined): Raw[] | null => {
  const data = (r?.json as { data?: unknown } | undefined)?.data;
  return r?.exitCode === 0 && Array.isArray(data) ? data.filter((x): x is Raw => !!x && typeof x === "object") : null;
};
const text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? visible(String(v)).trim() : "");
const words = (s: string) => s.replaceAll("HubSpot", "Hubspot").replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[\W_]+/g, " ").trim().toLowerCase();

interface OwnerFields { owner: string; label: string; name?: string; email?: string }
/** What a field calls the record it is on, before "owner": an "Account Owner ID" on a deal may be somebody else's, and on a company it is the owner's own. */
const OWN = { deal: "deal|opportunity|opp", company: "account|company" };
/** The person a field is about: "Opportunity Owner ID" and "Deal Owner Name" are both the deal's own owner, and "Previous Owner Name" or "HubSpot Owner Email" may be somebody else. */
const whose = (label: string, own: string) => label.replace(new RegExp(`^(?:${own}) (?=.*\\bowner\\b)`), "").replace(/^sfdc /, "salesforce ").replace(/ (?:id|(?:full )?name|email(?: address)?)$/, "");
/** The field of a deal, or of a company, that holds the owner's ID, and those with that same owner's name and email if the client has them. Null when none does. A choice between several is a person's. */
function ownerFields(fields: readonly Raw[], on: keyof typeof OWN): OwnerFields | string | null {
  const named = fields.flatMap((x) => { const id = text(x.id); return id ? [{ id, label: text(x.name) || id, says: [words(id), words(text(x.name))] }] : []; });
  const pick = (re: RegExp) => named.filter((x) => x.says.some((s) => re.test(s)));
  const ids = pick(new RegExp(`^(?:(?:hubspot|crm|${OWN[on]}|sfdc|salesforce) )?owner id$`));
  const owner = ids.length ? ids : pick(on === "deal" ? /^(?:deal |opportunity )?owner$/ : /^(?:account |company )?owner$/);
  if (!owner.length) return null;
  if (owner.length > 1) return `more than one ${on} field could hold the owner's ID (${owner.map((x) => x.id).join(", ")})`;
  const about = (x: { says: string[] }) => x.says.filter((s) => /\bowner\b/.test(s)).map((s) => whose(s, OWN[on]));
  const mine = new Set(about(owner[0]!));
  // Both its ID and its label must be about the owner whose ID this is, and the label must say so: "owner_name" that people now read as "Original AE" was renamed. When that can't be told, or two fit, none is read.
  const one = (re: RegExp) => { const x = pick(re).filter((y) => re.test(y.says[1] || y.says[0]!) && about(y).every((w) => mine.has(w))); return x.length === 1 ? x[0]!.id : undefined; };
  return { owner: owner[0]!.id, label: owner[0]!.label, name: one(/\bowner (?:full )?name$/), email: one(/\bowner email(?: address)?$/) };
}

/** An owner with everything Clay says of them. Named only when all of it agrees. */
function settled(o: FoundOwner & { says: OwnerSays[] }): FoundOwner {
  const all = candidatesOf(o);
  const { says, ...bare } = o;
  const [c] = all;
  return { ...bare, ...(c && !inDoubt(all) && c.name && c.email ? { name: c.name, email: c.email, from: [c.won + c.open ? `the deals themselves${c.won + c.open < o.won + o.open ? ` (${c.won + c.open} of ${o.won + o.open} say who)` : ""}` : "", c.users ? "Clay's users" : ""].filter(Boolean).join(" and "), ...(c.active ? { active: true as const } : {}) } : {}), ...(says.length ? { says } : {}) };
}

type Read = (calls: string[][]) => Promise<ClayCallResult[]>;
/** Owners as Clay holds them, before anything says who they are. */
interface Owners { owners: Map<string, FoundOwner & { says: OwnerSays[] }>; noOwner: number; partial: boolean; source?: NonNullable<Found>["source"]; problems: string[] }

/** The owners of the client's won and open deals, from the deals themselves. Why it couldn't, when it couldn't. */
async function ownersOnDeals(clientId: string, picked: OwnerFields, read: Read): Promise<Owners | string> {
  const owners: Owners["owners"] = new Map();
  let noOwner = 0;
  let partial = false;
  for (const [kind, where] of [["won", "is_won = true"], ["open", "is_closed = false"]] as const) {
    const ids: string[] = [];
    let cursor = "";
    do {
      const [page] = await read([["audiences", "records", "search-ids", "--query", `select from opportunities where ${where}`, "--limit", String(PAGE), ...(cursor ? ["--cursor", cursor] : [])]]);
      const body = page?.json as { data?: unknown; cursor?: unknown } | undefined;
      if (page?.exitCode !== 0 || !Array.isArray(body?.data)) return `Clay couldn't list the ${kind} deals`;
      ids.push(...body.data.map(text).filter(Boolean));
      const next = text(body.cursor);
      cursor = next !== cursor ? next : "";
    } while (cursor && ids.length < MAX_DEALS);
    if (cursor) partial = true;
    const batches = Array.from({ length: Math.ceil(ids.length / PAGE) }, (_, i) => ids.slice(i * PAGE, (i + 1) * PAGE));
    for (const answer of batches.length ? await read(batches.map((b) => ["audiences", "records", "get", "--entity-type", "deals", "--ids", b.join(",")])) : []) {
      const deals = rows(answer);
      if (!deals) return `Clay couldn't read the ${kind} deals`;
      for (const deal of deals) {
        const values = (deal.fields ?? {}) as Raw;
        const id = text(values[picked.owner]);
        if (!OwnerId.safeParse(id).success) {
          noOwner++;
          continue;
        }
        const o = owners.get(ownerKey(id)) ?? { ownerId: id, won: 0, open: 0, says: [] };
        o[kind]++;
        const name = picked.name ? text(values[picked.name]) : "";
        const email = picked.email ? normalizeSuppressionEmail(text(values[picked.email])) : null;
        if (name || email) {
          const same = o.says.find((x) => flat(x.name) === flat(name) && (x.email ?? null) === email);
          const says = same ?? { ...(name ? { name } : {}), ...(email ? { email } : {}), won: 0, open: 0 };
          says[kind]++;
          if (!same) o.says.push(says);
        }
        owners.set(ownerKey(id), o);
      }
    }
  }
  return { owners, noOwner, partial, problems: partial ? [`${clientId} has more than ${MAX_DEALS} won or open deals: owners were counted on the first ${MAX_DEALS} of each`] : [] };
}

/** Owner IDs read from companies: Clay gives the ones that most companies have first. */
export const MAX_OWNERS = 1_000;
/** Owners whose companies with a won or an open deal are counted: two reads each. */
export const MAX_COUNTED = 100;

/**
 * The owners of the client's companies, for a client whose deals in Clay have no owner. A workspace can hold a hundred
 * thousand companies, so no company is read: Clay counts them for each owner, and those with a won or an open deal.
 */
async function ownersOnCompanies(clientId: string, picked: OwnerFields, dealFields: readonly Raw[], read: Read): Promise<Owners | string> {
  const [answer] = await read([["audiences", "fields", "list-values", picked.owner, "--entity-type", "companies", "--limit", String(MAX_OWNERS)]]);
  const values = rows(answer);
  if (!values) return `Clay couldn't list who is in the company field ${picked.label} (${picked.owner})`;
  // Anything but a clear "that is all of them" is not all of them.
  const partial = (answer!.json as { truncated?: unknown }).truncated !== false;
  const owners: Owners["owners"] = new Map();
  /** An owner's ID in each way it is written in Clay, for the counts. */
  const written = new Map<string, string[]>();
  let noOwner = 0;
  for (const v of values) {
    const id = text(v.value);
    const n = Number.isSafeInteger(v.count) && (v.count as number) > 0 ? (v.count as number) : 0;
    if (!OwnerId.safeParse(id).success) {
      noOwner += n;
      continue;
    }
    const o = owners.get(ownerKey(id)) ?? { ownerId: id, won: 0, open: 0, companies: { all: 0 }, says: [] };
    o.companies!.all += n;
    owners.set(ownerKey(id), o);
    written.set(ownerKey(id), [...(written.get(ownerKey(id)) ?? []), id]);
  }
  const problems = partial ? [`Clay gave only the first ${MAX_OWNERS} owners of ${clientId}'s companies, those with the most: the list isn't complete, and what the others own is held`] : [];
  const has = (id: string) => dealFields.some((x) => text(x.id) === id);
  const most = [...owners.entries()].sort((a, b) => b[1].companies!.all - a[1].companies!.all).slice(0, MAX_COUNTED);
  if (/^\w+$/.test(picked.owner) && has("is_won") && has("is_closed") && most.length) {
    const counts = most.flatMap(([key]) => ["is_won = true", "is_closed = false"].map((where) => ["audiences", "records", "search-count", "--query", `count from companies where ${picked.owner} in (${written.get(key)!.map((id) => `"${id}"`).join(", ")}) and opportunities.exists(${where})`]));
    const answers = (await read(counts)).map((r) => { const n = (r.json as { count?: unknown } | undefined)?.count; return r.exitCode === 0 && Number.isSafeInteger(n) ? (n as number) : null; });
    // Both or neither: half a count would read as "none".
    most.forEach(([, o], i) => { const [won, open] = [answers[i * 2], answers[i * 2 + 1]]; if (typeof won === "number" && typeof open === "number") o.companies = { ...o.companies!, won, open }; });
    if (most.some(([, o]) => o.companies!.won === undefined)) problems.push(`Clay couldn't count which companies of ${most.every(([, o]) => o.companies!.won === undefined) ? "these" : "some"} owners have a won or an open deal`);
    if (owners.size > most.length) problems.push(`Which companies have a won or an open deal was counted for the ${MAX_COUNTED} owners with the most companies`);
  } else if (most.length) problems.push("Which companies have a won or an open deal wasn't counted: Clay's deals don't say whether they are won or closed");
  return { owners, noOwner, partial, problems, source: { field: picked.owner, label: picked.label, dealFields: dealFields.map((x) => text(x.id)).filter(Boolean) } };
}

/** Read who owns the client's won and open deals, or their companies where the deals don't say, and who they are where Clay can say. Free, read-only calls. */
async function collect(f: Factory, client: ClientConfig): Promise<string[]> {
  const read: Read = (calls) => clayxReads(calls, { factory: f, client, stage: "human", mode: f.config.clay });
  const fieldsOf = async (entity: string) => rows((await read([["audiences", "fields", "list", "--entity-type", entity, "--include-system"]]))[0]);
  const fields = await fieldsOf("deals");
  if (!fields) return [`Who owns ${client.id}'s deals: the deal fields couldn't be read`];
  const onDeal = ownerFields(fields, "deal");
  if (typeof onDeal === "string") return [`Who owns ${client.id}'s deals: ${onDeal}`];
  let got: Owners | string;
  if (onDeal) got = await ownersOnDeals(client.id, onDeal, read);
  else {
    const companies = await fieldsOf("companies");
    const onCompany = companies && ownerFields(companies, "company");
    got = !companies ? "deals have no field for the owner's ID, and the company fields couldn't be read"
      : !onCompany ? "neither deals nor companies have a field for the owner's ID"
      : typeof onCompany === "string" ? `deals have no field for the owner's ID, and ${onCompany}`
      : await ownersOnCompanies(client.id, onCompany, fields, read);
  }
  if (typeof got === "string") return [`Who owns ${client.id}'s ${onDeal ? "deals" : "accounts"}: ${got}`];
  const { owners, noOwner, partial, source, problems } = got;
  let everyUser = false;

  // Asked whatever the deals say: a deal keeps the name it was given, and only this link is about the ID itself.
  if (owners.size) {
    const known = loadReps(f, client.id).reps;
    const unnamed = [...owners.values()].some((o) => !repOf(known, o.ownerId));
    const named = [...owners.values()].some((o) => o.says.length);
    const [list] = await read([["users", "list"]]);
    const users = rows(list)?.filter((u) => text(u.id));
    if (!users) {
      if (unnamed) problems.push(named ? "Clay's users couldn't be read, so what the deals say of an owner wasn't checked against them" : "Clay's users couldn't be read, so no name or email is proposed");
    } else {
      if (users.length > MAX_USERS) problems.push(`${client.id} has more than ${MAX_USERS} Clay users: who the CRM's owners are was looked up for the first ${MAX_USERS}`);
      const some = users.slice(0, MAX_USERS);
      const linked = some.length ? await read(some.map((u) => ["users", "external-ids", text(u.id)])) : [];
      everyUser = users.length <= MAX_USERS && linked.every((r) => r.exitCode === 0);
      if (linked.some((r) => r.exitCode !== 0)) problems.push("Clay couldn't say which CRM owner some of its users are");
      linked.forEach((r, i) => {
        const found = (r.json as { identities?: { externalId?: unknown; source?: unknown }[] } | undefined)?.identities;
        const user = some[i]!;
        const status = text(user.status).toLowerCase();
        const hit = new Set((r.exitCode === 0 && Array.isArray(found) ? found : []).flatMap((x) => {
          const id = ownerKey(text(x?.externalId));
          // A bare number may be somebody else's in another tool. Salesforce's IDs are its own.
          return owners.has(id) && (id.startsWith("005") || !text(x?.source) || /hubspot|crm/i.test(text(x?.source))) ? [id] : [];
        }));
        const email = normalizeSuppressionEmail(text(user.email));
        // Clay shows the address where a user has no name.
        const name = text(user.name).includes("@") ? "" : text(user.name);
        if (name || email) for (const id of hit) owners.get(id)!.says.push({ ...(name ? { name } : {}), ...(email ? { email } : {}), won: 0, open: 0, user: !status ? "unknown" : status === "active" ? "active" : "not active" });
      });
    }
  }
  const dealt = (o: FoundOwner) => (o.companies ? (o.companies.won ?? 0) + (o.companies.open ?? 0) : o.won + o.open);
  const sorted = [...owners.values()].map(settled).sort((a, b) => dealt(b) - dealt(a) || (b.companies?.all ?? 0) - (a.companies?.all ?? 0) || (a.ownerId < b.ownerId ? -1 : 1));
  withClientLock(f, client.id, () => {
    const before = loadReps(f, client.id);
    save(f, client.id, { reps: before.reps, found: { at: nowIso(), owners: sorted, noOwner, partial, ...(everyUser ? { users: true as const } : {}), ...(source ? { source } : {}) } }, before);
  });
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// The review sheet's part

/** The answer that settles nothing: what the owner has stays held, and they are asked about again. Never "left", which a yes to everything would put on record for people who still work there. */
export const HOLD_FOR_NOW = "hold for now";
/** The same for somebody already on the list whom Clay now calls something else: the list keeps counting, and they are asked about again. */
export const DECIDE_LATER = "decide later";
const settlesNothing = (words: string): boolean => [HOLD_FOR_NOW, DECIDE_LATER].includes(words.trim().toLowerCase().replace(/\s*[.!]+$/, ""));

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** What an owner owns, in the unit it was counted in: deals, or companies where the deals don't say who owns them. */
export function dealsOf(o: Pick<FoundOwner, "won" | "open" | "companies"> | undefined): string {
  if (!o) return "no won or open deals";
  if (!o.companies) return `${o.won} won and ${plural(o.open, "open deal")}`;
  const { all, won, open } = o.companies;
  return `${all === 1 ? "1 company" : `${all.toLocaleString("en-US")} companies`}${won === undefined ? "" : `, ${won.toLocaleString("en-US")} with a won deal and ${open!.toLocaleString("en-US")} with an open one`}`;
}
/** The same for an owner ID, which the last read may not have met. */
export function ownsOf(found: Found, ownerId: string): string {
  const o = found?.owners.find((x) => sameOwner(x.ownerId, ownerId));
  return o || !found?.source ? dealsOf(o) : found.partial ? "not among the owners Clay gave" : "no companies";
}

/** What happens to the work of a confirmed rep whom Clay now calls someone else, for as long as nobody answers. */
export function untilChosen(reps: readonly Rep[], rep: Rep): string {
  const h = handsTo(reps, rep);
  return "to" in h ? `${repName(h.to)} keeps getting this work until you choose` : "This work stays held until you choose";
}

/** One entry in a line, as the list and the sheet show it. */
export function repLine(reps: readonly Rep[], rep: Rep): string {
  const who = `${repName(rep)}${rep.email ? `, ${rep.email}` : ""}`;
  if (rep.status === "active") return `${who}, active`;
  const h = handsTo(reps, rep);
  return `${who}, left. ${"to" in h ? `${repName(h.to)} takes over` : `Their accounts are held: ${h.held}`}`;
}

/** Salesforce's own 18 characters for an ID: the last three say which letters are capitals, so no two owners share them in any case. */
const in18 = (id: string): string => {
  const key = ownerKey(id);
  if (!/^005[A-Za-z0-9]{12}$/.test(key)) return id;
  return key + [0, 5, 10].map((at) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"[[...key.slice(at, at + 5)].reduce((sum, c, i) => sum + (/[A-Z]/.test(c) ? 1 << i : 0), 0)]).join("");
};
/** Each owner's key on the sheet, by owner ID. The sheet reads a key in any case, so owners whose IDs differ only in case get keys that don't. */
export function sheetKeys(ids: readonly string[]): Map<string, string> {
  const clash = (keys: readonly string[], key: string) => keys.filter((x) => x.toLowerCase() === key.toLowerCase()).length > 1;
  const long = ids.map((id) => (clash(ids, id) ? in18(id) : id));
  return new Map(ids.map((id, i) => [id, clash(long, long[i]!) ? `${id}.${ids.filter((x) => x.toLowerCase() === id.toLowerCase()).sort().indexOf(id) + 1}` : long[i]!]));
}
const keysOf = (r: RepsRecord) => sheetKeys([...r.reps.map((x) => x.ownerId), ...unknownOwners(r).map((x) => x.ownerId)]);

const UNKNOWN_STILL_THERE = "not known whether they still work there";
/** An owner as Clay gives them, and what it can't say. */
export const proposalLine = (o: Pick<FoundOwner, "ownerId" | "name" | "email" | "active">): string => `${o.ownerId} is ${o.name}, ${o.email}, ${o.active ? "active" : UNKNOWN_STILL_THERE}`;
/** The whole answers that pick one of these people. One whose name can't be taken as it stands has to be written out. */
const pickOf = (ownerId: string, all: readonly Candidate[]): string[] => all.flatMap((c) => (c.name && c.email && !notAName(c.name) ? [repWords({ ownerId, name: c.name, email: c.email, status: "active", next: null })] : []));
/** An answer as it is written, for a hint. */
const ANSWER_FORM = "Riley Novak, riley@acme.example, active";
const wordsOf = (reps: readonly Rep[], rep: Rep): string => {
  const next = rep.replacedBy ? repOf(reps, rep.replacedBy) : undefined;
  return repWords({ ownerId: rep.ownerId, name: rep.name, email: rep.email, status: rep.status, next: next ? (next.name ?? next.ownerId) : null });
};

const repSays = (reps: readonly Rep[], rep: Rep): string => `${rep.ownerId} is ${repLine(reps, rep)}`;

/** Who each owner is now, as the sheet says it, and who last changed that and when: for someone who left, that may be a word about whoever takes over. */
export function repsInForce(f: Factory, clientId: string): Array<{ key: string; says: string; by: string; at: string }> {
  const r = loadReps(f, clientId);
  const { reps } = r;
  const keys = keysOf(r);
  return reps.map((rep) => {
    const next = rep.status === "left" && rep.replacedBy ? repOf(reps, rep.replacedBy) : undefined;
    const { by, at } = next && next.at > rep.at ? next : rep;
    return { key: keys.get(rep.ownerId)!, says: repSays(reps, rep), by, at };
  });
}

function section(f: Factory, clientId: string): SheetSection | null {
  const r = loadReps(f, clientId);
  if (!r.found && !r.reps.length) return null;
  const counts = (id: string) => ownsOf(r.found, id);
  const noneLeft = heldReps(r.reps);
  const changed = changedReps(r);
  const keys = keysOf(r);
  const facts: SheetFact[] = [
    ...r.reps.map((rep): SheetFact => {
      const key = keys.get(rep.ownerId)!;
      const line = repSays(r.reps, rep);
      const evidence = `Confirmed by ${rep.by} on ${rep.at.slice(0, 10)}; ${counts(rep.ownerId)}`;
      const now = changed.find((x) => x.rep === rep)?.now;
      if (now) {
        return { key, says: `Changed: the list says ${line}. Clay now says ${now.map((c) => `${personOf(c)}${c.gone ? ", not active in Clay" : c.missing ? ", whom Clay no longer has as a user" : ""}`).sort().join(", and ")}`, evidence: `${evidence}. Clay says: ${candidatesLine(now)}`, state: "proposed", asOf: r.found!.at,
          ask: { question: `Who is owner ${rep.ownerId} now? The list says ${repLine(r.reps, rep)}. Clay now says ${candidatesLine(now)}. ${untilChosen(r.reps, rep)}. Pick one, or write ${REP_FORM}`, options: [...new Set([wordsOf(r.reps, rep), ...pickOf(rep.ownerId, now)]), DECIDE_LATER], recommended: DECIDE_LATER, form: ANSWER_FORM, meanwhile: "to" in handsTo(r.reps, rep) ? "kept" : "held", counted: true } };
      }
      return { key, says: line, evidence, state: "confirmed", asOf: rep.at,
        ...(noneLeft.some((x) => x.rep === rep) ? { ask: { question: `Who takes over from ${repName(rep)}?`, options: [HOLD_FOR_NOW], recommended: HOLD_FOR_NOW, form: "left, Riley Novak takes over", meanwhile: "held" } } : {}) };
    }),
    ...unknownOwners(r).map((o): SheetFact => {
      const key = keys.get(o.ownerId)!;
      const doubt = doubtOf(o);
      if (doubt.length) {
        const why = doubt.length > 1 ? `Clay names ${doubt.length} people` : "Clay has them as not active";
        return { key, says: `${o.ownerId} isn't on the list, and ${why}: ${doubt.map(personOf).sort().join("; ")}. What they own is held`, evidence: `Clay says: ${candidatesLine(doubt)}; ${dealsOf(o)}${o.companies ? "" : " in all"}`, state: "gap", asOf: r.found!.at,
          ask: { question: `Who is owner ${o.ownerId}? ${why}: ${candidatesLine(doubt)}. What they own stays held until somebody chooses. Pick one, or write ${REP_FORM}`, options: [...pickOf(o.ownerId, doubt), HOLD_FOR_NOW], recommended: HOLD_FOR_NOW, form: ANSWER_FORM, meanwhile: "held", counted: true } };
      }
      if (o.name && o.email) return { key, says: proposalLine(o), evidence: `${o.from}; ${dealsOf(o)}`, state: "proposed", asOf: r.found!.at, ...(o.active ? {} : { stillThere: `${o.name} (${o.ownerId})` }) };
      const said = candidatesOf(o);
      return { key, says: `${o.ownerId} isn't on the list, so what they own is held`, evidence: `${said.length ? `Clay says only: ${candidatesLine(said)}` : "Clay doesn't say who it is"}; ${dealsOf(o)}`, state: "gap", asOf: r.found!.at, ask: { question: `Who is owner ${o.ownerId} (${dealsOf(o)})? Write ${REP_FORM}`, options: [HOLD_FOR_NOW], recommended: HOLD_FOR_NOW, form: ANSWER_FORM, meanwhile: "held" } };
    }),
  ];
  // Counts and dates move on their own; what a person approves is who each owner is.
  return { id: "reps", title: "Sales reps", facts, hash: sha256([canonical(facts.map((x) => [x.key, x.says, x.state]))]) };
}

/** The owner a sheet key stands for, in either way of writing it. */
const ownerIn = (keys: ReadonlyMap<string, string>) => (key: string): string | undefined =>
  [...keys].find(([id, k]) => k === key || id === key)?.[0] ?? [...keys.keys()].find((id) => sameOwner(id, key));

/** A person's yes to the sheet. Returns the plays the new list means something for, with `after` in lines to print. */
function accept(f: Factory, clientId: string, corrections: Record<string, string>, by: string): RepsSaved {
  const r = loadReps(f, clientId);
  const keys = keysOf(r);
  const ownerAt = ownerIn(keys);
  const stray = Object.keys(corrections).filter((k) => !ownerAt(k));
  if (stray.length) throw new FactoryError(`The rep list has no owner ${stray.join(", ")}. It has ${[...keys.values()].join(", ") || "none"}.`);
  const typed = Object.entries(corrections).map(([k, words]) => ({ key: k, id: ownerAt(k)!, words }));
  const said = typed.filter((x) => !settlesNothing(x.words)).map((x) => ({ ...x, rep: readRep(x.id, x.words) }));
  const unsaid = said.filter((x) => !saysInFull(x.rep, x.words));
  if (unsaid.length) throw new FactoryError(`${readsAs(unsaid.map((x) => x.rep))}. Nothing was saved yet. If that is right, write: ${unsaid.map((x) => `${x.key}: ${repWords(x.rep)}`).join("; ")}`);
  return saveReps(f, clientId, [...proposedReps(r).filter((p) => !typed.some((x) => x.id === p.ownerId)), ...said.map((x) => x.rep)], by);
}

/** For the sheet: what words that don't say all of it would save. The full words save exactly that, so they are what the yes sends. */
function readBack(f: Factory, clientId: string, corrections: Record<string, string>): ReadBack | null {
  const ownerAt = ownerIn(keysOf(loadReps(f, clientId)));
  const said = Object.entries(corrections).filter(([, v]) => !settlesNothing(v)).map(([key, v]) => ({ key, rep: readRep(ownerAt(key) ?? key, v), words: v }));
  const unsaid = said.filter((x) => !saysInFull(x.rep, x.words));
  return unsaid.length ? { lines: unsaid.map((x) => readsAs([x.rep])), say: { ...corrections, ...Object.fromEntries(unsaid.map((x) => [x.key, repWords(x.rep)])) } } : null;
}

export const repsPart = { id: "reps" as const, collect, section, accept, readBack, private: true as const } satisfies ClientPart;
