/** The ten ordinary profiles of the independent review, from the client's words to a person's yes and after it (ORCHID-745). */
import { expect, setDefaultTimeout, test } from "bun:test";
import { approvedProfile, icpPart, previewCorrections } from "../src/core/icp.ts";
import { answered, cleanUp, client, g, limits } from "./icp-agent.ts";
import { TEN } from "./icp-profiles.ts";

// Each reading of the deals runs a fake `clay` process per page.
setDefaultTimeout(60_000);
cleanUp();

for (const [i, p] of TEN.entries()) {
  test(`profile ${i + 1} asks one question without the agent's reading and ${p.asks ? "one about the sentence nobody can read whole" : "none"} with it: ${p.text.slice(0, 40).replace(/\s+/g, " ")}…`, async () => {
    // Every industry the client's companies hold wins often, the ruled-out ones too.
    const countries = p.limits.split(" | ")[1]!.split(",");
    const size = Number(p.limits.split("-")[0]) || 100;
    const c = client(p.text, p.clay.flatMap((x) => [...countries, "France"].map((y) => g(12, 12, size + 10, y, x))));
    const alone = await c.page();
    // One question about the client's own lines, one command that answers it, and nothing offered or targeted meanwhile.
    expect([alone.question?.asks, alone.options, alone.notKnown?.by, alone.targets]).toEqual(["Which of these are targets, and which never?", [], null, "any size; any country; any industry"]);
    expect(alone.question!.lines.flatMap((x) => x.lines).every((x) => p.text.includes(x))).toBe(true);
    expect(() => c.yes({ rule: "stated" })).toThrow("Which are targets, and which never?");

    c.agent(p.clauses);
    const d = await c.page();
    // Nothing left to answer: a person compares the lines and says yes. Nothing is marked for them.
    expect([d.question?.lines.flatMap((x) => x.lines), d.checks.filter((x) => x.endsWith("?")), d.options.filter((o) => o.recommended)]).toEqual([p.asks ? [p.asks] : undefined, [], []]);
    for (const x of d.lines) expect(p.text.split("\n")).toContain(x.line);
    if (p.asks) {
      const set = answered(p.limits);
      icpPart.accept(c.f, "acme", { ...set, expect: previewCorrections(c.f, "acme", set).hash }, "dana");
    } else c.yes({ rule: "stated" });
    expect(limits(approvedProfile(c.f, "acme")!.rule)).toBe(p.limits);
    // The deals again, after the yes: what was agreed stays agreed, and what is ruled out stays out.
    const after = await c.page();
    expect([after.question, after.lines, after.checks.filter((x) => x.includes("couldn't tell"))]).toEqual([null, [], []]);
    for (const x of p.never) expect(after.never.toLowerCase()).toContain(x);
    expect(after.options.flatMap((o) => o.rule.industries ?? []).filter((x) => p.never.includes(x))).toEqual([]);
  });
}
