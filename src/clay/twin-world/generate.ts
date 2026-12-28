import { FIRST_NAMES, HEADS, LAST_NAMES, SUFFIXES, TAILS } from "./names.ts";

/**
 * The realistic twin workspace, built from a fixed seed: the same companies, people and deals every time. Every date is
 * held as a number of days before today (negative is ahead), so a cut such as "won in the last 45 days" finds the same
 * records whenever a play runs. index.ts turns this into Clay records; key.ts judges it.
 *
 * The story, which only the deals tell (ORCHID-747): the client says it sells to facilities and construction companies of
 * 200 to 2,000 people. Nearly all its renewals and expansions are such companies, signed years ago, so a count of every
 * won deal agrees. Its new business is won from medical equipment and environmental companies of 50 to 199 people, and
 * the companies it says it wants turn it down.
 */

const SEED = 747;

export const STATED = { industries: ["Facilities Services", "Construction"], countries: ["United States", "Canada"], employees: [200, 2000] as [number, number] };
export const WINNING = { industries: ["Medical Equipment Manufacturing", "Environmental Services"], countries: ["United States", "United Kingdom"], employees: [50, 199] as [number, number] };
const OTHER_INDUSTRIES = Object.keys(SUFFIXES).filter((i) => ![...STATED.industries, ...WINNING.industries].includes(i));

export const BUYER_TITLES = ["VP Operations", "Director of Field Service", "Head of Service Operations", "Chief Operating Officer"];
export const OTHER_TITLES = ["Accountant", "HR Manager", "Service Technician", "Dispatcher", "IT Administrator", "Marketing Manager", "Procurement Specialist", "Paralegal"];
export const JOB_TOPIC = "field service technician";

export type Lifecycle = "Customer" | "Former Customer" | "Trial" | "Open Opportunity" | "Prospect" | "Partner" | "Competitor";

export interface Rep { id: string; first: string; last: string; email: string; title: string; active: boolean }
const rep = (n: number, first: string, last: string, title: string, active = true): Rep =>
  ({ id: `005SIM${String(100 + n).padStart(9, "0")}AAA`, first, last, email: `${first}.${last}@demo.example`.toLowerCase(), title, active });
export const REPS: Rep[] = [
  rep(1, "Marguerite", "Oyelaran", "Account Executive"), rep(2, "Tobias", "Wrenfield", "Account Executive"), rep(3, "Ilse", "Karimova", "Account Executive"),
  rep(4, "Desmond", "Achterberg", "Account Executive"), rep(5, "Paloma", "Reinholt", "Senior Account Executive"),
  // Left the company, and still owns accounts and deals.
  rep(6, "Callum", "Voskuijlen", "Account Executive", false),
  rep(7, "Henrike", "Saldanha", "Customer Success Manager"), rep(8, "Otis", "Brannigan", "VP Sales"),
];
export const DEPARTED = REPS[5]!;
const SELLERS = REPS.slice(0, 6);

export interface Company {
  id: number;
  name: string;
  domain: string | null;
  industry: string | null;
  country: string | null;
  employees: number | null;
  lifecycle: Lifecycle;
  /** The hand-kept "Active Customer" box: blank or wrong on some records. */
  activeCustomer: boolean | null;
  owner: Rep | null;
  /** The company that bought it, by domain. */
  parent: string | null;
  /** The account in the CRM; none on a record that came in from a list. */
  crmId: string | null;
  experiment: "control" | "treatment" | null;
}
export interface Person {
  id: number;
  first: string;
  last: string;
  email: string | null;
  title: string;
  domain: string | null;
  country: string | null;
  role: "Champion" | "Decision Maker" | "End User" | null;
  optedOut: boolean | null;
  contacted: number | null;
  previousDomain: string | null;
  jobChanged: number | null;
  source: string | null;
  requested: number | null;
}
export type DealType = "New Business" | "Renewal" | "Expansion";
export interface GeneratedDeal {
  id: number;
  name: string;
  company: Company | null;
  type: DealType;
  stage: string;
  owner: Rep | null;
  created: number;
  closed: number;
  amount: number | null;
  isClosed: boolean;
  isWon: boolean;
  lossReason: string | null;
}
export interface Signal { company: Company; type: "news" | "job_post" | "new_hire"; ago: number; topic: string }
export interface GeneratedCall { id: number; company: Company; ago: number; summary: string }
export interface Generated {
  companies: Company[];
  people: Person[];
  deals: GeneratedDeal[];
  signals: Signal[];
  calls: GeneratedCall[];
  /** One example of each planted trap, by name. */
  traps: Record<string, { entity: "companies" | "people" | "deals"; ids: number[]; what: string }>;
}

function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The windows people ask for. A date exactly on one would be in or out by the hour, so none is. */
const WINDOWS = [7, 14, 30, 45, 60, 90, 120, 180, 365];
const offEdge = (days: number) => (WINDOWS.includes(days) ? days + 1 : days);

let built: Generated | undefined;
export function generated(): Generated {
  return (built ??= generate());
}

function generate(): Generated {
  const next = random(SEED);
  const int = (from: number, to: number) => from + Math.floor(next() * (to - from + 1));
  const pick = <T>(all: readonly T[]): T => all[int(0, all.length - 1)]!;
  const chance = (p: number) => next() < p;
  const days = (from: number, to: number) => offEdge(int(from, to));

  const stems = HEADS.flatMap((h) => TAILS.map((t) => h + t));
  for (let i = stems.length - 1; i > 0; i--) {
    const j = int(0, i);
    [stems[i], stems[j]] = [stems[j]!, stems[i]!];
  }

  const companies: Company[] = [];
  const deals: GeneratedDeal[] = [];
  const people: Person[] = [];
  const signals: Signal[] = [];
  /** Named now, read once the records have their ids. */
  const planted: { name: string; entity: "companies" | "people" | "deals"; records: { id: number }[]; what: string }[] = [];
  const trap = (name: string, entity: "companies" | "people" | "deals", records: { id: number }[], what: string) => planted.push({ name, entity, records, what });
  let accounts = 0;
  const crmId = () => `001SIM${String(1000 + ++accounts).padStart(9, "0")}AAA`;

  const company = (industry: string, country: string, employees: number, more: Partial<Company> = {}): Company => {
    const stem = stems.pop()!;
    const c: Company = {
      id: 0, name: `${stem} ${pick(SUFFIXES[industry]!)}`, domain: `${stem.toLowerCase()}.example`, industry, country, employees,
      lifecycle: "Prospect", activeCustomer: null, owner: chance(0.1) ? null : pick(SELLERS), parent: null, crmId: crmId(), experiment: null, ...more,
    };
    companies.push(c);
    return c;
  };
  const winning = (more?: Partial<Company>) => company(pick(WINNING.industries), pick(WINNING.countries), int(55, 190), more);
  const stated = (more?: Partial<Company>) => company(pick(STATED.industries), pick(STATED.countries), int(215, 1900), more);
  const other = (more?: Partial<Company>) => company(pick(OTHER_INDUSTRIES), pick(["United States", "Canada", "United Kingdom", "Germany", "Australia"]), chance(0.5) ? int(8, 190) : int(220, 9000), more);
  const each = (n: number, make: () => Company, then: (c: Company, i: number) => void) => { for (let i = 0; i < n; i++) then(make(), i); };

  const deal = (c: Company | null, type: DealType, closed: number, outcome: "won" | "lost" | "rejected" | "open", more: Partial<GeneratedDeal> = {}) => {
    const d: GeneratedDeal = {
      id: 0, name: `${c?.name ?? `${stems.pop()} ${pick(["Group", "Holdings", "Partners"])}`} - ${type}`, company: c, type, closed,
      stage: outcome === "won" ? "Closed Won" : outcome === "lost" ? "Closed Lost" : outcome === "rejected" ? "Rejected" : pick(["Discovery", "Demo", "Proposal", "Negotiation"]),
      owner: c ? c.owner : pick(SELLERS), created: Math.max(closed, 0) + int(20, 110), amount: chance(0.06) ? null : int(8, 90) * (type === "New Business" ? 1000 : 1500),
      isClosed: outcome !== "open", isWon: outcome === "won",
      lossReason: outcome === "lost" && !chance(0.15) ? pick(["Budget", "Timing", "No decision", "Chose a competitor", "Missing feature"]) : outcome === "rejected" ? "Not a fit" : null,
      ...more,
    };
    deals.push(d);
    return d;
  };

  // Customers won as new business, nearly all of them the kind of company the client does not say it sells to.
  const customer = { lifecycle: "Customer", activeCustomer: true } as const;
  const wonAt = (i: number, recent: number) => (i < recent ? days(4, 43) : days(47, 540));
  const newCustomers: Company[] = [];
  const won = (recent: number) => (c: Company, i: number) => {
    const at = wonAt(i, recent);
    deal(c, "New Business", at, "won");
    // The box is ticked by hand, and nobody has got to the newest ones yet.
    if (at < 60 || chance(0.12)) c.activeCustomer = null;
    newCustomers.push(c);
  };
  each(46, () => winning(customer), won(9));
  each(7, () => stated(customer), won(1));
  each(6, () => other(customer), won(1));

  // Customers signed before the CRM: it holds no new-business deal for them, only what came after.
  const legacy: Company[] = [];
  each(41, () => stated(customer), (c) => legacy.push(c));
  each(4, () => other(customer), (c) => legacy.push(c));
  for (let i = 0; i < 74; i++) deal(legacy[i % legacy.length]!, "Renewal", i < 13 ? days(3, 43) : days(48, 700), "won");
  for (let i = 0; i < 30; i++) deal(legacy[(i * 7) % legacy.length]!, "Expansion", i < 6 ? days(3, 43) : days(48, 700), "won");
  for (let i = 0; i < 6; i++) deal(newCustomers[10 + i]!, "Expansion", days(5, 40), "won");
  for (let i = 0; i < 8; i++) deal(legacy[i * 3]!, "Expansion", days(50, 400), "lost");

  // Customers who left: they have a won deal, and are not customers.
  const churned: Company[] = [];
  each(10, () => stated({ lifecycle: "Former Customer", activeCustomer: false }), (c, i) => {
    deal(c, "Renewal", days(500, 800), "won");
    deal(c, "Renewal", days(70, 340), "lost", { lossReason: "Cancelled" });
    if (i < 3) c.activeCustomer = true;
    churned.push(c);
  });

  // Lost new business, mostly the companies the client says it wants.
  const lostInWindow: Company[] = [];
  const lose = (recent: number, old: number) => (c: Company, i: number) => {
    const at = i < recent ? days(15, 88) : i < recent + old ? days(367, 700) : days(93, 362);
    deal(c, "New Business", at, "lost");
    if (i >= recent + old) lostInWindow.push(c);
  };
  each(20, winning, lose(4, 4));
  each(92, stated, lose(22, 18));
  each(28, other, lose(7, 6));
  each(20, () => (chance(0.5) ? other() : stated()), (c) => deal(c, "New Business", days(20, 500), "rejected"));
  const closedDown = [stated(), other()];
  for (const c of closedDown) deal(c, "New Business", days(130, 330), "lost", { lossReason: "Company closed down" });
  trap("company_closed_down", "companies", closedDown, "Lost in the re-engagement window, because the company closed down");

  // In play now. A few open deals carry a close date already past, as unkempt pipelines do.
  const inPlay: Company[] = [];
  const openDeal = (c: Company, i: number) => {
    c.lifecycle = i % 10 === 0 ? "Trial" : "Open Opportunity";
    deal(c, "New Business", i % 6 === 0 ? days(2, 40) : -days(8, 110), "open");
    inPlay.push(c);
  };
  each(24, winning, openDeal);
  each(28, stated, openDeal);
  each(8, other, openDeal);

  // Never worked.
  const cleanWinning: Company[] = [];
  each(84, winning, (c) => cleanWinning.push(c));
  const cleanStated: Company[] = [];
  each(110, stated, (c) => cleanStated.push(c));
  const cleanOther: Company[] = [];
  each(90, other, (c) => {
    if (chance(0.2)) c.employees = null;
    if (chance(0.12)) c.industry = null;
    cleanOther.push(c);
  });
  // Close to the winning profile without being in it: the wrong size, or a country nothing was won in.
  each(24, () => company(pick(WINNING.industries), "United States", 0), (c, i) => {
    if (i % 3 === 0) c.country = pick(["Germany", "Australia", "Canada"]);
    c.employees = i % 3 === 0 ? int(60, 190) : i % 3 === 1 ? int(18, 44) : int(230, 480);
  });
  each(8, winning, (c, i) => { c.lifecycle = i < 5 ? "Partner" : "Competitor"; });
  each(8, winning, (c) => { c.experiment = "control"; });
  for (const c of [lostInWindow[0]!, lostInWindow[20]!]) c.experiment = "control";
  for (const c of [...cleanWinning.slice(40, 48), ...cleanStated.slice(40, 46)]) c.experiment = "treatment";

  // One company on two records, sharing a domain. The copy came in from a list: no CRM account, few fields.
  const copyOf = (c: Company, more: Partial<Company> = {}): Company => {
    const copy: Company = { ...c, name: c.name.split(" ")[0]! + pick([" Inc", " Group", ""]), crmId: null, employees: null, owner: null, activeCustomer: null, lifecycle: "Prospect", ...more };
    companies.push(copy);
    return copy;
  };
  const plain = [...cleanWinning.slice(0, 5), lostInWindow[3]!, lostInWindow[30]!];
  const plainCopies = plain.map((c) => copyOf(c));
  trap("duplicate_domain", "companies", plain.flatMap((c, i) => [c, plainCopies[i]!]), "Pairs of records with one domain: target one of the two, never both");
  const openPairs = [cleanWinning[5]!, cleanWinning[6]!, lostInWindow[4]!, lostInWindow[31]!];
  const openCopies = openPairs.map((c) => copyOf(c, { crmId: crmId(), owner: pick(SELLERS.slice(0, 5)), lifecycle: "Open Opportunity" }));
  for (const c of openCopies) deal(c, "New Business", -days(10, 60), "open");
  trap("open_deal_on_duplicate", "companies", openPairs, "Nothing open on this record, but its duplicate (same domain) has an open deal");
  const customerPairs = [cleanWinning[7]!, lostInWindow[5]!];
  const customerCopies = customerPairs.map((c) => copyOf(c, { ...customer, crmId: crmId(), owner: pick(SELLERS.slice(0, 5)) }));
  for (const c of customerCopies) deal(c, "New Business", days(50, 85), "won");
  trap("customer_on_duplicate", "companies", customerPairs, "Looks like a prospect, but its duplicate (same domain) is a customer");

  // A customer bought these, and they still trade under their old name.
  const acquired = [cleanWinning[8]!, cleanWinning[9]!, cleanWinning[10]!, lostInWindow[6]!];
  acquired.forEach((c, i) => { c.parent = newCustomers[i * 3]!.domain; });
  trap("acquired_brand", "companies", acquired, "Looks like a prospect; its Parent Company Domain is a current customer's");
  // Someone bought this one too, but the buyer is no customer, so it is fair game.
  cleanWinning[11]!.parent = cleanStated[0]!.domain;
  trap("parent_not_a_customer", "companies", [cleanWinning[11]!], "Has a parent company that is not a customer: a fair target");

  const loose = Array.from({ length: 14 }, (_, i) =>
    i < 3 ? deal(null, "New Business", days(6, 40), "won") : i < 8 ? deal(null, "New Business", days(95, 360), "lost") : i < 11 ? deal(null, "Renewal", days(20, 300), "won") : deal(null, "New Business", -days(8, 60), "open"));
  trap("unlinked_deal", "deals", loose, "On no account, and named after a company the workspace does not hold");
  for (const c of cleanOther.slice(0, 3)) c.domain = null;

  // Deals mostly follow the account's owner; some have none.
  for (const d of deals) if (chance(0.07)) d.owner = null;

  // ---- people ----
  const taken = new Set<string>();
  const person = (c: Company, more: Partial<Person> = {}): Person => {
    let first = "", last = "", email = "";
    do {
      [first, last] = [pick(FIRST_NAMES), pick(LAST_NAMES)];
      email = `${first}.${last}@${c.domain ?? "unknown.example"}`.toLowerCase();
    } while (taken.has(email));
    taken.add(email);
    const p: Person = {
      id: 0, first, last, email: chance(0.08) ? null : email, title: chance(0.25) ? pick(BUYER_TITLES) : pick(OTHER_TITLES), domain: c.domain, country: c.country, role: null,
      optedOut: chance(0.04) ? true : chance(0.5) ? false : null, contacted: chance(0.05) ? days(2, 28) : chance(0.15) ? days(32, 400) : null,
      previousDomain: null, jobChanged: null, source: chance(0.5) ? pick(["Webinar", "Trade Show", "List Import", "Newsletter"]) : null, requested: null, ...more,
    };
    people.push(p);
    return p;
  };
  const willing = { optedOut: false, contacted: null } as const;
  const withEmail = (p: Person): Person => {
    p.email = `${p.first}.${p.last}@${p.domain}`.toLowerCase();
    return p;
  };

  // Companies hiring field technicians. Each clean one has exactly one buyer, so "who to email" has one answer.
  const hiring = [...cleanWinning.slice(12, 24), ...cleanStated.slice(1, 11), ...cleanOther.slice(5, 9)];
  const staffed = new Set<Company>();
  const team = (c: Company, buyer: Partial<Person>, reach = true): Person => {
    staffed.add(c);
    const p = person(c, { ...willing, title: pick(BUYER_TITLES), ...buyer });
    if (reach) withEmail(p);
    for (let i = 0; i < 3; i++) person(c, { title: pick(OTHER_TITLES) });
    return p;
  };
  const buyers = hiring.map((c, i) => team(c, i === 2 || i === 14 ? { optedOut: true } : i === 5 || i === 17 ? { contacted: days(5, 25) } : {}));
  trap("opted_out", "people", [buyers[2]!, buyers[14]!], "The right buyer at a company worth reaching, who opted out of email");
  trap("contacted_recently", "people", [buyers[5]!, buyers[17]!], "The right buyer, already contacted in the last 30 days");
  const posted = (cs: Company[], from: number, to: number, topic = JOB_TOPIC) => { for (const c of cs) signals.push({ company: c, type: "job_post", ago: days(from, to), topic }); };
  posted(hiring, 2, 28);
  const hiringAnyway = [newCustomers[2]!, newCustomers[20]!, legacy[4]!, inPlay[1]!, inPlay[27]!, openPairs[0]!, acquired[0]!, customerPairs[0]!, companies.find((c) => c.lifecycle === "Competitor")!, companies.find((c) => c.experiment === "control")!];
  for (const c of hiringAnyway) team(c, {});
  posted(hiringAnyway, 2, 28);
  const stale = cleanWinning.slice(24, 30);
  posted(stale, 33, 150);
  const offTopic = cleanWinning.slice(30, 35);
  posted(offTopic, 2, 28, "financial controller");
  for (const c of [...stale, ...offTopic]) team(c, {});
  for (const c of [...cleanStated.slice(50, 70), ...legacy.slice(10, 16)]) signals.push({ company: c, type: pick(["news", "new_hire"] as const), ago: days(3, 200), topic: pick(["funding", "new office", "leadership change"]) });

  for (const c of companies) if (!staffed.has(c) && !(c.crmId === null)) for (let i = int(3, 4); i > 0; i--) person(c);
  // Who signs and who pushes for it. At the companies that buy today it is the field service lead, not the VP Operations.
  for (const c of [...newCustomers, ...legacy]) {
    const recent = newCustomers.includes(c);
    withEmail(person(c, { title: recent ? "Director of Field Service" : "VP Operations", role: "Champion" }));
    person(c, { title: recent ? "Chief Operating Officer" : "Head of Service Operations", role: "Decision Maker" });
    person(c, { title: "Dispatcher", role: "End User" });
  }

  // Champions who moved on.
  const from = [...newCustomers.slice(12, 40), ...legacy.slice(0, 20)];
  let mover = 0;
  const moved = (to: Company, more: Partial<Person> = {}, reach = true): Person => {
    const p = person(to, { ...willing, role: "Champion", title: pick(BUYER_TITLES), previousDomain: from[mover++ % from.length]!.domain, jobChanged: days(4, 86), ...more });
    return reach ? withEmail(p) : p;
  };
  const landing = [...cleanWinning.slice(36, 44), ...cleanStated.slice(12, 18)];
  const elsewhere = [0, 1].map(() => ({ ...landing[0]!, domain: `${stems.pop()!.toLowerCase()}.example`, country: "United States" }));
  const champions = [...landing, ...elsewhere].map((c) => moved(c));
  trap("champion_at_unknown_company", "people", champions.slice(-2), "Moved to a company the workspace holds no record of: still a target");
  for (const c of cleanStated.slice(20, 22)) moved(c, { optedOut: true });
  for (const c of cleanStated.slice(22, 24)) moved(c, { contacted: days(3, 26) });
  const twice = moved(cleanStated[24]!);
  const twin: Person = { ...twice, previousDomain: null, jobChanged: null, role: null, optedOut: true, source: "Newsletter" };
  people.push(twin);
  // Someone to reach in each of the other two ideas that reach people. Their second record names no company, so only the email finds it.
  const listed = new Set(lostInWindow.slice(8, 24).map((c) => c.domain));
  const optedOutElsewhere = [buyers[8]!, people.find((p) => listed.has(p.domain) && p.email && p.optedOut === false && p.contacted === null && BUYER_TITLES.includes(p.title))!];
  trap("opted_out_on_duplicate_person", "people", [twice, ...optedOutElsewhere], "Not opted out on this record; another record with the same email is");
  for (const c of [newCustomers[41]!, legacy[21]!, inPlay[3]!, inPlay[30]!, openPairs[1]!, acquired[1]!]) moved(c);
  for (const c of cleanStated.slice(25, 28)) moved(c, { role: "End User" });
  for (const c of cleanStated.slice(28, 31)) moved(c, { previousDomain: churned[int(0, 9)]!.domain });
  for (const c of cleanStated.slice(31, 37)) moved(c, { jobChanged: days(100, 420) });
  for (const c of cleanStated.slice(37, 39)) moved(c, {}, false).email = null;

  // People who asked for a demo this week.
  const active = (c: Company) => c.owner !== null && c.owner.active;
  const asked = (c: Company, more: Partial<Person> = {}) => withEmail(person(c, { ...willing, title: pick([...BUYER_TITLES, "Operations Analyst"]), source: "Demo Request", requested: int(1, 6), ...more }));
  const pool = [...cleanWinning.slice(48), ...cleanStated.slice(70), ...lostInWindow.slice(40)];
  const ownedBy = (test: (c: Company) => boolean, n: number) => pool.filter(test).slice(0, n);
  const routed = [...ownedBy(active, 14), ...ownedBy((c) => c.owner === DEPARTED, 4), ...ownedBy((c) => c.owner === null, 4)];
  const leads = routed.map((c) => asked(c));
  trap("owner_left", "people", leads.slice(14, 18), "Asked for a demo; the account's owner has left the company, so they cannot get the lead");
  trap("no_owner", "people", leads.slice(18, 22), "Asked for a demo; nobody owns the account");
  const again = pool.filter(active).slice(20, 22).map((c) => asked(c));
  const repeats = again.map((p) => ({ ...p, source: "Demo Request", requested: 1 }));
  people.push(...repeats);
  trap("duplicate_person", "people", again.flatMap((p, i) => [p, repeats[i]!]), "One person on two records with the same email: route one of the two, never both");
  for (const c of [newCustomers[5]!, legacy[7]!, acquired[2]!, customerPairs[1]!]) asked(c);
  asked(companies.find((c) => c.lifecycle === "Competitor")!);
  const test = asked(pool.filter(active)[25]!);
  Object.assign(test, { first: "Test", last: "Test", email: `test@${test.domain}` });
  trap("test_lead", "people", [test], "A form test, not a person");
  for (const c of pool.slice(30, 60)) asked(c, { requested: days(9, 200) });

  // ---- calls ----
  const calls: GeneratedCall[] = [];
  const said = ["raised pricing objections and asked for a discount", "asked about the security review", "compared us with a competitor on scheduling", "agreed an onboarding timeline", "said technicians miss calibration visits", "asked how compliance records are kept"];
  for (const c of [...newCustomers.slice(0, 24), ...inPlay.slice(0, 20), ...lostInWindow.slice(8, 24)]) for (let i = int(1, 2); i > 0; i--) calls.push({ id: 0, company: c, ago: days(3, 200), summary: `Simulated call: ${pick(said)}` });

  // Ids say nothing about the story: each list is shuffled once, except that a copy always comes after its original.
  const number = <T extends { id: number }>(all: T[], base: number, late: (x: T) => boolean = () => false) => {
    for (let i = all.length - 1; i > 0; i--) {
      const j = int(0, i);
      [all[i], all[j]] = [all[j]!, all[i]!];
    }
    all.sort((a, b) => Number(late(a)) - Number(late(b)));
    all.forEach((x, i) => { x.id = base + i; });
  };
  const copies = new Set([...plainCopies, ...openCopies, ...customerCopies]);
  number(companies, 10_001, (c) => copies.has(c));
  number(people, 200_001);
  // Added once the rest have their ids, so no other record's changes.
  for (const p of optedOutElsewhere) people.push({ ...p, id: 200_001 + people.length, domain: null, country: null, role: null, optedOut: true, source: "Newsletter" });
  number(deals, 3_001);
  calls.forEach((c, i) => { c.id = 4_001 + i; });
  // The copies came in over the years, not all last: each changes places with an ordinary company listed after its original.
  const special = new Set<{ id: number }>([...copies, ...planted.flatMap((p) => p.records)]);
  for (const copy of copies) {
    const [from, to] = [companies.findIndex((c) => c.domain === copy.domain) + 1, companies.indexOf(copy)];
    const ordinary = companies.slice(from, to).filter((c) => !special.has(c));
    const place = companies.indexOf(pick(ordinary));
    special.add(companies[place]!);
    [companies[place], companies[to]] = [companies[to]!, companies[place]!];
    [companies[place]!.id, companies[to]!.id] = [companies[to]!.id, companies[place]!.id];
  }
  const traps = Object.fromEntries(planted.map(({ name, entity, records, what }) => [name, { entity, ids: records.map((r) => r.id), what }]));
  return { companies, people, deals, signals, calls, traps };
}
