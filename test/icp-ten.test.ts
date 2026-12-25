/** The ten ordinary profiles of the independent review, from the agent's reading to a person's yes and after it (ORCHID-745). */
import { expect, setDefaultTimeout, test } from "bun:test";
import { approvedProfile } from "../src/core/icp.ts";
import { cleanUp, client, g, limits } from "./icp-agent.ts";
import { TEN } from "./icp-profiles.ts";

// Each reading of the deals runs a fake `clay` process per page.
setDefaultTimeout(60_000);
cleanUp();

for (const [i, p] of TEN.entries()) {
  test(`one yes approves profile ${i + 1} as it was read, and it isn't asked about again: ${p.text.slice(0, 40).replace(/\s+/g, " ")}…`, async () => {
    // Every industry the client's companies hold wins often, the ruled-out ones too.
    const countries = p.limits.split(" | ")[1]!.split(",");
    const size = Number(p.limits.split("-")[0]) || 100;
    const c = client(p.text, p.clay.flatMap((x) => [...countries, "France"].map((y) => g(12, 12, size + 10, y, x))), p.clauses);
    const d = await c.page();
    expect(d.clauses.map((x) => x.quote)).toHaveLength(p.clauses.length);
    const asked = d.clauses.filter((x) => x.is === "asked").length;
    // One gw reads whole by itself can get a change recommended, as before; the others wait for the yes.
    if (asked) expect(d.options.filter((o) => o.recommended && o.choice !== "stated")).toEqual([]);
    if (asked) expect(d.checks.join("\n")).toContain(`The onboarding agent read ${asked === 1 ? "one clause" : `${asked} clauses`} that gw can't confirm`);
    for (const x of d.clauses.filter((y) => y.is === "asked")) expect(d.checks.join("\n")).toContain(`"${x.quote}"`);
    c.yes({ rule: "stated" });
    expect(limits(approvedProfile(c.f, "acme")!.rule)).toBe(p.limits);
    // The deals again, after the yes: what was agreed stays agreed, and what is ruled out stays out.
    const after = await c.page();
    expect(after.checks.filter((x) => /onboarding agent|couldn't tell/.test(x))).toEqual([]);
    for (const x of p.never) expect(after.never.toLowerCase()).toContain(x);
    expect(after.options.flatMap((o) => o.rule.industries ?? []).filter((x) => p.never.includes(x))).toEqual([]);
  });
}
