/**
 * The Claude Code plugin's PreToolUse guard (claude-plugin/hooks/signed-files.ts): a person's assistant can't write
 * the files only the engine writes (a hand edit of a signed one voids a gate, GitHub #159), and is told the gw
 * command to use. Everything else, reads included, is allowed. Runs in a throwaway factory, never a real config.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashTargets, decide, PLAY_FILES } from "../claude-plugin/hooks/signed-files.ts";
import { ENGINE_OWNED_PLAY_FILES } from "../src/runner/headless.ts";

const PLUGIN = join(import.meta.dir, "..", "claude-plugin");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A bare factory folder (factory.yaml), with a play acme/p-01 holding a setup.json and an approval. */
function factory(): { root: string; play: string } {
  const root = mkdtempSync(join(tmpdir(), "gw-guard-"));
  dirs.push(root);
  const play = join(root, "plays", "acme", "p-01");
  mkdirSync(join(play, "approvals"), { recursive: true });
  mkdirSync(join(root, "clients", "acme"), { recursive: true });
  writeFileSync(join(root, "factory.yaml"), "runner: scripted\nclay: twin\n");
  for (const f of ["setup.json", "approvals/A.json", "state.json", "spec.md", "plan.md"]) writeFileSync(join(play, f), "{}\n");
  return { root, play };
}

const bash = (command: string, cwd: string) => decide({ tool_name: "Bash", tool_input: { command }, cwd }, { HOME: "/home/x" });

test("the hook guards every file the engine's stage agents are denied", () => {
  expect([...PLAY_FILES].sort()).toEqual([...ENGINE_OWNED_PLAY_FILES].sort());
});

test("Write, Edit, MultiEdit and NotebookEdit of an engine file are denied with the command to use", () => {
  const { root, play } = factory();
  const setup = decide({ tool_name: "Edit", tool_input: { file_path: join(play, "setup.json") }, cwd: root });
  expect(setup).toBe(
    'plays/acme/p-01/setup.json is written only by the Greenware engine, which signs it: a hand edit makes the engine ignore it, and that voids the play\'s Gate A approval. To record a person\'s to-do as done (and its value, such as a sig_ id), the person runs: gw todo done acme/p-01 <key> --value \'<value>\'. Then gw retry acme/p-01.',
  );
  expect(decide({ tool_name: "Write", tool_input: { file_path: "approvals/A.json" }, cwd: play })).toContain("gw approve, gw reject or gw reopen acme/p-01 --gate A|B");
  expect(decide({ tool_name: "MultiEdit", tool_input: { file_path: join(play, "state.json") }, cwd: root })).toContain("gw retry, gw stop or gw reopen acme/p-01");
  expect(decide({ tool_name: "Write", tool_input: { file_path: join(play, "approvals", "B.json") }, cwd: root })).toContain("written only by the Greenware engine");
  const ledgerMessage = decide({ tool_name: "Write", tool_input: { file_path: join(root, "clients", "acme", "ledger.jsonl") }, cwd: root });
  expect(ledgerMessage).toContain("Only gw clay appends calls to it");
  expect(ledgerMessage).toContain("gw client resolve-call");
  expect(decide({ tool_name: "Write", tool_input: { file_path: join(root, ".greenware", "secret") }, cwd: root })).toContain("signing secret");
  for (const f of ["snapshot.json", "function-contracts.json", "search-size.json", "segment-count.json", "segment-saved.json", "made-events.json", "published.json", ".clay-recheck.json", "events.jsonl", "feedback/gate-A.md"]) {
    expect(decide({ tool_name: "Write", tool_input: { file_path: join(play, f) }, cwd: root })).not.toBeNull();
  }
});

test("the play's own artifacts, reads, and files outside a factory are allowed", () => {
  const { root, play } = factory();
  expect(decide({ tool_name: "Edit", tool_input: { file_path: join(play, "spec.md") }, cwd: root })).toBeNull();
  expect(decide({ tool_name: "Write", tool_input: { file_path: join(play, "build.md") }, cwd: root })).toBeNull();
  expect(decide({ tool_name: "Read", tool_input: { file_path: join(play, "setup.json") }, cwd: root })).toBeNull();
  const elsewhere = mkdtempSync(join(tmpdir(), "gw-not-factory-"));
  dirs.push(elsewhere);
  expect(decide({ tool_name: "Write", tool_input: { file_path: join(elsewhere, "setup.json") }, cwd: elsewhere })).toBeNull();
  expect(bash("echo '{}' > setup.json && rm state.json", elsewhere)).toBeNull();
});

test("a write through a symlink into the factory is still the factory's file", () => {
  const { play } = factory();
  const outside = mkdtempSync(join(tmpdir(), "gw-link-"));
  dirs.push(outside);
  symlinkSync(play, join(outside, "here"));
  expect(decide({ tool_name: "Write", tool_input: { file_path: join(outside, "here", "setup.json") }, cwd: outside })).toContain("gw todo done acme/p-01");
});

test("without a folder in the hook's JSON, paths count from the session's PWD", () => {
  const { play } = factory();
  const edit = { tool_name: "Edit", tool_input: { file_path: "state.json" } };
  expect(decide(edit, { PWD: play })).toContain("written only by the Greenware engine");
  expect(decide({ tool_name: "Bash", tool_input: { command: "rm approvals/A.json" } }, { PWD: play })).toContain("written only by the Greenware engine");
  // The JSON's own folder wins, and with neither it is this process's.
  expect(decide({ ...edit, cwd: tmpdir() }, { PWD: play })).toBeNull();
  expect(decide(edit, {})).toBeNull();
});

test("shell writes to an engine file are denied; reads, copies out and gw commands are not", () => {
  const { root, play } = factory();
  const denied = [
    [`echo '{"x":1}' > plays/acme/p-01/setup.json`, root],
    [`printf x >> approvals/A.json`, play],
    [`jq '.external[0].value = "sig_abc"' setup.json > /tmp/s && mv /tmp/s setup.json`, play],
    [`sed -i 's/pending/done/' setup.json`, play],
    [`echo '{}' > function-contracts.json`, play],
    [`python3 -c "open('function-contracts.json', 'w').write('{}')"`, play],
    [`perl -pi -e 's/pending/done/' setup.json`, play],
    [`cat /tmp/forged.json | tee setup.json`, play],
    [`cd plays/acme/p-01 && cp /tmp/forged.json setup.json`, root],
    [`cp /tmp/setup.json .`, play],
    [`rm -f plays/acme/p-01/approvals/A.json`, root],
    [`python3 -c "import json; d=json.load(open('setup.json')); json.dump(d, open('setup.json','w'))"`, play],
    [`node -e "require('fs').writeFileSync('plays/acme/p-01/setup.json', '{}')"`, root],
    [`python3 - <<'PY'\nimport json\np = 'setup.json'\nd = json.load(open(p))\nopen(p, 'w').write(json.dumps(d))\nPY`, play],
    [`echo '{}' > "$PLAY/setup.json"`, root],
    [`dd if=/tmp/x of=plays/acme/p-01/state.json`, root],
    // The signing key: what gw prints for a person, and the other ways to put something in its place.
    [`mkdir -p .greenware && scp studio:/f/.greenware/secret .greenware/secret && chmod 600 .greenware/secret`, root],
    [`scp -i ~/.ssh/id -P 22 studio:/f/.greenware/secret "$FACTORY/.greenware/secret"`, root],
    [`scp studio:/f/.greenware/secret .greenware/`, root],
    [`sftp studio:/f/.greenware/secret .greenware/secret`, root],
    [`sftp studio <<'S'\nget /f/.greenware/secret .greenware/secret\nS`, root],
    [`rsync -a studio:/f/.greenware/secret .greenware/secret`, root],
    [`install -m 600 /tmp/k .greenware/secret`, root],
    [`install -m 600 -t .greenware /tmp/secret`, root],
    [`ln -sf /tmp/k .greenware/secret`, root],
    [`openssl rand -hex 32 | tee .greenware/secret`, root],
    [`dd if=/tmp/k of=.greenware/secret`, root],
    [`mv /tmp/k .greenware/secret`, root],
    [`mv .greenware/secret /tmp/k`, root],
    [`rm -rf .greenware`, root],
    [`cp -r /tmp/f/.greenware .`, root],
    [`curl -fsSLo .greenware/secret https://example.com/k`, root],
    [`wget --output-document=.greenware/secret https://example.com/k`, root],
  ] as const;
  for (const [command, cwd] of denied) expect([command, bash(command, cwd)]).toEqual([command, expect.stringContaining("Greenware engine")]);

  const allowed = [
    [`cat setup.json`, play],
    [`jq '.external' setup.json`, play],
    [`jq '.external' setup.json > /tmp/out.json`, play],
    [`cp setup.json /tmp/backup.json`, play],
    [`python3 -c "import json; print(json.load(open('setup.json'))['external'])"`, play],
    [`ls approvals 2>&1 | head`, play],
    [`gw todo done acme/p-01 signal.news --value sig_abc`, root],
    [`gw retry acme/p-01 2>/dev/null`, root],
    [`echo hi > spec-notes.md`, play],
    [`git diff -- setup.json`, play],
    [`ls -l .greenware/secret`, root],
    [`scp report.md studio:/tmp/report.md`, root],
    [`curl -fsSL https://example.com/x -o notes.html`, root],
    [`mv spec.md old-spec.md`, play],
  ] as const;
  for (const [command, cwd] of allowed) expect([command, bash(command, cwd)]).toEqual([command, null]);
});

test("bashTargets resolves redirections, cd and the destination of a copy", () => {
  expect(bashTargets(`cd /a && echo x 2>&1 > b.json; cp c.json d/ ; tee -a e.json < f`, "/w").paths).toEqual(["/a/b.json", "/a/d", "/a/e.json"]);
  expect(bashTargets(`echo x > "$UNKNOWN/setup.json"`, "/w").unresolved).toEqual(["$UNKNOWN/setup.json"]);
});

/** Run the hook as Claude Code does: the launcher under sh, the tool call as JSON on stdin. */
function runHook(stdin: string, noBun = false): { stdout: string; exitCode: number } {
  const bunDir = join(process.execPath, "..");
  const home = noBun ? mkdtempSync(join(tmpdir(), "gw-home-")) : process.env.HOME ?? "";
  if (noBun) dirs.push(home);
  const r = Bun.spawnSync(["/bin/sh", join(PLUGIN, "hooks", "signed-files.sh")], {
    stdin: new TextEncoder().encode(stdin),
    env: { PATH: noBun ? "/nonexistent" : `${bunDir}:/usr/bin:/bin`, HOME: home, CLAUDE_PLUGIN_ROOT: PLUGIN },
  });
  return { stdout: r.stdout.toString(), exitCode: r.exitCode };
}

test("the installed hook prints a PreToolUse deny for an engine file, nothing otherwise, and never fails the call", () => {
  const { root, play } = factory();
  const deny = runHook(JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(play, "setup.json") }, cwd: root }));
  expect(deny.exitCode).toBe(0);
  const out = JSON.parse(deny.stdout);
  expect(out.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  expect(out.hookSpecificOutput.permissionDecisionReason).toContain("gw todo done acme/p-01 <key>");

  expect(runHook(JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(play, "spec.md") }, cwd: root }))).toEqual({ stdout: "", exitCode: 0 });
  expect(runHook("not json")).toEqual({ stdout: "", exitCode: 0 });
  expect(runHook("")).toEqual({ stdout: "", exitCode: 0 });
  // Without bun the guard allows everything rather than break the session.
  expect(runHook(JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(play, "setup.json") }, cwd: root }), true)).toEqual({ stdout: "", exitCode: 0 });
});

test("the plugin registers the guard for every tool that writes files", async () => {
  const hooks = (await Bun.file(join(PLUGIN, "hooks", "hooks.json")).json()) as { hooks: Record<string, Array<{ matcher: string; hooks: Array<{ command: string }> }>> };
  const pre = hooks.hooks.PreToolUse!;
  expect(pre).toHaveLength(1);
  expect(pre[0]!.matcher.split("|").sort()).toEqual(["Bash", "Edit", "MultiEdit", "NotebookEdit", "Write"]);
  expect(pre[0]!.hooks[0]!.command).toBe('sh "${CLAUDE_PLUGIN_ROOT}/hooks/signed-files.sh"');
});
