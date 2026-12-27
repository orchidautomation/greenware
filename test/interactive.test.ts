import { afterEach, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { rl } from "../src/herdr/interactive.ts";

test("the popup line reader keeps every buffered line (piped or relayed input)", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  input.end("first answer\n\n\nlast\n");
  const r = rl(input, output);
  const got = [await r.question("1 "), await r.question("2 "), await r.question("3 "), await r.question("4 "), await r.question("5 ")];
  r.close();
  expect(got).toEqual(["first answer", "", "", "last", null]);
});

test("the onboarding popup adds a client from a domain, signs in when needed, and researches it", async () => {
  const { clientPopup } = await import("../src/herdr/interactive.ts");
  const { tempFactory } = await import("./helpers.ts");
  const { loadClient, clientDir } = await import("../src/core/factory.ts");
  const { existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const t = tempFactory();
  try {
    const answers = ["https://www.globex.example/", "", "Globex"];
    const asker = { question: async () => answers.shift() ?? null, close: () => {} };
    const logins: string[] = [];
    const code = await clientPopup(t.f, { asker, login: (home) => (logins.push(home), true) });
    expect(code).toBe(0);
    const c = loadClient(t.f, "globex");
    expect(c).toMatchObject({ name: "Globex", domain: "globex.example", clayWorkspaceId: "ws_demo2" }); // acme pins ws_demo: one workspace per client
    expect(logins).toEqual([]); // the twin answers whoami, so no sign-in was needed
    expect(existsSync(join(clientDir(t.f, "globex"), "research", "brief.md"))).toBe(true);
  } finally {
    t.cleanup();
  }
});

test("the onboarding popup: a proposed standard that holds a password isn't accepted or shown, and the client stays set up (ORCHID-757)", async () => {
  const { clientPopup } = await import("../src/herdr/interactive.ts");
  const { tempFactory } = await import("./helpers.ts");
  const { clientDir, loadClient } = await import("../src/core/factory.ts");
  const { loadStandards } = await import("../src/core/standards.ts");
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const t = tempFactory();
  const secret = ["hunter", "22abc"].join("");
  const said: string[] = [];
  const log = console.log;
  console.log = (...a) => void said.push(a.join(" "));
  try {
    const answers = ["https://www.globex.example/", "", "Globex"];
    let asked = 0;
    const question = async (q: string) => {
      if (!q.startsWith("Press Enter to approve")) return answers.shift() ?? null;
      asked++;
      writeFileSync(join(clientDir(t.f, "globex"), "standards.proposed.json"), JSON.stringify({ standards: [{ key: "customer.definition", rule: `Log in with password: ${secret}` }] }));
      return "y";
    };
    expect(await clientPopup(t.f, { asker: { question, close: () => {} }, login: () => true })).toBe(0);
    // The proposal changed after the page was shown, so the first yes approves nothing and it asks again.
    expect(asked).toBe(2);
    expect(said.join(" ").replace(/\s+/g, " ")).toContain("Research's proposal looks like it holds a password, so it isn't shown, and approving doesn't save it");
    expect(said.join("\n")).not.toContain(secret);
    expect([loadClient(t.f, "globex").name, loadStandards(t.f, "globex")]).toEqual(["Globex", []]);
  } finally {
    console.log = log;
    t.cleanup();
  }
});

test("the onboarding popup accepts only the standards it showed: a proposal or a standard changed meanwhile is left as it is (ORCHID-757)", async () => {
  const { clientPopup } = await import("../src/herdr/interactive.ts");
  const { tempFactory } = await import("./helpers.ts");
  const { clientDir } = await import("../src/core/factory.ts");
  const { loadStandards, setStandard } = await import("../src/core/standards.ts");
  const { existsSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const changes = [
    (f: Parameters<typeof setStandard>[0]) => writeFileSync(join(clientDir(f, "globex"), "standards.proposed.json"), JSON.stringify({ standards: [{ key: "customer.definition", rule: "Nobody was shown this" }] })),
    (f: Parameters<typeof setStandard>[0]) => void setStandard(f, "globex", { key: "customer.definition", rule: "Decided meanwhile" }),
  ];
  for (const [i, change] of changes.entries()) {
    const t = tempFactory();
    const said: string[] = [];
    const log = console.log;
    console.log = (...a) => void said.push(a.join(" "));
    try {
      const answers = ["https://www.globex.example/", "", "Globex"];
      let asked = 0;
      // The yes comes after the change; then the page is shown again, and nobody answers it.
      const question = async (q: string) => (!q.startsWith("Press Enter to approve") ? (answers.shift() ?? null) : asked++ ? null : (change(t.f), "y"));
      expect(await clientPopup(t.f, { asker: { question, close: () => {} }, login: () => true })).toBe(0);
      expect(asked).toBe(2);
      expect(said.join(" ").replace(/\s+/g, " ")).toContain("Nothing was approved: globex's sheet changed since you read it.");
      expect(loadStandards(t.f, "globex").map((s) => s.rule)).toEqual(i ? ["Decided meanwhile"] : []);
      expect(existsSync(join(clientDir(t.f, "globex"), "standards.proposed.json"))).toBe(true);
    } finally {
      console.log = log;
      t.cleanup();
    }
  }
});
