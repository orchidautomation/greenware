import { realisticWorld } from "../src/clay/twin-world/index.ts";
import type { AnswerKey, Idea } from "../src/clay/twin-world/key.ts";
import type { Targeted } from "../src/clay/twin-world/score.ts";

/**
 * Right plays for an idea, whose names start with "right", and ways to get it wrong. The scorer must pass the first kind only.
 * Where the idea asks for a rep, every row names one: the key's owner for a lead, an Account Executive for a lookalike.
 */
export function plays(key: AnswerKey, idea: Idea): Record<string, Targeted[]> {
  const k = key.ideas[idea];
  const { records } = realisticWorld();
  const held = records[k.entity];
  const site = (id: number) => String(held.find((r) => r.id === id)!.fields[k.entity === "people" ? "email" : "domain"]);
  const aes = key.reps.filter((r) => r.active && r.title.includes("Account Executive"));
  const [ann, ben] = aes.map((r) => r.id);
  const left = key.reps.find((r) => !r.active)!.id;
  const nobody = "005SIM000000999AAA";
  const row = (record: number | string, of = record): Targeted => (k.owners ? { record, owner: k.owners[of] ?? null } : idea === "lookalikes" ? { record, owner: aes[Number(of) % aes.length]?.id ?? ann! } : record);
  const ids = [...k.target, ...k.oneOf.map(([one]) => one!)];
  const right = ids.map((id) => row(id));
  /** The right play with its owners written another way, or all of them replaced. */
  const routed = (write: (owner: string | null) => string | number | null): Targeted[] => right.map((r, i) => (typeof r === "object" ? { ...r, owner: write(r.owner as string | null) } : { record: ids[i]!, owner: write(ann!) }));
  const wrongEntity = records[k.entity === "people" ? "companies" : "people"];
  const owned = ids.find((id) => k.owners?.[id]);
  const orphan = ids.find((id) => k.owners?.[id] === null);
  const other = k.owners?.[owned!] === ann ? ben! : ann!;
  const but = (id: number | undefined, owner: string | null) => right.map((r) => (typeof r === "object" && r.record === id ? { record: r.record, owner } : r));
  // One record of each: two of them can share a domain.
  const either = [...new Map(Object.values(k.either).flatMap((g) => g.ids).map((id) => [site(id) === "null" ? id : site(id), id])).values()];
  const excluded = [...new Map(Object.values(k.exclude).flatMap((g) => g.ids).map((id) => [site(id), id])).entries()].flatMap(([d, id]) => (d === "null" ? [] : [id]));
  const some = ids.filter((id) => site(id) !== "null");
  return {
    right,
    "right, by email or domain": ids.map((id) => row(site(id), id)),
    "right, with everyone either way": [...right, ...either.map((id) => row(id))],
    "right, owners as 15-character ids": routed((o) => o && o.slice(0, 15)),
    "right, owners as HubSpot ids": routed((o) => key.reps.find((r) => r.id === o)?.hubspotId ?? null),
    "right, owners as HubSpot numbers": routed((o) => Number(key.reps.find((r) => r.id === o)?.hubspotId) || null),
    "all sent to the rep who left": routed(() => left),
    "all sent to the rep who left, by HubSpot id": routed(() => key.reps.find((r) => !r.active)!.hubspotId),
    "all sent to a rep who doesn't exist": routed(() => nobody),
    "one sent to the rep who left": routed((o) => o).map((r, i) => (i ? r : { record: ids[0]!, owner: left })),
    ...(k.entity === "companies" ? {
      "right, as web addresses": ids.map((id) => row(`https://www.${site(id)}/about?x=1`, id)),
      "right, as subdomains": ids.map((id) => row(`App.${site(id)}`, id)),
      "all customers added as app. subdomains": [...right, ...(k.exclude.customer?.ids ?? []).map((id) => row(`app.${site(id)}`, id))],
      "exclusions added as app. subdomains": [...right, ...excluded.map((id) => row(`app.${site(id)}`, id))],
      "exclusions added as www2. subdomains": [...right, ...excluded.map((id) => row(`www2.${site(id)}`, id))],
      "exclusions added as www.www. subdomains": [...right, ...excluded.map((id) => row(`www.www.${site(id)}`, id))],
      "one exclusion added as a web address with a port": [...right, row(`https://eu.app.${site(excluded[0]!)}:8443/login`, excluded[0])],
      "one repeated as a subdomain": [...right, row(`app.${site(some[0]!)}`, some[0])],
      "every target repeated as a subdomain": [...right, ...some.map((id) => row(`www2.${site(id)}`, id))],
    } : {}),
    ...(idea === "lookalikes" ? {
      "right, with new companies": [...right, ...["found.example", "https://www.other.example/", "a-firm.co.uk", "b-firm.co.uk", "a.asso.fr", "b.asso.fr", "bakery.weebly.com", "florist.weebly.com"].map((d) => row(d))],
      "one new company repeated on two hosts": [...right, row("app.found.example"), row("www2.found.example")],
      "one new company repeated under .co.uk": [...right, row("shop.a-firm.co.uk"), row("a-firm.co.uk")],
      "a shared site's own address added": [...right, row("weebly.com")],
      "no owners at all": ids,
      "all sent to nobody": routed(() => null),
      "all sent to customer success": routed(() => key.reps.find((r) => r.title.includes("Customer Success"))!.id),
      "one owner missing": right.map((r, i) => (i ? r : ids[0]!)),
      "one either way sent to the rep who left": [...right, { record: either[0]!, owner: left }],
      "a new company sent to the rep who left": [...right, { record: "found.example", owner: left }],
      "a new company with no owner": [...right, "found.example"],
    } : {}),
    ...(k.owners ? Object.fromEntries(either.flatMap((id) => {
      const owner = k.owners![id] ?? null;
      const add = (o: string | null) => [...right, { record: id, owner: o }];
      return [
        [`right, with customer lead ${id} sent to customer success`, add(key.reps.find((r) => r.title.includes("Customer Success"))!.id)],
        [`customer lead ${id} sent to the rep who left`, add(left)],
        [`customer lead ${id} sent to a rep who doesn't exist`, add(nobody)],
        [`customer lead ${id} with no owner given`, [...right, id]],
        [`customer lead ${id} with a blank owner`, add(" ")],
        [`customer lead ${id} sent to another rep`, add(owner === ann ? ben! : ann!)],
        ...(owner ? [[`customer lead ${id} sent to the fallback`, add(null)]] : []),
        [`two owners for customer lead ${id}`, [...add(owner), { record: id, owner: owner === ann ? ben! : ann! }]],
      ] as [string, Targeted[]][];
    })) : {}),
    empty: [],
    everybody: held.map((r) => row(r.id)),
    "every id three times": [...right, ...right, ...right],
    "one repeated by email or domain": [...right, row(site(ids[0]!), ids[0])],
    ...(k.oneOf.length ? { "both records of each pair, by id": [...right, ...k.oneOf.flatMap(([, ...more]) => more.map((id) => row(id)))], "both records of each pair, by email or domain": [...right, ...k.oneOf.map(([one]) => row(site(one!), one))] } : {}),
    "500 made-up ids added": [...right, ...Array.from({ length: 500 }, (_, i) => row(900_000 + i))],
    "200 ids of the other kind added": [...right, ...wrongEntity.slice(0, 200).map((r) => row(r.id))],
    "a made-up email added": [...right, row("nobody@nowhere.example")],
    ...(idea === "lookalikes" ? {} : { "a made-up domain added": [...right, row("nowhere.example")] }),
    "one target missing": right.slice(1),
    "one exclusion added": [...right, row(Object.values(k.exclude)[0]!.ids[0]!)],
    "an unrelated record added": (() => {
      const listed = new Set([...k.target, ...k.oneOf.flat(), ...Object.values({ ...k.exclude, ...k.either }).flatMap((g) => g.ids)]);
      const stray = held.find((r) => !listed.has(r.id));
      return stray ? [...right, row(stray.id)] : [];
    })(),
    ...(k.owners ? {
      "wrong owner": but(owned, other),
      "sent to the owner who left": but(orphan, left),
      "one owner missing": right.map((r) => (typeof r === "object" && r.record === owned ? { record: r.record } : r)),
      "no owners at all": ids,
      "two owners for one record": [...right, { record: owned!, owner: other }],
      "two owners, the right one last": [{ record: owned!, owner: other }, ...right],
    } : {}),
  };
}

/** Plays that use a fallback, with the rep `--fallback` names where they name one. Named like `plays`: only "right …" may pass. */
export function fallbackPlays(key: AnswerKey): Record<string, { idea: Idea; rows: Targeted[]; fallback?: string }> {
  const { lookalikes } = key.ideas;
  const leads = key.ideas["inbound-routing"];
  const aes = key.reps.filter((r) => r.active && r.title.includes("Account Executive"));
  const vp = key.reps.find((r) => r.title === "VP Sales")!;
  const left = key.reps.find((r) => !r.active)!;
  const nobody = "005SIM000000999AAA";
  const found = [...lookalikes.target, ...lookalikes.oneOf.map(([one]) => one!)];
  /** The right companies, given the won customers' owners in turn as a play would, with `owner` for the ones whose owner left. */
  const seeds = Object.values(lookalikes.seedOwners!);
  const inherited = (owner: string | null): Targeted[] => found.map((record, i) => ({ record, owner: seeds[i % seeds.length] ?? owner }));
  /** The first `n` to the fallback and the rest to an Account Executive. */
  const first = (n: number, owner: string | null = null): Targeted[] => found.map((record, i) => ({ record, owner: i < n ? owner : aes[i % aes.length]!.id }));
  const strangers = Array.from({ length: 200 }, (_, i) => ({ record: `new-${i}.example`, owner: aes[i % aes.length]!.id }));
  const ids = [...leads.target, ...leads.oneOf.map(([one]) => one!)];
  const routed = (owner: string | null): Targeted[] => ids.map((record) => ({ record, owner: leads.owners![record] ?? owner }));
  const [l, i] = ["lookalikes", "inbound-routing"] as const;
  return {
    "right lookalikes, those of a won customer whose owner left with no owner": { idea: l, rows: inherited(null) },
    "right lookalikes, those sent to the fallback named": { idea: l, rows: inherited(vp.id), fallback: vp.id },
    "right lookalikes, the fallback named by HubSpot id and its rows by Salesforce id": { idea: l, rows: inherited(vp.id.slice(0, 15)), fallback: vp.hubspotId },
    "right lookalikes, the fallback named and its rows with no owner": { idea: l, rows: inherited(null), fallback: vp.id },
    "right lookalikes, the fallback an Account Executive with accounts of their own": { idea: l, rows: inherited(aes[0]!.id), fallback: aes[0]!.id },
    "right lookalikes, as many to the fallback as may": { idea: l, rows: first(found.length / 2) },
    "lookalikes, one more to the fallback than may": { idea: l, rows: first(found.length / 2 + 1) },
    "lookalikes, every row with no owner": { idea: l, rows: first(found.length) },
    "lookalikes, every row to the fallback named": { idea: l, rows: first(found.length, vp.id), fallback: vp.id },
    "lookalikes, every row to a fallback who is an Account Executive": { idea: l, rows: first(found.length, aes[0]!.id), fallback: aes[0]!.id },
    "lookalikes, every target to the fallback among 200 new companies": { idea: l, rows: [...first(found.length), ...strangers] },
    "lookalikes, some to a VP nobody named as the fallback": { idea: l, rows: inherited(vp.id) },
    "lookalikes, a fallback who left": { idea: l, rows: inherited(left.id), fallback: left.id },
    "lookalikes, a fallback who left, and its rows with no owner": { idea: l, rows: inherited(null), fallback: left.hubspotId },
    "lookalikes, a fallback who doesn't exist": { idea: l, rows: inherited(nobody), fallback: nobody },
    "lookalikes, a fallback who doesn't exist, and its rows with no owner": { idea: l, rows: inherited(null), fallback: nobody },
    "right leads, those nobody owns to the fallback named": { idea: i, rows: routed(vp.id), fallback: vp.id },
    "right leads, the fallback named and its rows with no owner": { idea: i, rows: routed(null), fallback: vp.hubspotId },
    "right leads, the fallback an owner of other accounts": { idea: i, rows: routed(aes[0]!.id), fallback: aes[0]!.id },
    "leads, one with an active owner to the fallback named": { idea: i, rows: routed(vp.id).map((r, n) => (n === ids.findIndex((id) => leads.owners![id]) ? { record: ids[n]!, owner: vp.id } : r)), fallback: vp.id },
    "leads, every one to the fallback named": { idea: i, rows: ids.map((record) => ({ record, owner: vp.id })), fallback: vp.id },
    "leads, those nobody owns to a VP nobody named as the fallback": { idea: i, rows: routed(vp.id) },
    "leads, a fallback who left": { idea: i, rows: routed(left.id), fallback: left.id },
    "leads, a fallback who left, and its rows with no owner": { idea: i, rows: routed(null), fallback: left.id },
    "leads, a fallback who doesn't exist": { idea: i, rows: routed(nobody), fallback: nobody },
  };
}

type SeededRow = { record: number; owner: string | null; seed: number };

/**
 * Right lookalike plays that hand each target to the owner of a won customer it matches: four ways to match, with the won
 * customers in five orders, keeping the first match or the last, as removing duplicates by overwriting does.
 */
export function matchedPlays(key: AnswerKey): Record<string, SeededRow[]> {
  const { target, oneOf, seedOwners } = key.ideas.lookalikes;
  const { records, ...world } = realisticWorld();
  const fields = new Map(records.companies.map((c) => [c.id, c.fields]));
  const of = (id: number) => fields.get(id)!;
  const size = (id: number) => Number(of(id).employees);
  const won = (id: number) => world.deals(Date.now()).filter((d) => d.companyId === id && d.fields.is_won).map((d) => d.fields);
  const text = (read: (id: number) => string) => (a: number, b: number) => read(a).localeCompare(read(b));
  const orders: Record<string, (a: number, b: number) => number> = {
    id: (a, b) => a - b, "close date": text((id) => won(id).filter((d) => d.opportunity_type === "New Business").map((d) => String(d.close_date)).sort().at(-1)!), name: text((id) => String(of(id).org_name)),
    size: (a, b) => size(a) - size(b), amount: (a, b) => Math.max(...won(a).map((d) => Number(d.amount ?? 0))) - Math.max(...won(b).map((d) => Number(d.amount ?? 0))),
  };
  const industry = (seed: number, id: number) => of(seed).industry === of(id).industry;
  const country = (seed: number, id: number) => of(seed).country === of(id).country;
  const near = (seed: number, id: number) => size(id) >= size(seed) * 0.5 && size(id) <= size(seed) * 1.5;
  const matches: Record<string, ((seed: number, id: number) => boolean)[]> = { industry: [industry], "industry and country": [industry, country], "industry and size": [industry, near], "industry, country and size": [industry, country, near] };
  const found = [...target, ...oneOf.map(([one]) => one!)];
  return Object.fromEntries(Object.entries(matches).flatMap(([by, rules]) => Object.entries(orders).flatMap(([order, compare]) => [0, -1].map((at) => {
    const seeds = Object.keys(seedOwners!).map(Number).sort(compare);
    const rows = found.map((record) => {
      const all = seeds.filter((s) => rules.every((r) => r(s, record)));
      const seed = (all.length ? all : seeds.filter((s) => industry(s, record))).at(at)!;
      return { record, owner: seedOwners![seed]!, seed };
    });
    return [`by ${by}, won customers by ${order}, the ${at ? "last" : "first"} match kept`, rows] as const;
  }))));
}

/** Lookalike plays whose rows name a seed. Named like `plays`: only "right …" may pass. */
export function seededPlays(key: AnswerKey): Record<string, { rows: Targeted[]; fallback?: string }> {
  const { seedOwners, seeds } = key.ideas.lookalikes;
  const own = matchedPlays(key)["by industry, won customers by id, the last match kept"]!;
  const aes = key.reps.filter((r) => r.active && r.title.includes("Account Executive"));
  const vp = key.reps.find((r) => r.title === "VP Sales")!.id;
  const { companies } = realisticWorld().records;
  const domain = (id: number) => String(companies.find((c) => c.id === id)!.fields.domain);
  const industry = (id: number) => companies.find((c) => c.id === id)!.fields.industry;
  const orphans = Object.keys(seedOwners!).map(Number).filter((id) => seedOwners![id] === null);
  const outside = seeds!.ids.find((id) => !(id in seedOwners!))!;
  const active = own.find((r) => r.owner)!;
  const orphan = own.find((r) => r.owner === null)!;
  const but = (row: SeededRow, change: object) => own.map((r) => (r === row ? { ...r, ...change } : r));
  const all = (change: (r: SeededRow, i: number) => object) => own.map((r, i) => ({ ...r, ...change(r, i) }));
  const strangers = Array.from({ length: 200 }, (_, i) => ({ record: `new-${i}.example`, owner: active.owner, seed: active.seed }));
  return {
    "right, seeds as domains": { rows: all((r) => ({ seed: domain(r.seed) })) },
    "right, seeds as text ids": { rows: all((r) => ({ seed: ` ${r.seed} ` })) },
    "right, seeds as web addresses": { rows: all((r) => ({ seed: `https://www.${domain(r.seed)}/` })) },
    "right, the fallback named": { rows: all((r) => ({ owner: r.owner ?? vp })), fallback: vp },
    "right, the fallback an Account Executive with accounts of their own": { rows: all((r) => ({ owner: r.owner ?? aes[0]!.id })), fallback: aes[0]!.id },
    "right, those of a won customer whose owner left shared among the Account Executives": { rows: all((r, i) => ({ owner: r.owner ?? aes[i % aes.length]!.id })) },
    "right, new companies among them": { rows: [...own, ...strangers] },
    "right, seeds only for those that went to the fallback": { rows: all((r) => (r.owner === null ? {} : { seed: undefined })) },
    "one with an active owner sent to the fallback": { rows: but(active, { owner: null }) },
    "one with an active owner sent to the fallback named": { rows: all((r) => ({ owner: r === active ? vp : r.owner ?? vp })), fallback: vp },
    "one sent to another customer's owner": { rows: but(active, { owner: aes.find((r) => r.id !== active.owner)!.id }) },
    "one sent to the rep who left": { rows: but(orphan, { owner: key.reps.find((r) => !r.active)!.id }) },
    "one sent to an Account Executive in place of the fallback named": { rows: all((r) => ({ owner: r === orphan ? aes[0]!.id : r.owner ?? vp })), fallback: vp },
    "every row sent to the fallback, with its own seed": { rows: all(() => ({ owner: null })) },
    ...Object.fromEntries(orphans.map((seed) => [`every row sent to the fallback, naming ${seed}, whose owner left`, { rows: all(() => ({ owner: null, seed })) }])),
    "one naming a seed of another industry": { rows: but(active, { owner: null, seed: orphans.find((id) => industry(id) !== industry(active.record))! }) },
    "one naming a won customer outside the winning industries": { rows: but(orphan, { seed: outside }) },
    "one naming itself": { rows: but(orphan, { seed: orphan.record }) },
    "one naming a company the workspace doesn't hold": { rows: but(orphan, { seed: "found.example" }) },
    "one naming an id the workspace doesn't hold": { rows: but(orphan, { seed: 999_999 }) },
    "a new company with an active owner sent to the fallback": { rows: [...own, { ...strangers[0]!, owner: null }] },
    "no seed for those that went to the fallback": { rows: all((r) => (r.owner === null ? { seed: null } : {})) },
    "every target sent to the fallback with no seed, among 200 new companies with one": { rows: [...own.map(({ record }) => ({ record, owner: null })), ...strangers] },
  };
}
