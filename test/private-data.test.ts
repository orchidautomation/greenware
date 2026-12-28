import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, EXIT_DENIED } from "../src/clay/clayx.ts";
import { gwClay } from "../src/cli/gw-clay.ts";
import { ignoreLinesCheck, ignoreLinesFixed } from "../src/cli/ignore-lines.ts";
import { BUILT_GRAPH, writeBuiltGraph } from "../src/core/built-graph.ts";
import { FACTORY_GITIGNORE, loadClient } from "../src/core/factory.ts";
import { collectFunctions } from "../src/core/functions.ts";
import { collectClayFacts } from "../src/core/onboard.ts";
import { collectAudienceProfiles } from "../src/core/onboard-profiles.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { parseGoLive, shown } from "../src/core/golive.ts";
import { acquireLease, newRunId } from "../src/core/lease.ts";
import { appendEvent, createPlay, loadPlay, playDir, readEvents, savePlay, setStatus } from "../src/core/play.ts";
import { HIDDEN_MARK, hideArgs, hideClay, hideClayAnswer, hideClayText, hideCommand, hideEvent, hidePrivate, holdsMarker, WITHHELD } from "../src/core/private-data.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(30_000);

// Planted and fake, and put together here so that no scanner takes this file for a leak.
const KEY = ["q7Zp2Lx9", "Vb4Nc8Rt", "5Wm1Ks6Hd3"].join("");
const TOKEN = ["sk", "ant", "api03", `${KEY}${KEY}`].join("-");
const SLACK = `https://hooks.slack.com/${["services", "T0FAKE000", "B0FAKE000", `fake${KEY}`].join("/")}`;
const EMAIL = "jane.doe@northwind.example";
const PHONE = "+1 (415) 555-0132";
const PLANTED = [KEY, TOKEN, `fake${KEY}`, EMAIL, PHONE, "555-0132"];
const clean = (text: string) => expect(PLANTED.filter((p) => text.includes(p))).toEqual([]);

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  for (const k of ["GW_CLAY_BIN", "GW_HOME", "GW_CLAY", "GW_CLIENT"]) delete process.env[k];
});

/** Every file under a folder, with its path from there. */
const filesUnder = (dir: string, at = ""): string[] => readdirSync(join(dir, at)).flatMap((n) => (statSync(join(dir, at, n)).isDirectory() ? filesUnder(dir, join(at, n)) : [join(at, n)]));

describe("the event log says what happened, never the contents (ORCHID-765)", () => {
  test("a token, an email and a phone number planted in agent text and tool calls reach no file of the play", () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", "lookalikes off closed won", { id: "p-01" });
    const events: Array<["agent.text" | "agent.tool" | "note", Record<string, unknown>]> = [
      ["agent.text", { text: `I found ${EMAIL} (${PHONE}), and the key ${TOKEN}. Posting to ${SLACK}.` }],
      ["agent.tool", { name: "Write", input: { file_path: "build/people.json", content: `{"email":"${EMAIL}","phone":"${PHONE}"}` } }],
      ["agent.tool", { name: "Edit", input: { file_path: "spec.md", old_string: "x", new_string: `call ${EMAIL} with ${TOKEN}` } }],
      ["agent.tool", { name: "Bash", input: { command: `gw clay workflows nodes update wf_1 wfn_2 --input '{"key":"${KEY}"}' | jq .id`, description: `Ask ${EMAIL}` } }],
      ["agent.tool", { name: "SomethingNew", input: [EMAIL, TOKEN] }],
      ["note", { error: `401 for ${EMAIL} with ${TOKEN}` }],
    ];
    for (const [type, data] of events) appendEvent(t.f, ref, type, data, "build");
    const dir = playDir(t.f, ref);
    for (const file of filesUnder(dir)) clean(readFileSync(join(dir, file), "utf8"));

    // What is left still says what the stage did.
    const read = readEvents(t.f, ref).filter((e) => e.type === "agent.tool").map((e) => e.data as { name: string; input: Record<string, string> });
    expect(read[0]).toEqual({ name: "Write", input: { file_path: "build/people.json", content: expect.stringMatching(/^\[hidden-by-greenware: \d+ characters of content\]$/) } });
    expect(read[2]!.input.command).toBe("gw clay workflows nodes update wf_1 wfn_2 --input '[hidden-by-greenware: input]' | jq .id");
    expect(JSON.stringify(readEvents(t.f, ref).at(-1)!.data)).toBe('{"error":"401 for [hidden-by-greenware: email] with [hidden-by-greenware: Anthropic API key]"}');
  });

  test("ordinary business text, ids, dates and amounts come through as written", () => {
    for (const text of [
      "Score 1,240 accounts from the last 45 days (2026-11-01 to 2026-12-15); 38% are in fintech, median ACV $120,000.",
      "Workflow wf_0tj3kd9XQ2mNb7 node wfn_0tk81mZ holds run wfr_0tj3kd9XQ2, snapshot 4155550132, exit 77.",
      "Plan: 1. Find the token budget. 2. Ask who owns the API key. 3. Password rotation is out of scope.",
      "git@github.com:orchidautomation/greenware.git, https://docs.greenware.sh/guides/webhooks/setup and v1.39.0",
      "The clay column 'Phone number' (audf_0tj3kd) is filled for 72% of 12000 people.",
    ]) {
      expect(hidePrivate(text)).toBe(text);
      expect(hideClayText(text)).toBe(text);
    }
  });

  test("Clay commands keep the command, ids, row ids and file names; inputs, filters, queries, headers and rows go", () => {
    const kept = [
      ["workflows", "test-data", "run", "wf_1", "--rows", "wfts_1a,wfts_2b", "--trigger", "trg_1"],
      ["workflows", "graph", "get", "wf_1", "--mode", "full"],
      ["workflows", "code", "test", "--file", "code/score.ts", "--inputs", "inputs.json", "--dry-run"],
      ["audiences", "records", "search-ids", "--entity-type", "people", "--limit=50"],
    ];
    for (const args of kept) expect(hideArgs(args)).toEqual(args);
    expect(hideArgs(["audiences", "create", "--name", "[GREENWARE] Fit 1", "--filter", `{"email":"${EMAIL}"}`])).toEqual(["audiences", "create", "--name", "[GREENWARE] Fit 1", "--filter", "[hidden-by-greenware: filter]"]);
    for (const args of [["x", "--input", KEY], ["x", `--input={"a":"${KEY}"}`], ["x", "--query", `jobs at ${EMAIL}`], ["x", "--headers", `X-Api-Key: ${KEY}`], ["x", "--rows", `[{"email":"${EMAIL}"}]`], ["x", `{"k":"${KEY}"}`], ["x", "--api-key", KEY], ["x", "--name", `for ${EMAIL}`]]) {
      clean(hideArgs(args).join(" "));
      expect(hideArgs(hideArgs(args))).toEqual(hideArgs(args));
    }
  });

  test("a shell command shows its programs, flags and files; what it wrote, sent or was given doesn't", () => {
    for (const command of [`cat > notes/a.md <<'EOF'\n${EMAIL} ${PHONE}\nEOF`, `KEY=${KEY} curl -H "X-Api-Key: ${KEY}" https://api.example.com/x?api_key=${KEY}`, `echo "${EMAIL}" >> notes.md && python3 -c "print('${KEY}')"`, `printf '%s' '${PHONE}`, `echo ${KEY} | base64`, `mysql -p${KEY} db/${KEY}.sql`]) {
      clean(hideCommand(command));
      expect(hideCommand(hideCommand(command))).toBe(hideCommand(command));
    }
    expect(hideCommand("bun test test/a.test.ts --timeout 30 2>&1 | tail -5")).toBe("bun test test/a.test.ts --timeout 30 2>&1 | tail -5");
    expect(hideCommand("ls ../out ./build /tmp/x && rg -n pattern src/")).toBe("ls ../out ./build /tmp/x && rg -n pattern src/");
    expect(hideCommand(`cat > notes/a.md <<'EOF'\n${EMAIL}\nEOF`)).toBe("cat > notes/a.md << [hidden-by-greenware: text]");
  });

  test("half a key at the end of text that was cut goes with it", () => {
    const text = `${"word ".repeat(396)}see ${TOKEN}`.slice(0, 2000);
    expect(text).toHaveLength(2000);
    expect((hideEvent("agent.text", { text }) as { text: string }).text).toEndWith("see …");
  });

  test("a person's own words, and what the engine reads back, are as they were", () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", `route demo requests to ${EMAIL}`, { id: "p-01" });
    expect(readEvents(t.f, ref)[0]!.data.idea).toContain(EMAIL);
    const read = { key: "todo-1", about: "0123456789abcdef", said: "done", retryFrom: "build", replaced: ["build.json"] };
    expect(hideEvent("note", read)).toEqual(read);
    expect(hideEvent("gate.decided", { gate: "A", decision: "approved", comment: `ok, send it to ${EMAIL}` })).toEqual({ gate: "A", decision: "approved", comment: `ok, send it to ${EMAIL}` });
  });

  test("state.json keeps a failed stage's error without the key in it", () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", "lookalikes off closed won", { id: "p-01" });
    setStatus(t.f, loadPlay(t.f, ref), "blocked", `Clay answered 401 to ${TOKEN}`);
    savePlay(t.f, { ...loadPlay(t.f, ref), attention: `paste ${TOKEN}` });
    expect(loadPlay(t.f, ref).statusMessage).toBe("Clay answered 401 to [hidden-by-greenware: Anthropic API key]");
    clean(readFileSync(join(playDir(t.f, ref), "state.json"), "utf8"));
  });
});

/** One node with a credential in every place people type one, and the settings around them. */
const node = {
  id: "wfn_0tk81mZa7Q",
  name: "Enrich",
  actionKey: "http-api-v2",
  appAccountId: "aa_0tj0Yd2kD3nF9xQ1z",
  inputMappingConfig: {
    url: { type: "static", value: `https://api.example.com/v1/people?api_key=${KEY}&limit=10` },
    headers: { type: "map", entries: { "X-Api-Key": { type: "static", value: KEY }, "Content-Type": { type: "static", value: "application/json" }, Authorization: { type: "static", value: "Bearer short-one" }, "X-Ref": { type: "reference", expression: "{{$.trigger.token}}" } } },
    body: { type: "static", value: `{"password":"hunter2hunter","domain":"{{$.domain}}"}` },
    prompt: { type: "static", value: `Find the CEO of {{$.company}}. Send Authorization: Bearer ${KEY} when you call.` },
    code: { type: "static", value: `const r = await fetch(u, { headers: { "Authorization": "Bearer " + "${KEY}" } }); const token = inputs.token;` },
    notify: { type: "static", value: SLACK },
  },
};
const columns = { data: [{ id: "f_0sdj3Kd93kDk2", name: "Key column", typeSettings: { formulaText: `"https://api.example.com/x?token=${KEY}&q=" + {{f_0abc}}` } }, { id: "f_2", name: "Domain", typeSettings: { formulaText: 'LOWER({{f_0abc}}) + "?q=" + CLEAN({{f_1}})' } }], nextPageToken: "eyJwYWdlIjoyfQabc123xyz789" };

describe("what Clay answers reaches a model without the credentials in it (ORCHID-754)", () => {
  test("headers, query strings, bodies, prompts, code and webhook addresses: the kind and place, never the value", () => {
    const shown = JSON.stringify(hideClay(node));
    clean(shown);
    for (const secret of ["hunter2hunter", "short-one"]) expect(shown).not.toContain(secret);
    expect(shown).toContain(`[${HIDDEN_MARK}: an API key, header X-Api-Key]`);
    const map = (hideClay(node) as typeof node).inputMappingConfig;
    expect(map.url.value).toMatch(/^https:\/\/api\.example\.com\/v1\/people\?api_key=\[hidden-by-greenware: an API key, [^\]]*\]&limit=10$/);
    expect(map.notify.value).toStartWith(`https://hooks.slack.com/[${HIDDEN_MARK}: a private webhook address`);
    expect(JSON.parse(map.body.value).domain).toBe("{{$.domain}}");
    expect(map.code.value).toContain("const token = inputs.token;");
    // Run again on its own answer, nothing changes.
    expect(hideClay(hideClay(node))).toEqual(hideClay(node));
  });

  test("ids, action keys, account ids, references and ordinary formulas are untouched, and an answer with nothing to hide is the same object", () => {
    const shown = hideClay(node) as typeof node;
    expect([shown.id, shown.actionKey, shown.appAccountId]).toEqual([node.id, node.actionKey, node.appAccountId]);
    expect(shown.inputMappingConfig.headers.entries["X-Ref"]).toEqual(node.inputMappingConfig.headers.entries["X-Ref"]);
    expect(shown.inputMappingConfig.headers.entries["Content-Type"]).toEqual(node.inputMappingConfig.headers.entries["Content-Type"]);
    const table = hideClay(columns);
    clean(JSON.stringify(table));
    expect(table.data[1]).toEqual(columns.data[1]!);
    expect(table.nextPageToken).toBe(columns.nextPageToken);
    const plain = { data: [columns.data[1]], schema: { properties: { token: { type: "string", description: "The token to send" } } }, total: 41200, keyword: "vp sales" };
    expect(hideClay(plain)).toBe(plain);
  });

  test("gw clay prints it hidden, and the notice says to leave it out of writes", () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `  "tables columns") echo '${JSON.stringify({ ...columns, workspace: { id: "ws_demo" } })}';;\n  "workflows list") echo '{"data":[],  "workspace":{"id":"ws_demo"}}';;\n  "workflows get") echo 'Your key ${KEY} expired' ;;`);
    Object.assign(process.env, { GW_HOME: t.f.root, GW_CLAY: "live", GW_CLIENT: "acme" });
    const r = gwClay(["tables", "columns", "list", "t_1"]);
    expect(r.exitCode).toBe(0);
    clean(r.stdout + r.stderr);
    expect(JSON.parse(r.stdout).data[0].id).toBe(columns.data[0]!.id);
    expect(r.stderr).toContain("Leave those settings out of any update");
    expect(gwClay(["workflows", "list"]).stdout).toBe('{"data":[],  "workspace":{"id":"ws_demo"}}\n'); // byte for byte
    clean(readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8"));

    // A person's own read, through the command line.
    createPlay(t.f, "acme", "lookalikes off closed won", { id: "p-01" });
    const cli = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "clay-read", "acme/p-01", "--", "tables", "columns", "list", "t_1"], { env: { ...process.env, GW_NO_UPDATE_CHECK: "1" } });
    expect(JSON.parse(cli.stdout.toString()).data[1].id).toBe("f_2");
    clean(cli.stdout.toString() + cli.stderr.toString());
  });

  test("an answer that can't be parsed is withheld: a read fails, a write keeps Clay's exit code and isn't repeated", () => {
    const read = hideClayAnswer({ exitCode: 0, stdout: `key: ${KEY}`, stderr: "" }, { read: true });
    expect([read.exitCode, read.stdout]).toEqual([1, ""]);
    expect(JSON.parse(read.stderr).error.code).toBe(WITHHELD);
    const write = hideClayAnswer({ exitCode: 0, stdout: `{"cut": "${KEY}`, stderr: "" }, {});
    expect([write.exitCode, write.stdout]).toEqual([0, ""]);
    expect(write.stderr).toContain("instead of running it again");
    clean(read.stderr + write.stderr);
    expect(hideClayAnswer({ exitCode: 0, stdout: "Usage: clay …", stderr: "" }, { text: true }).stdout).toBe("Usage: clay …");
  });

  test("a write that holds a placeholder is refused before Clay is called: typed, escaped, or in the file it names", () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, "");
    const mark = JSON.stringify((hideClay(node) as typeof node).inputMappingConfig);
    writeFileSync(join(t.f.root, "node.json"), `{"inputMappingConfig":${mark}}`);
    const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "human" as const, mode: "live" as const };
    const cwd = process.cwd();
    process.chdir(t.f.root);
    try {
      for (const input of [`{"inputMappingConfig":${mark}}`, mark.replaceAll("hidden", "\\u0068idden"), encodeURIComponent(mark), join(t.f.root, "node.json")]) {
        for (const args of [["workflows", "nodes", "update", "wf_1", "wfn_2", "--input", input], ["workflows", "nodes", "update", "wf_1", "wfn_2", `--input=${input}`]]) {
          const r = clayx(args, o);
          expect([r.exitCode, JSON.parse(r.stderr).error.code]).toEqual([EXIT_DENIED, "hidden_value_in_write"]);
          expect(r.stderr).toContain("where Clay has a credential");
        }
      }
      // One of a workbook's numbered addresses (workbook.ts).
      for (const what of ["email 1", "phone number 12"]) {
        const input = JSON.stringify({ inputMappingConfig: { to: `"[hidden-by-greenware: ${what}]"` } });
        for (const x of [input, input.replaceAll("hidden", "\\u0068idden"), encodeURIComponent(input)]) {
          const r = clayx(["workflows", "nodes", "update", "wf_1", "wfn_2", "--input", x], o);
          expect([what, r.exitCode, JSON.parse(r.stderr).error.code]).toEqual([what, EXIT_DENIED, "hidden_value_in_write"]);
        }
      }
      // Hidden for its looks alone, it may be a sheet's id: the refusal says so, and how to give it.
      const id = clayx(["workflows", "nodes", "update", "wf_1", "wfn_2", "--input", JSON.stringify(hideClay({ zone: KEY }))], o);
      expect(clayx(["workflows", "nodes", "update", "wf_1", "wfn_2", "--input", JSON.stringify(hideClay({ Lusha: "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b" }))], o).stderr).toContain("may be a key or an id");
      expect(id.exitCode).toBe(EXIT_DENIED);
      expect(id.stderr).toContain("may be a key or an id");
      expect(id.stderr).toContain("clients/acme/CLAUDE.md");
    } finally {
      process.chdir(cwd);
    }
    const calls = join(t.f.root, "clay-calls.txt");
    expect(existsSync(calls) ? readFileSync(calls, "utf8") : "").not.toContain("nodes update");
    expect(holdsMarker("hidden by the greenware team")).toBe(false);
  });

  test("the files onboarding keeps for its agents hold no credential, not even half of one where a layout is cut", async () => {
    t = tempFactory();
    t.f.config.clay = "live";
    const ws = { workspace: { id: "ws_demo" } };
    // The key straddles the 40,000 characters that are kept, with nothing beside it that names it: half of it has no shape.
    const half = TOKEN.slice(0, 18);
    const layout = `${"x ".repeat(19_991)}${TOKEN} </step>`;
    expect(layout.slice(0, 40_000)).toEndWith(half);
    const answer = (name: string, value: object) => (writeFileSync(join(t.f.root, `${name}.json`), JSON.stringify({ ...value, ...ws })), `cat "${join(t.f.root, `${name}.json`)}"`);
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, [
      `  "functions list") ${answer("list", { data: [{ id: "t_1", name: "Enrich", kind: "table", description: `Uses api_key: ${TOKEN}` }] })};;`,
      `  "functions get") ${answer("get", { id: "t_1", schema: layout })};;`,
      `  "workflows list") ${answer("wfs", { data: [{ id: "wf_1", name: "Route", description: `Posts to ${SLACK}` }] })};;`,
      `  "workflows diagram") ${answer("diagram", { diagram: `graph TD; A["fetch https://api.example.com/x?api_key=${KEY}"]` })};;`,
      `  "signals list") ${answer("signals", { data: [{ id: "sig_1", name: `Posts to ${SLACK}`, runStatus: "live", signal: { id: "s_1", type: "JobChange" } }] })};;`,
      `  "audiences list") ${answer("audiences", { data: [{ id: "audseg_1", name: "Fit", entityType: "companies" }] })};;`,
      `  "audiences get") ${answer("audience", { id: "audseg_1", name: "Fit", entityType: "companies", filter: {}, description: `Synced with ${TOKEN}` })};;`,
    ].join("\n"));
    await collectAudienceProfiles(t.f, loadClient(t.f, "acme"), join(t.f.root, "facts"));
    await refreshWorkspace(t.f, "acme");
    const workspace = readFileSync(join(t.f.root, "clients/acme/workspace.json"), "utf8");
    expect(workspace).toContain("Synced with [hidden-by-greenware: ");
    clean(workspace);
    const facts = join(t.f.root, "facts");
    const catalog = await collectFunctions(t.f, loadClient(t.f, "acme"), join(facts, "functions"));
    await collectClayFacts(t.f, loadClient(t.f, "acme"), facts);
    clean(JSON.stringify(catalog));
    for (const file of filesUnder(facts)) clean(readFileSync(join(facts, file), "utf8"));
    expect(readFileSync(join(facts, "functions", "t_1.json"), "utf8")).not.toContain(half);
    expect(readFileSync(join(facts, "diagrams", "wf_1.mmd"), "utf8")).toContain("graph TD");
    expect(JSON.parse(readFileSync(join(facts, "signals.json"), "utf8")).signals[0].id).toBe("sig_1");
    expect(catalog.functions[0]).toMatchObject({ id: "t_1", name: "Enrich" });
  });

  test("a go-live edit that would write a placeholder is refused when the plan is read, not at Publish", () => {
    const plan = parseGoLive(`- node "Enrich" inputMappingConfig.url.value: "[${HIDDEN_MARK}: an API key, url]" → "https://api.example.com"`);
    expect(plan.edits).toEqual([]);
    expect(plan.errors[0]).toContain("holds a placeholder");
    // What an error says Clay holds is hidden by its place, even when the path leads straight to the value.
    expect(shown(node, ["inputMappingConfig", "headers", "entries", "X-Api-Key", "value"])).toBe(`"[${HIDDEN_MARK}: an API key, header X-Api-Key]"`);
    expect(shown(node, ["name"])).toBe('"Enrich"');
  });
});

describe("a factory that is already in git", () => {
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: t.f.root });
  const write = (path: string, text: string) => (mkdirSync(join(t.f.root, path, ".."), { recursive: true }), writeFileSync(join(t.f.root, path), text));
  const staged = () => git("diff", "--cached", "--name-only").stdout.toString().trim().split("\n");

  test("git add -A on a new factory stages no data file a stage wrote, and still stages the play's history", () => {
    t = tempFactory();
    const dir = `plays/acme/${createPlay(t.f, "acme", "lookalikes off closed won", { id: "p-01" }).id}`;
    const data = ["deliverables/people.csv", "out/leads.csv", "new-results.json", "notes/enriched-contacts-2.json", "rows.jsonl", "enriched.jsonl", "out/a/events.jsonl", "test-rows/start.csv", "test-rows/start.csv.set-aside", "build/node.json", "build/out/graph.json", "evidence/run.json", "export.xlsx"];
    for (const path of data) write(`${dir}/${path}`, `"${EMAIL}"`);
    const keep = ["events.jsonl", "state.json", "contract.json", "build.json", "verification.json", "snapshot.json", "segment-count.json", "build/graph.json", "requirements.json", "deliverables/README.md"];
    for (const path of keep.filter((p) => !existsSync(join(t.f.root, dir, p)))) write(`${dir}/${path}`, "{}");
    git("init", "-q");
    git("add", "-A");
    expect(data.filter((p) => staged().includes(`${dir}/${p}`))).toEqual([]);
    expect(keep.filter((p) => !staged().includes(`${dir}/${p}`))).toEqual([]);
    for (const path of staged()) clean(readFileSync(join(t.f.root, path), "utf8"));
    expect(ignoreLinesCheck(t.f)).toBeNull();
  });

  test("gw doctor names tracked files that hold private data; its command untracks them and leaves them on disk", () => {
    t = tempFactory();
    git("init", "-q");
    write("plays/acme/p-01/deliverables/people.csv", EMAIL);
    write("plays/acme/p-01/out.json", JSON.stringify(Array.from({ length: 6 }, (_, i) => `p${i}@northwind.example`)));
    write("plays/acme/p-01/spec.md", `Ask ${EMAIL} about it.`); // one contact is a contact, not a list
    git("add", "-A", "-f");
    const note = ignoreLinesCheck(t.f)!;
    expect(note.ok).toBeNull();
    expect(note.detail).toContain("plays/acme/p-01/deliverables/people.csv (client data)");
    expect(note.detail).toContain("plays/acme/p-01/out.json (people's contacts)");
    expect(note.detail).toContain("a file can name people or companies a play reaches or leaves out, so this repository has to be private: plays/acme/p-01/spec.md"); // the approved spec stays in git
    git("commit", "-qm", "x");
    expect(Bun.spawnSync(["bash", "-c", note.fix!.replaceAll("commit -m", "-c user.name=t -c user.email=t@example.com commit -m")]).exitCode).toBe(0);
    expect(existsSync(join(t.f.root, "plays/acme/p-01/deliverables/people.csv"))).toBe(true);
    expect(ignoreLinesCheck(t.f)!.detail).toBe("a file can name people or companies a play reaches or leaves out, so this repository has to be private: plays/acme/p-01/spec.md");
    expect(git("rev-list", "--count", "HEAD").stdout.toString().trim()).toBe("2"); // a new commit; the old one is as it was
  });

  test("a key in a tracked file is a failure that says to revoke it, and never shows it", () => {
    t = tempFactory();
    git("init", "-q");
    write("clients/acme/functions.md", `Use ${TOKEN}`);
    git("add", "-A");
    const check = ignoreLinesCheck(t.f)!;
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("holds a key git has or would commit: clients/acme/functions.md");
    expect(check.detail).toContain("revoke it");
    expect(check.fix).toContain("by hand");
    clean(JSON.stringify(check));
  });

  test("gw doctor --fix hides what an older gw logged, keeps every event, and leaves a running play alone", () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", "lookalikes off closed won", { id: "p-01" });
    const log = join(playDir(t.f, ref), "events.jsonl");
    const old = `${readFileSync(log, "utf8")}${JSON.stringify({ ts: "2026-12-01T00:00:00.000Z", play: "acme/p-01", stage: "build", type: "agent.text", data: { text: `mail ${EMAIL}` } })}\n{"cut": "${EMAIL}`;
    writeFileSync(log, old);
    git("init", "-q");
    git("add", "-A");
    expect(ignoreLinesCheck(t.f)).toMatchObject({ ok: null, detail: expect.stringContaining("plays/acme/p-01/events.jsonl"), fix: expect.stringMatching(/^gw doctor --fix/) });
    const lease = acquireLease(t.f, ref, newRunId());
    if ("busy" in lease) throw new Error("busy");
    const other = Bun.spawnSync([process.execPath, "-e", `const { ignoreLinesFixed } = await import(${JSON.stringify(join(import.meta.dir, "../src/cli/ignore-lines.ts"))}); console.log(ignoreLinesFixed(${JSON.stringify(t.f.root)}))`]);
    expect(other.stdout.toString()).toContain("in use by a running play");
    expect(readFileSync(log, "utf8")).toBe(old);
    lease.release();
    expect(ignoreLinesFixed(t.f.root)).toStartWith("✓ Took private data out of 2 lines of plays/acme/p-01/events.jsonl: email. Every line is still there");
    clean(readFileSync(log, "utf8"));
    expect(readFileSync(log, "utf8").split("\n")).toHaveLength(old.split("\n").length);
    expect(readFileSync(log, "utf8")).toStartWith(old.split("\n")[0]!);
    expect(ignoreLinesFixed(t.f.root)).toBeNull();
    expect(ignoreLinesCheck(t.f)).toBeNull();
  });

  test("an older .gitignore gets each new line", () => {
    t = tempFactory();
    writeFileSync(join(t.f.root, ".gitignore"), FACTORY_GITIGNORE.split("\n").filter((l) => !/^\*(?!\.tmp)|^plays\/.*(?:test-rows|build|evidence|jsonl)/.test(l)).join("\n"));
    const check = ignoreLinesCheck(t.f)!;
    for (const line of ["plays/*/*/test-rows/", "plays/*/*/build/*", "plays/*/*/evidence/", "*.[cC][sS][vV]", "*results.json", "plays/*/*/[!e]*.jsonl"]) expect(check.detail).toContain(line);
    expect(ignoreLinesFixed(t.f.root)).toStartWith("✓ Added ");
    expect(ignoreLinesCheck(t.f)).toBeNull();
    // The record of what was built is still committed.
    git("init", "-q");
    for (const file of ["graph.json", "node.json"]) write(`plays/acme/p-01/build/${file}`, "{}");
    git("add", "-A");
    expect(staged().filter((p) => p.includes("/build/"))).toEqual(["plays/acme/p-01/build/graph.json"]);
    expect(ignoreLinesCheck(t.f)).toBeNull();
  });

  test("the committed record of what was built keeps the nodes and wiring, without keys, contacts or suppressed companies", () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", "lookalikes off closed won", { id: "p-01" });
    write("clients/acme/suppression/customers.csv", "domain\nglobex.example\ninitech.example\n");
    const code = { id: "wfn_2", name: "[GREENWARE] suppress: customers", code: 'SUPPRESSED = frozenset(["globex.example","initech.example"])\n\ndef handler(context):\n    return {}' };
    const prompt = { id: "wfn_3", name: "Score", prompt: `Skip www.Globex.example, ask ${EMAIL}. Compare with northwind.example.` };
    writeBuiltGraph(t.f, ref, { workflowId: "wf_1", snapshotId: "snap_1" }, { summary: { edges: [{ id: "wfe_1", sourceNodeId: "wfn_2", targetNodeId: "wfn_3" }], triggers: [{ id: "trg_1" }] }, nodes: [node, code, prompt] });
    const text = readFileSync(join(playDir(t.f, ref), BUILT_GRAPH), "utf8");
    clean(text);
    for (const company of ["globex", "initech"]) expect(text.toLowerCase()).not.toContain(company);
    const built = JSON.parse(text);
    expect(built).toMatchObject({ workflowId: "wf_1", snapshotId: "snap_1", triggers: [{ id: "trg_1" }], edges: [{ sourceNodeId: "wfn_2", targetNodeId: "wfn_3" }] });
    expect(built.nodes.map((n: { id: string }) => n.id)).toEqual([node.id, "wfn_2", "wfn_3"]);
    expect(built.nodes[1].code).toContain('frozenset(["[hidden-by-greenware: 2 suppression entries]"])');
    expect(built.nodes[2].prompt).toContain("Compare with northwind.example.");
  });
});
