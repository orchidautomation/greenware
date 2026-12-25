import { realisticWorld } from "../src/clay/twin-world/index.ts";
import type { AnswerKey, Idea } from "../src/clay/twin-world/key.ts";
import type { Targeted } from "../src/clay/twin-world/score.ts";

/** One right play for an idea, and ways to get it wrong. The scorer must pass `right` and none of the others. */
export function plays(key: AnswerKey, idea: Idea): Record<string, Targeted[]> {
  const k = key.ideas[idea];
  const { records } = realisticWorld();
  const held = records[k.entity];
  const site = (id: number) => String(held.find((r) => r.id === id)!.fields[k.entity === "people" ? "email" : "domain"]);
  const row = (record: number | string, of = record): Targeted => (k.owners ? { record, owner: k.owners[of] ?? null } : record);
  const ids = [...k.target, ...k.oneOf.map(([one]) => one!)];
  const right = ids.map((id) => row(id));
  const wrongEntity = records[k.entity === "people" ? "companies" : "people"];
  const owned = ids.find((id) => k.owners?.[id]);
  const orphan = ids.find((id) => k.owners?.[id] === null);
  const [ann, ben] = key.reps.filter((r) => r.active).map((r) => r.id);
  const other = k.owners?.[owned!] === ann ? ben! : ann!;
  const but = (id: number | undefined, owner: string | null) => right.map((r) => (typeof r === "object" && r.record === id ? { record: r.record, owner } : r));
  return {
    right,
    "right, by email or domain": ids.map((id) => row(site(id), id)),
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
      "sent to the owner who left": but(orphan, key.reps.find((r) => !r.active)!.id),
      "one owner missing": right.map((r) => (typeof r === "object" && r.record === owned ? { record: r.record } : r)),
      "no owners at all": ids,
      "two owners for one record": [...right, { record: owned!, owner: other }],
      "two owners, the right one last": [{ record: owned!, owner: other }, ...right],
    } : {}),
  };
}
