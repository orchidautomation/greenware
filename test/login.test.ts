import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientLogin, researchClient } from "../src/cli/client-setup.ts";
import { addClient, loadClient } from "../src/core/factory.ts";
import { workspaceMismatch } from "../src/core/onboard.ts";
import { createPlay } from "../src/core/play.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_CLAY_BIN;
});

/**
 * A live-mode client "initech" (Initech, initech.com) whose own Clay login is already signed in to
 * `workspaces` (id → name). The first is active; `clay workspaces switch` moves the active one.
 */
function signedIn(workspaces: Record<string, string>) {
  t = tempFactory();
  t.f.config.clay = "live";
  addClient(t.f, { id: "initech", name: "Initech", domain: "initech.com" });
  const state = join(t.f.root, "active-ws");
  writeFileSync(state, Object.keys(workspaces)[0]!);
  const names = Object.entries(workspaces).map(([id, name]) => `(${id}) echo "${name}";;`).join(" ");
  const list = Object.keys(workspaces).length > 1 ? `,"signedInWorkspaces":[${Object.entries(workspaces).map(([id, name]) => `{"id":"${id}","name":"${name}","active":false}`).join(",")}]` : "";
  process.env.GW_CLAY_BIN = fakeClayBin(
    t.f.root,
    `  "whoami "*) a=$(cat "${state}"); n=$(case "$a" in ${names} esac); echo "{\\"user\\":{\\"id\\":\\"u1\\"},\\"workspace\\":{\\"id\\":\\"$a\\",\\"name\\":\\"$n\\"}${list.replace(/"/g, '\\"')}}";;
  "workspaces switch") echo "$3" > "${state}"; echo '{}';;`,
  );
  return { calls: () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim().split("\n") };
}

const answers = (xs: string[]) => {
  const asked: string[] = [];
  return { asked, ask: async (q: string) => (asked.push(q), xs.shift() ?? null) };
};

test("one workspace whose name looks like the client's is pinned without a question, with its name", async () => {
  signedIn({ ws_ini: "Initech Inc" });
  const a = answers([]);
  expect(await clientLogin(t.f, "initech", { log: () => {}, ask: a.ask })).toEqual({ id: "ws_ini", name: "Initech Inc" });
  expect(a.asked).toEqual([]);
  expect(loadClient(t.f, "initech")).toMatchObject({ clayWorkspaceId: "ws_ini", clayWorkspaceName: "Initech Inc" });
  expect(clientReadiness(t.f, "initech").items.find((i) => i.key === "login")).toMatchObject({ state: "done", detail: "workspace ws_ini (Initech Inc)" });
});

test("several signed-in workspaces: the person picks one, the login switches to it and it is pinned", async () => {
  const s = signedIn({ ws_me: "Initech sandbox", ws_ini: "Initech" });
  const a = answers(["2"]);
  await clientLogin(t.f, "initech", { log: () => {}, ask: a.ask });
  expect(a.asked[0]).toContain("Which one is Initech's? [1]");
  expect(s.calls()).toContain("workspaces switch ws_ini");
  expect(loadClient(t.f, "initech").clayWorkspaceId).toBe("ws_ini");
});

test("several workspaces with no one to ask: refused with the list, nothing pinned; --workspace picks one", async () => {
  signedIn({ ws_me: "Initech sandbox", ws_ini: "Initech" });
  await expect(clientLogin(t.f, "initech", { log: () => {} })).rejects.toThrow(/signed in to 2 workspaces:[\s\S]*ws_ini \(Initech\)[\s\S]*--workspace <id>/);
  expect(loadClient(t.f, "initech").clayWorkspaceId).toBeNull();
  await expect(clientLogin(t.f, "initech", { log: () => {}, workspace: "ws_nope" })).rejects.toThrow("isn't signed in to ws_nope");
  await clientLogin(t.f, "initech", { log: () => {}, workspace: "ws_ini" });
  expect(loadClient(t.f, "initech").clayWorkspaceId).toBe("ws_ini");
});

test("a personal workspace is pinned only after a person confirms it, and the confirmation is asked once", async () => {
  signedIn({ ws_me: "Brandon's Personal Workspace" });
  const lines: string[] = [];
  const no = answers(["n"]);
  await expect(clientLogin(t.f, "initech", { log: (l) => lines.push(l), ask: no.ask })).rejects.toThrow("Not pinned");
  expect(lines.join("\n")).toContain("looks like a personal workspace");
  expect(loadClient(t.f, "initech").clayWorkspaceId).toBeNull();
  // Not at a terminal: refused, and the error hands the user the command to run, never an agent's --yes.
  const refused = await clientLogin(t.f, "initech", { log: () => {} }).catch((e: Error) => e.message);
  expect(refused).toContain("ask the user to run this in their own terminal");
  expect(refused).toContain("\n  gw client login initech");
  expect(refused).not.toContain("gw client login initech --yes");
  const yes = answers(["y"]);
  await clientLogin(t.f, "initech", { log: () => {}, ask: yes.ask });
  expect(loadClient(t.f, "initech")).toMatchObject({ clayWorkspaceId: "ws_me", clayWorkspaceConfirmed: true });
  const again = answers([]);
  await clientLogin(t.f, "initech", { log: () => {}, ask: again.ask });
  expect(again.asked).toEqual([]);
  expect(clientReadiness(t.f, "initech").items.find((i) => i.key === "login")!.state).toBe("done");
});

test("a yes pins the workspace the question named, not one signed in to while it was open (ORCHID-757)", async () => {
  signedIn({ ws_me: "Brandon's Personal Workspace" });
  const ask = async () => {
    signedIn({ ws_other: "Globex Corporation" });
    return "y";
  };
  await expect(clientLogin(t.f, "initech", { log: () => {}, ask })).rejects.toThrow("signed in to another Clay workspace while this question was open, so nothing was pinned");
  expect(loadClient(t.f, "initech").clayWorkspaceId).toBeNull();
});

test("only the workspace picked from the list is pinned, when the login moves while the list is open (ORCHID-757)", async () => {
  for (const pick of ["1", "", "ws_a"]) {
    signedIn({ ws_a: "Initech", ws_b: "Initech Labs" });
    const ask = async () => {
      writeFileSync(join(t.f.root, "active-ws"), "ws_b");
      return pick;
    };
    await expect(clientLogin(t.f, "initech", { log: () => {}, ask })).rejects.toThrow("signed in to another Clay workspace while this question was open, so nothing was pinned");
    expect(loadClient(t.f, "initech").clayWorkspaceId).toBeNull();
    t.cleanup();
  }
  // The one they pick is switched to, wherever the login is by then.
  signedIn({ ws_a: "Initech", ws_b: "Initech Labs", ws_c: "Initech Old" });
  const ask = async () => {
    writeFileSync(join(t.f.root, "active-ws"), "ws_c");
    return "2";
  };
  await clientLogin(t.f, "initech", { log: () => {}, ask });
  expect(loadClient(t.f, "initech").clayWorkspaceId).toBe("ws_b");
});

test("no answer to the list (Ctrl-D, Esc, a closed window) pins nothing and starts nothing (ORCHID-757)", async () => {
  const s = signedIn({ ws_a: "Initech", ws_b: "Initech Labs" });
  await expect(clientLogin(t.f, "initech", { log: () => {}, ask: async () => null })).rejects.toThrow("No workspace was chosen. Nothing was pinned.");
  // The same in the onboarding popup: it ends there, before any research.
  const { clientPopup } = await import("../src/herdr/interactive.ts");
  const said: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void said.push(a.join(" "));
  try {
    const typed = ["initech.com", "initech"];
    expect(await clientPopup(t.f, { asker: { question: async () => typed.shift() ?? null, close() {} }, login: () => true })).toBe(1);
  } finally {
    console.log = log;
  }
  expect(said.at(-1)).toContain("Nothing was pinned");
  expect(loadClient(t.f, "initech").clayWorkspaceId).toBeNull();
  expect(s.calls().filter((x) => !x.startsWith("whoami"))).toEqual([]);
});

/** `gw client login initech` as a person runs it, on a terminal of its own (a pty): `keys` are typed at each question in turn. */
async function atTerminal(steps: [question: string, keys: string][]): Promise<{ code: number; screen: string }> {
  let screen = "";
  const home = mkdtempSync(join(tmpdir(), "gw-login-"));
  const env = { PATH: `${join(process.execPath, "..")}:/usr/bin:/bin`, HOME: home, TERM: "xterm-256color", GW_HOME: t.f.root, GREENWARE_STATE_DIR: join(home, "state"), GW_RUNNER: "scripted", GW_CLAY: "live", GW_CLAY_BIN: process.env.GW_CLAY_BIN!, GW_NO_UPDATE_CHECK: "1" };
  const main = join(import.meta.dir, "..", "src", "cli", "main.ts");
  const child = Bun.spawn(["bun", main, "client", "login", "initech"], { env, terminal: { cols: 200, rows: 50, data: (_: unknown, d: Uint8Array) => void (screen += Buffer.from(d).toString("utf8")) } } as Parameters<typeof Bun.spawn>[1]);
  const { terminal } = child as unknown as { terminal: { write(s: string): void; close(): void } };
  try {
    for (const [question, keys] of steps) {
      for (let i = 0; i < 750 && !screen.includes(question) && child.exitCode === null; i++) await Bun.sleep(20);
      if (!screen.includes(question)) throw new Error(`gw client login never asked ${JSON.stringify(question)}:\n${screen}`);
      terminal.write(keys);
    }
    return { code: await child.exited, screen };
  } finally {
    child.kill("SIGKILL");
    terminal.close();
    rmSync(home, { recursive: true, force: true });
  }
}

test("gw client login at a real terminal asks its questions and takes what is typed (ORCHID-757)", async () => {
  const LIST = "Which one is Initech's? [1]";
  signedIn({ ws_a: "Initech", ws_b: "Globex Corporation" });
  const cancelled = await atTerminal([[LIST, "\u0004"]]);
  expect([cancelled.code === 0, cancelled.screen]).toEqual([false, expect.stringContaining("Nothing was pinned")]);
  expect(loadClient(t.f, "initech").clayWorkspaceId).toBeNull();
  const picked = await atTerminal([[LIST, "2\r"], ["Pin it to initech anyway? [y/N]", "y\r"]]);
  expect([picked.code, picked.screen]).toEqual([0, expect.stringContaining("✓ initech → Clay workspace ws_b")]);
  expect(loadClient(t.f, "initech")).toMatchObject({ clayWorkspaceId: "ws_b", clayWorkspaceConfirmed: true });
}, 60_000);

test("gw client pin and the first research run apply login's name check: a mismatched workspace is never pinned", async () => {
  signedIn({ ws_other: "Globex Corporation" });
  const { pinWorkspace } = await import("../src/core/onboard.ts");
  const refusal = /Not pinned: ws_other \(Globex Corporation\) may not be Initech's workspace \("Globex Corporation" shares no name with Initech \(initech.com\)\)[\s\S]*\n  gw client login initech$/;
  expect(() => pinWorkspace(t.f, "initech")).toThrow(refusal);
  await expect(researchClient(t.f, "initech", { domain: "initech.com", log: () => {}, progress: () => {} })).rejects.toThrow(refusal);
  expect(loadClient(t.f, "initech")).toMatchObject({ clayWorkspaceId: null });
  expect(loadClient(t.f, "initech").clayWorkspaceConfirmed).toBeFalsy();
  // A person's confirmation at login is what lets it pin; pin and research then work.
  await clientLogin(t.f, "initech", { log: () => {}, yes: true });
  expect(loadClient(t.f, "initech")).toMatchObject({ clayWorkspaceId: "ws_other", clayWorkspaceConfirmed: true });
  expect(pinWorkspace(t.f, "initech").workspace.id).toBe("ws_other");
});

test("a play is never created in a workspace that may not be the client's and nobody confirmed", async () => {
  signedIn({ ws_other: "Globex Corporation" });
  const { saveClient } = await import("../src/core/factory.ts");
  // A pin written before the check existed (or by hand): named, mismatched, never confirmed.
  saveClient(t.f, { ...loadClient(t.f, "initech"), clayWorkspaceId: "ws_other", clayWorkspaceName: "Globex Corporation" });
  expect(() => createPlay(t.f, "initech", "lookalikes")).toThrow(/may not be Initech's.*nobody has confirmed it[\s\S]*\n  gw client login initech$/);
  expect(existsSync(join(t.f.root, "plays", "initech"))).toBe(false);
  await clientLogin(t.f, "initech", { log: () => {}, yes: true });
  expect(createPlay(t.f, "initech", "lookalikes", { id: "p1" }).stage).toBe("decompose");
});

test("a workspace pinned without confirmation that doesn't look like the client's keeps status pending until login confirms it", async () => {
  signedIn({ ws_other: "Globex Corporation" });
  const { saveClient } = await import("../src/core/factory.ts");
  saveClient(t.f, { ...loadClient(t.f, "initech"), clayWorkspaceId: "ws_other", clayWorkspaceName: "Globex Corporation" });
  const item = clientReadiness(t.f, "initech").items.find((i) => i.key === "login")!;
  expect(item).toMatchObject({ state: "pending", next: "gw client login initech" });
  expect(item.detail).toContain('"Globex Corporation" shares no name with Initech (initech.com)');
  expect(clientReadiness(t.f, "initech").ready).toBe(false);
  await clientLogin(t.f, "initech", { log: () => {}, yes: true });
  expect(clientReadiness(t.f, "initech").items.find((i) => i.key === "login")!.state).toBe("done");
});

test("a pinned client never moves to another workspace from login", async () => {
  signedIn({ ws_ini: "Initech", ws_two: "Initech EU" });
  await clientLogin(t.f, "initech", { log: () => {}, workspace: "ws_ini" });
  await expect(clientLogin(t.f, "initech", { log: () => {}, workspace: "ws_two" })).rejects.toThrow("already pinned to workspace ws_ini");
});

test("a client pinned to a workspace its login isn't signed in to is refused before any question", async () => {
  signedIn({ ws_me: "Brandon's Personal Workspace" });
  const { saveClient } = await import("../src/core/factory.ts");
  saveClient(t.f, { ...loadClient(t.f, "initech"), clayWorkspaceId: "ws_ini" });
  const a = answers(["y"]);
  await expect(clientLogin(t.f, "initech", { log: () => {}, ask: a.ask })).rejects.toThrow("pinned to workspace ws_ini, but its Clay login isn't signed in to it");
  expect(a.asked).toEqual([]);
  expect(loadClient(t.f, "initech").clayWorkspaceId).toBe("ws_ini");
});

test("the ownership check: shared names pass, personal and unrelated names don't, and the twin's workspace is named after the client", () => {
  t = tempFactory();
  const c = { ...loadClient(t.f, "acme"), name: "Acme", domain: "acmecorp.com" };
  t.f.config.clay = "live";
  expect(workspaceMismatch(c, "Acme Inc")).toBeNull();
  expect(workspaceMismatch(c, "AcmeCorp GTM")).toBeNull();
  expect(workspaceMismatch(c, "Acme personal")).toContain("personal");
  expect(workspaceMismatch(c, "Orchid Automation")).toContain("shares no name");
  expect(workspaceMismatch(c, null)).toContain("didn't say");
  expect(workspaceMismatch(c, "Acme (twin)")).toBeNull();
  expect(workspaceMismatch(c, "Demo Workspace (twin)")).toContain("shares no name");
});
