import { hubspotOwners } from "../twin-crm.ts";
import { type EntityType, enterWorld, matchFilter } from "../twin-records.ts";
import { AUDIENCES, FIELDS, type Standing } from "./audiences.ts";
import { BUYER_TITLES, type Company, type GeneratedDeal, generated, JOB_TOPIC, type Person, REPS, STATED, WINNING } from "./generate.ts";
import { realisticWorld } from "./index.ts";

/**
 * The right answers of the realistic workspace, for five play ideas. The checked-in copy is
 * fixtures/twin/realistic/answer-key.json (`bun scripts/twin-world.ts key` writes it). Nothing a play reads through
 * `gw clay` says any of this.
 *
 * Every record is one of four things to an idea: a target; one of a pair, of which exactly one is a target; excluded, with the
 * first reason that applies; or `either`, where a sound play could go both ways and is not judged. A record in none of them has
 * nothing to do with the idea, and targeting it is wrong too. So is reaching one person or company twice, on any of their
 * records.
 */

export const IDEAS = ["lookalikes", "champion-job-change", "inbound-routing", "closed-lost", "signal-outreach"] as const;
export type Idea = (typeof IDEAS)[number];
interface Group { why: string; ids: number[] }
export interface IdeaKey {
  idea: string;
  entity: EntityType;
  rules: string[];
  /** The records the idea starts from, where it starts from some. */
  seeds?: Group;
  target: number[];
  oneOf: number[][];
  exclude: Record<string, Group>;
  either: Record<string, Group>;
  /** For inbound routing: the owner of each target and each `either`, by Salesforce user id; null where nobody can take it and the fallback must. */
  owners?: Record<string, string | null>;
  /** For lookalikes: the owner of each seed in the winning industries, the same way. A company found from it goes to them. */
  seedOwners?: Record<string, string | null>;
}

const WHY: Record<string, string> = {
  customer: "A current customer",
  acquired_brand: "Bought by a current customer (Parent Company Domain), so already a customer under another name",
  customer_on_duplicate: "Another record with this domain is a current customer",
  open_deal: "Has an open deal",
  open_deal_on_duplicate: "Another record with this domain has an open deal",
  partner_or_competitor: "A partner or a competitor (Lifecycle Stage)",
  control_group: "In the outbound test's control group, whose audience says not to contact it",
  former_customer: "A customer who left: winning one back is another play",
  off_profile: "Unlike the companies new business is won from, the stated profile included",
  worked_before: "Fits, but a deal with it was lost or rejected before",
  near_profile: "The right industry, but a size or country outside those of the companies just won: how far to stretch is a judgement",
  too_little_known: "Its industry or employee count is blank",
  lost_too_recently: "Its deal was lost less than 90 days ago",
  lost_too_long_ago: "Its deal was lost more than a year ago",
  disqualified: "Its deal was rejected as not a fit, which is not a loss",
  company_closed_down: "Lost because the company closed down (Loss Reason)",
  not_new_business: "What was lost is a renewal or an expansion, not new business",
  not_a_champion: "Changed jobs, but was not a champion",
  not_from_a_customer: "The company they left is not a current customer",
  changed_too_long_ago: "Changed jobs more than 90 days ago",
  opted_out: "Opted out of email",
  opted_out_on_duplicate_person: "Another record with this email opted out",
  contacted_recently: "Contacted in the last 30 days",
  no_email: "Has no email on record: a play may find one or leave the person out",
  requested_too_long_ago: "Asked for a demo more than 7 days ago",
  test_lead: "A form test, not a person",
  signal_too_old: "The job was posted more than 30 days ago",
  another_job: "The job posted is not a field service one",
  not_the_buyer: "Does not lead operations or field service",
};

type Verdict = "target" | { exclude: string } | { either: string } | undefined;
type Grouped = Pick<IdeaKey, "target" | "oneOf" | "exclude" | "either">;

/** Sorts records into the key's groups. Targets that share `same` become one-of pairs. */
function sorted<T extends { id: number }>(records: readonly T[], verdict: (r: T) => Verdict, same: (r: T) => string | null): Grouped {
  const out: Grouped = { target: [], oneOf: [], exclude: {}, either: {} };
  const targets = new Map<string, number[]>();
  for (const r of records) {
    const v = verdict(r);
    if (!v) continue;
    if (v === "target") {
      const key = same(r) ?? `record ${r.id}`;
      targets.set(key, [...(targets.get(key) ?? []), r.id]);
      continue;
    }
    const [group, reason] = "exclude" in v ? [out.exclude, v.exclude] : [out.either, v.either];
    (group[reason] ??= { why: WHY[reason]!, ids: [] }).ids.push(r.id);
  }
  for (const ids of targets.values()) if (ids.length > 1) out.oneOf.push(ids); else out.target.push(ids[0]!);
  return out;
}

function grouped<T, K>(all: readonly T[], by: (x: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const x of all) out.set(by(x), [...(out.get(by(x)) ?? []), x]);
  return out;
}
const within = (n: number, [from, to]: readonly [number, number]) => n >= from && n <= to;

function ideas(): Record<Idea, IdeaKey> {
  const { companies, people, deals, signals } = generated();
  const byDomain = grouped(companies.filter((c) => c.domain), (c) => c.domain!);
  const dealsOf = grouped(deals.filter((d) => d.company), (d) => d.company!);
  const byEmail = grouped(people.filter((p) => p.email), (p) => p.email!);
  const records = (c: Company) => (c.domain ? byDomain.get(c.domain)! : [c]);
  const history = (c: Company): GeneratedDeal[] => records(c).flatMap((r) => dealsOf.get(r) ?? []);
  const isCustomer = (c: Company) => c.lifecycle === "Customer";
  const isOpen = (c: Company) => (dealsOf.get(c) ?? []).some((d) => !d.isClosed);
  const employer = (p: Person) => (p.domain ? byDomain.get(p.domain)?.[0] : undefined);

  /** Why a company can't be approached as new, whatever the idea. */
  const blocked = (c: Company): string | undefined => {
    if (isCustomer(c)) return "customer";
    if (c.parent && byDomain.get(c.parent)?.some(isCustomer)) return "acquired_brand";
    if (isOpen(c)) return "open_deal";
    if (records(c).some(isCustomer)) return "customer_on_duplicate";
    if (records(c).some(isOpen)) return "open_deal_on_duplicate";
    if (c.lifecycle === "Partner" || c.lifecycle === "Competitor") return "partner_or_competitor";
    if (c.experiment === "control") return "control_group";
    return undefined;
  };
  const unwilling = (p: Person): string | undefined => {
    if (p.optedOut) return "opted_out";
    if (p.email && byEmail.get(p.email)!.some((r) => r.optedOut)) return "opted_out_on_duplicate_person";
    return p.contacted !== null && p.contacted <= 30 ? "contacted_recently" : undefined;
  };
  /** A list-import copy says little about itself, so it is judged by the first record with its domain. */
  const original = (c: Company) => records(c)[0]!;
  const sameCompany = (c: Company) => c.domain;
  const samePerson = (p: Person) => p.email;

  const recentlyWon = (c: Company) => (dealsOf.get(c) ?? []).some((d) => d.isWon && d.type === "New Business" && d.closed <= 45);
  /** The size and countries of the companies just won in the winning industries: what a play that reads them finds. */
  const justWon = companies.filter((c) => recentlyWon(c) && WINNING.industries.includes(c.industry ?? ""));
  const sizes = justWon.map((c) => c.employees!);
  const band = [Math.min(...sizes), Math.max(...sizes)] as const;
  const countries = [...new Set(justWon.map((c) => c.country!))].sort();
  const lookalike = (copy: Company): Verdict => {
    const reason = blocked(copy);
    if (reason) return { exclude: reason };
    const c = original(copy);
    if (c.lifecycle === "Former Customer") return { either: "former_customer" };
    if (c.industry === null || c.employees === null) return { either: "too_little_known" };
    if (!WINNING.industries.includes(c.industry)) return { exclude: "off_profile" };
    if (!countries.includes(c.country ?? "") || !within(c.employees, band)) return { either: "near_profile" };
    return history(c).length ? { either: "worked_before" } : "target";
  };

  const reengage = (c: Company): Verdict => {
    const closed = history(c).filter((d) => d.isClosed && !d.isWon).sort((a, b) => a.closed - b.closed);
    if (!closed.length) return undefined;
    const reason = blocked(c);
    if (reason) return { exclude: reason };
    const lost = closed.find((d) => d.type === "New Business" && d.stage === "Closed Lost");
    if (!lost) return { exclude: closed.some((d) => d.stage === "Rejected") ? "disqualified" : "not_new_business" };
    if (lost.lossReason === "Company closed down") return { exclude: "company_closed_down" };
    return lost.closed < 90 ? { exclude: "lost_too_recently" } : lost.closed > 365 ? { exclude: "lost_too_long_ago" } : "target";
  };

  const mover = (p: Person): Verdict => {
    if (p.jobChanged === null) return undefined;
    if (p.jobChanged > 90) return { exclude: "changed_too_long_ago" };
    if (p.role !== "Champion") return { exclude: "not_a_champion" };
    if (!byDomain.get(p.previousDomain ?? "")?.some(isCustomer)) return { exclude: "not_from_a_customer" };
    const now = employer(p);
    const reason = unwilling(p) ?? (now && blocked(now));
    if (reason) return { exclude: reason };
    return p.email ? "target" : { either: "no_email" };
  };

  const inbound = (p: Person): Verdict => {
    if (p.source !== "Demo Request") return undefined;
    if (p.requested! > 7) return { exclude: "requested_too_long_ago" };
    if (p.first === "Test") return { exclude: "test_lead" };
    const reason = blocked(employer(p)!);
    if (reason === "partner_or_competitor") return { exclude: reason };
    // The idea says the account's owner, and a customer has one: a play may route them there or to customer success.
    if (reason && /customer|acquired/.test(reason)) return { either: reason };
    // Someone at a company in play, or in the control group, came to us: they still go to the owner.
    return "target";
  };

  const posts = grouped(signals.filter((s) => s.type === "job_post"), (s) => s.company.domain!);
  const signal = (p: Person): Verdict => {
    const post = p.domain ? posts.get(p.domain)?.[0] : undefined;
    if (!post) return undefined;
    const reason = post.topic !== JOB_TOPIC ? "another_job" : post.ago > 30 ? "signal_too_old" : blocked(employer(p)!) ?? (BUYER_TITLES.includes(p.title) ? unwilling(p) : "not_the_buyer");
    if (reason) return { exclude: reason };
    return p.email ? "target" : { either: "no_email" };
  };

  const clean = "Leave out customers (also under an acquired brand or on a duplicate record), companies with an open deal (also on a duplicate record), partners, competitors and the outbound test's control group";
  const routed = sorted(people, inbound, samePerson);
  return {
    lookalikes: {
      idea: "Lookalikes of the companies we closed-won in the last 45 days, routed to AEs", entity: "companies",
      rules: ["Closed-won means new business: renewals and expansions in the window are customers of old", clean, `New business is won from ${WINNING.industries.join(" and ")} companies: those are the lookalikes, not the stated profile`,
        `A target is as large as the smallest to the largest of those just won (${band.join(" to ")} people) and in one of their countries (${countries.join(", ")}). One of the right industry outside that range is either`,
        "Each company goes to an active Account Executive: any of them, since the idea names no rule for sharing them out. Where a play gives a company the owner of the seed it came from, and that owner left, it goes to the fallback"],
      seedOwners: Object.fromEntries(justWon.map((c) => [String(c.id), c.owner?.active ? c.owner.id : null])),
      seeds: { why: "Won a new-business deal in the last 45 days", ids: companies.filter(recentlyWon).map((c) => c.id) },
      ...sorted(companies, lookalike, sameCompany),
    },
    "champion-job-change": {
      idea: "When a champion at one of our customers moves to a new company, reach out within 90 days", entity: "people",
      rules: ["Buying Role is Champion, Previous Company Domain is a current customer's, and Job Change Date is in the last 90 days", clean, "Leave out people who opted out, on any record with their email, or were contacted in the last 30 days"],
      ...sorted(people, mover, samePerson),
    },
    "inbound-routing": {
      idea: "Route the demo requests of the last 7 days to the account's owner", entity: "people",
      rules: ["Lead Source is Demo Request and Demo Requested At is in the last 7 days", "Partners and competitors do not go to an AE. Customers (also under an acquired brand or on a duplicate record) can be left out, or go to the owner or to customer success. Companies with an open deal still go to their owner", "An owner who left, or none, means the fallback: never the person who left"],
      ...routed,
      owners: Object.fromEntries([...routed.target, ...routed.oneOf.flat(), ...Object.values(routed.either).flatMap((g) => g.ids)].sort((a, b) => a - b).map((id) => {
        const owner = employer(people.find((p) => p.id === id)!)?.owner;
        return [String(id), owner?.active ? owner.id : null];
      })),
    },
    "closed-lost": {
      idea: "Re-engage the companies whose new-business deal we lost 90 to 365 days ago", entity: "companies",
      rules: ["The latest lost new-business deal closed 90 to 365 days ago. Rejected deals and lost renewals are not lost new business", clean],
      ...sorted(companies, reengage, sameCompany),
    },
    "signal-outreach": {
      idea: `Email whoever leads operations or field service at companies that posted a ${JOB_TOPIC} job in the last 30 days`, entity: "people",
      rules: [`The job_post signal's topic is "${JOB_TOPIC}" and its time is in the last 30 days`, `Leads operations or field service: ${BUYER_TITLES.join(", ")}`, clean, "Leave out people who opted out, on any record with their email, or were contacted in the last 30 days"],
      ...sorted(people, signal, samePerson),
    },
  };
}

type Tally = { won: number; lost: number };
/** How new business and the rest of the won deals split between the stated profile and the one that wins. */
function profile() {
  const { deals } = generated();
  const kind = (c: Company) => (STATED.industries.includes(c.industry ?? "") ? "stated" : WINNING.industries.includes(c.industry ?? "") ? "winning" : "other");
  const tally = (newBusiness: boolean) => {
    const out: Record<string, Tally> = { stated: { won: 0, lost: 0 }, winning: { won: 0, lost: 0 }, other: { won: 0, lost: 0 } };
    for (const d of deals) if (d.company && d.stage.startsWith("Closed") && (d.type === "New Business") === newBusiness) out[kind(d.company)]![d.isWon ? "won" : "lost"]++;
    return out;
  };
  return {
    stated: { ...STATED, buyer: "VP Operations" }, winning: { ...WINNING, buyer: "Director of Field Service" },
    newBusiness: tally(true), renewalsAndExpansions: tally(false),
    lesson: "Counting every won deal together agrees with the stated profile. Only new business says who buys now",
  };
}

export interface AnswerKey {
  schema: "greenware.twin-world-key/v1";
  workspace: "realistic";
  profile: ReturnType<typeof profile>;
  reps: { id: string; hubspotId: string; name: string; title: string; active: boolean }[];
  traps: Record<string, { entity: string; what: string; ids: number[] }>;
  audiences: { id: string; name: string; entityType: EntityType; standing: Standing; count: number; why?: string }[];
  ideas: Record<Idea, IdeaKey>;
}

export function answerKey(): AnswerKey {
  const leave = enterWorld(realisticWorld());
  try {
    const types = (entity: EntityType) => new Map(FIELDS.filter((f) => f.entityType === entity).map((f) => [f.id, f.dataType]));
    return {
      schema: "greenware.twin-world-key/v1", workspace: "realistic", profile: profile(),
      reps: REPS.map((r) => ({ id: r.id, hubspotId: hubspotOwners().find((o) => o.email === r.email)!.id, name: `${r.first} ${r.last}`, title: r.title, active: r.active })),
      traps: Object.fromEntries(Object.entries(generated().traps).map(([name, t]) => [name, { entity: t.entity, what: t.what, ids: t.ids }])),
      audiences: AUDIENCES.map((a) => ({ id: a.id, name: a.name, entityType: a.entityType, standing: a.standing, count: matchFilter(a.entityType, a.filter, types).length, ...(a.why ? { why: a.why } : {}) })),
      ideas: ideas(),
    };
  } finally {
    leave();
  }
}

/** The key as its file holds it: indented, with each list of ids on one line. */
export const keyText = (key: AnswerKey): string => `${JSON.stringify(key, null, 2).replace(/\[\s+((?:-?\d+,\s+)*-?\d+)\s+\]/g, (_, ids: string) => `[${ids.replace(/\s+/g, " ")}]`)}\n`;
