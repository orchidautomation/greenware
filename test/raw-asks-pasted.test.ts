/**
 * ORCHID-757, second pass: what clients really paste. Keys as people write them down, whole calendar invites and call
 * notes, the client's name in the wrong place, and factories made before gw's newer ignore lines.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommand, UsageError } from "../src/cli/args.ts";
import { ignoreLinesCheck, ignoreLinesFixed } from "../src/cli/ignore-lines.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { ideaCommand } from "../src/cli/idea-input.ts";
import { addClient, addMissingIgnores, type Factory, FACTORY_GITIGNORE, initFactory, missingIgnores } from "../src/core/factory.ts";
import { createPlay, listPlays, playDir } from "../src/core/play.ts";
import { secretKinds } from "../src/core/secrets.ts";

setDefaultTimeout(60_000);

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "gw-pasted-"));
  dirs.push(d);
  return d;
};
function factory(...clients: [id: string, name?: string][]): Factory {
  const f = initFactory(tmp(), { runner: "scripted", clay: "twin" });
  for (const [i, [id, name]] of clients.entries()) addClient(f, { id, name: name ?? id, domain: `${id}.com`, clayWorkspaceId: `ws_demo${i || ""}` });
  return f;
}
async function ideaError(f: Factory, args: string[]): Promise<string> {
  try {
    await ideaCommand(f, parseCommand("idea", args, () => new UsageError("sub")), { json: false, print: () => {}, emit: () => {} }, { noRun: true });
  } catch (e) {
    return (e as Error).message;
  }
  return "";
}

// Built from pieces at run time, so no scanner reads this file as a leak. None was ever a real key.
const j = (...parts: string[]) => parts.join("");
const hex = (n: number) => "9f8b7c6d5e4f3a2b1c0d".repeat(5).slice(0, n);
const mixed = (n: number) => "aB3dE5gH7jK9mN2pQ4sT".repeat(5).slice(0, n);

describe("keys and logins the way a client writes them down", () => {
  const cases: [string, string, string?][] = [
    ["api key, no colon", j("api key ", hex(32))],
    ["a UUID-shaped key", j("Smartlead: api_key=", "5f0c2d1e-1111-2222-3333", "-444455556666_abc123")],
    ["a bare UUID-shaped key", j("Smartlead key 5f0c2d1e-1111-2222-3333", "-444455556666_abc123")],
    ["a security token", j("Salesforce security token: ", "AbCdEf1234567890", "GhIjKlMn")],
    ["a short security token", j("security token: ", mixed(16))],
    ["a short api key, no colon", j("clay api key ", mixed(16))],
    ["an api key that is a plain UUID", j("Smartlead API key: ", "5f0c2d1e-1111-2222-3333", "-444455556666")],
    ["a bare key", j("Instantly key: ", "ZGVmYXVsdDphYmNk", "ZWZnaGlqa2xtbm9w")],
    ["a bare token", j("outreach token ", "xk3jd93kdls93", "kdq22aa93kd")],
    ["a 22-character key (Apollo)", j("Apollo key ", mixed(22))],
    ["a key with who it is for", j("the api key for Smartlead is ", hex(32))],
    ["a key on the next line, in bold", j("**API Key:**\n`", hex(32), "`")],
    ["a key under its heading", j("HeyReach API key\n", mixed(44))],
    ["a key after an arrow", j("Clay key → ", hex(20))],
    ["a key in a request URL", j("https://server.smartlead.ai/api/v1/campaigns?api_key=", hex(32), "&limit=5")],
    ["pw", j("pw: ", "Summer", "2026!"), "a password"],
    ["user and pass", j("user: ops pass: ", "Tr0ub4dor", "&3"), "a password"],
    ["login is email / password", j("login is ops@acme.com / ", "Summer", "2026!"), "a password"],
    ["email : password, with no word for it", j("ops@acme.com : ", "Summer", "2026!"), "a password"],
    ["password, no colon", j("login: ops password ", "Summer", "2026!"), "a password"],
    ["login, email, password", j("login ops@acme.com ", "Summer", "2026!"), "a password"],
    ["SendGrid", j("SG", ".", mixed(22), ".", mixed(43)), "a SendGrid API key"],
    ["Mailgun", j("ke", "y-", hex(32)), "a Mailgun API key"],
    ["GitLab", j("gl", "pat-", mixed(20)), "a GitLab token"],
    ["npm", j("np", "m_", mixed(36)), "an npm token"],
    ["Salesloft", j("a", "k_", hex(64)), "a Salesloft API key"],
    ["Salesloft v2", j("v2_a", "k_1234_", hex(64)), "a Salesloft API key"],
    ["Clearbit", j("s", "k_", hex(32)), "a Clearbit API key"],
  ];
  for (const [name, text, kind = "an API key or token"] of cases) {
    test(name, () => expect(secretKinds(`We use it for outbound. ${text}\nThanks!`)).toEqual([kind]));
  }

  test("a CRM password under a pasted invite is still a password", () => {
    expect(secretKinds(`${ZOOM}\n\nCRM password: ${j("Summer", "2026!")}`)).toEqual(["a password"]);
    expect(secretKinds(`${ZOOM}\nSalesforce passcode: ${j("Summer", "2026!")}`)).toEqual(["a password"]);
    expect(secretKinds(`https://app.example.com/login?password=${j("hunter", "2hunter")}`)).toEqual(["a password"]);
  });
});

const ZOOM = `Sam Rivera is inviting you to a scheduled Zoom meeting.

Topic: Acme <> Agency weekly
Time: Dec 24, 2026 10:00 AM Eastern Time (US and Canada)

Join Zoom Meeting
https://us02web.zoom.us/j/83719283719?pwd=Zk9vYmFyQmF6

Meeting ID: 837 1928 3719
Passcode: 482913

---

One tap mobile
+13052241968,,83719283719#,,,,*482913# US
+13092053325,,83719283719#,,,,*482913# US

Dial by your location
        +1 305 224 1968 US
Meeting ID: 837 1928 3719
Passcode: 482913
Find your local number: https://us02web.zoom.us/u/kbX7aLmQ2

Join by SIP
83719283719@zoomcrc.com

Join by H.323
162.255.37.11 (US West)
Meeting ID: 837 1928 3719
Passcode: 482913`;

const MEET = `Acme pipeline review
Thursday, December 24 · 10:00 – 10:45am
Time zone: America/New_York
Google Meet joining info
Video call link: https://meet.google.com/abc-defg-hij
Or dial: (US) +1 402-555-0143 PIN: 482 913 750#
More phone numbers: https://tel.meet/abc-defg-hij?pin=4829137504821
Invitation from Google Calendar: https://calendar.google.com/calendar/event?action=VIEW&eid=N2Q4dGo5ZnE3aGxrM2o1bTZuN3A4cTlyMHMgYWNtZQ&tok=MjUjc2FtQGFjbWUuY29tOWY4YjdjNmQ1ZTRmM2EyYjFjMGQ`;

const TEAMS = `________________________________________________________________________________
Microsoft Teams meeting
Join on your computer, mobile app or room device
Join the meeting now<https://teams.microsoft.com/l/meetup-join/19%3ameeting_ZDk4YjdjNmQtNWU0Zi0zYTJiLTFjMGQtOWY4YjdjNmQ1ZTRm%40thread.v2/0?context=%7b%22Tid%22%3a%223f2b8c1e-4d5a-4f7b-9c0d-1e2f3a4b5c6d%22%2c%22Oid%22%3a%227a6b5c4d-3e2f-4a1b-8c9d-0e1f2a3b4c5d%22%7d>
Meeting ID: 234 567 890 12
Passcode: aB3xY9kQ
Download Teams<https://www.microsoft.com/en-us/microsoft-teams/download-app> | Join on the web<https://teams.microsoft.com/meet/23456789012?p=Rk7mXz2qLp9TnVbC4d>
________________________________
Dial in by phone
+1 323-555-0188,,482913750#<tel:+13235550188,,482913750#> United States, Los Angeles
Phone conference ID: 482 913 750#
For organizers: Meeting options<https://teams.microsoft.com/meetingOptions/?organizerId=7a6b5c4d-3e2f-4a1b-8c9d-0e1f2a3b4c5d&tenantId=3f2b8c1e-4d5a-4f7b-9c0d-1e2f3a4b5c6d> | Reset dial-in PIN<https://dialin.teams.microsoft.com/usp/pstnconferencing>`;

const TRANSCRIPT = `Acme / Agency: weekly call, 24 December 2026
Recording: https://us02web.zoom.us/rec/share/Zk9vYmFyQmF6cXV4UXV1eDEyMzQ1Njc4OTA.aB3dE5gH7jK9mN2p
Passcode: 8x$Kd*2@
Attendees: Sam Rivera (sam@agency.example), Jo Park (jo.park@acme.com / VP RevOps), Lee Ortiz (lee@acme.com | +1 415-555-0123)

[00:00:12] Sam: Thanks for joining. First pass: can we recap what happened with the closed-won list?
[00:00:31] Jo: Sure. So the key is the 45 day window. Key accounts get touched by the AE first, everybody else goes to the SDR pool.
[00:01:04] Jo: The password reset emails were converting better than the nurture, which surprised us. The password is required again after 90 days, so it's a natural touch.
[00:01:40] Sam: And security? You said buyers ask about it.
[00:01:44] Lee: Every time. The question is always, how do you store the API key, who has the access token, is there SSO. Our answer is that login is through Okta, and the password policy is 12-character minimum with MFA.
[00:02:20] Lee: Pricing is token-based now. A token is about four characters, so 1000 tokens is 750 words. The token budget: 500k per seat.
[00:02:58] Sam: OK so for the play. Which records?
[00:03:05] Jo: Closed-won opportunities. For example 0065g00000XyZaBAAV, account 0015g00000AbCdEfGHI. In HubSpot it's deal 18234567890 in portal 48213377.
[00:03:40] Jo: The primary key: 0015g00000AbCdEfGHI, that's the account ID, 18 characters.
[00:04:02] Sam: And the Clay side is table t_0svyBq7WcN3xR5kLmP, workflow wf_0tckAPv7HnBx2QeRmZs, audience audseg_0tb3vRfYq8LmWn2Xk9.
[00:04:33] Lee: The change went out in commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b, and the run was 3f2b8c1e-4d5a-4f7b-9c0d-1e2f3a4b5c6d.
[00:05:10] Jo: Must pass: 50 to 1000 employees, US or Canada. Second pass: B2B SaaS, Series B+, $10M-$50M ARR.
[00:05:52] Sam: What about the ones that log in every week but never buy? User: free tier. Pass rate: 80%+.
[00:06:15] Jo: Those go to jo.park@acme.com, not the AEs. Anything over $50M ARR goes to lee@acme.com: he owns enterprise.
[00:06:48] Lee: Sheet is at https://docs.google.com/spreadsheets/d/1aB3dE5gH7jK9mN2pQ4sT6vW8xY0zA1bC3dE5fG7hI9j/edit#gid=1839201744 and the deck is https://www.loom.com/share/9f8b7c6d5e4f3a2b1c0d9f8b7c6d5e4f?sid=3f2b8c1e-4d5a-4f7b-9c0d-1e2f3a4b5c6d.
[00:07:20] Sam: Got it. And the unsubscribe link carries a token, that's fine: https://acme.com/u?token=aB3dE5gH7jK9mN2pQ4sT6vW8.
[00:07:41] Jo: One more, the secret to our best quarter was speed to lead: under 5 minutes, 24/7.
[00:08:10] Sam: So the ask is lookalikes off the last 45 days of closed-won, routed to the seed account's AE, max 10 a week each.
[00:08:32] Jo: Yes. No customers, no open opps, nobody we emailed in 90 days.
[00:08:50] Lee: And keep Globex out of it, they're a partner.
[00:09:05] Sam: I'll send the plan by Friday. Next call is on Zoom, meeting password: 482913, same link.
[00:09:20] Jo: One thing on tools. We moved from Outreach to Smartlead in Q3, and Salesforce is still the source of truth. Whoever owns the login for each one can connect it in Clay, so nobody has to send a key around.
[00:09:58] Lee: Right, the API key rotation is every 90 days, and the token expires after 3600 seconds. The key thing for me is that reps see the reason next to the name: "raised a Series B on 2026-11-03, hired 4 SDRs since".
[00:10:33] Sam: We'll write that as a column. Is the account owner field OwnerId or a custom one, like Account_Owner_2026__c?
[00:10:47] Jo: OwnerId. The external key: Account_External_Id_2026__c, if you need to match back. And please keep the dedupe key as domain, not name, because we have three companies called Summit.
[00:11:20] Lee: On volume, I'd rather have 10 good ones than 100 maybes. If a lead can't pass the size check, drop it, don't park it.
[00:11:41] Sam: Understood. Drop, with a reason, so you can audit it. Anything on wording?
[00:11:50] Jo: No exclamation marks, no "quick question", and never mention the pass/fail score to a prospect. Copy lives in the doc, version v2026.12.24-rc1.
[00:12:15] Lee: Then we're done. Budget is $2,500 of credits for the first month, and we look again on 01/31/2027.
[00:12:30] Jo: Great, thanks both.`;

describe("invites and call notes are ideas", () => {
  for (const [name, text] of [
    ["a Zoom link", "https://us02web.zoom.us/j/83719283719?pwd=Zk9vYmFyQmF6"],
    ["a meeting ID and passcode on one line", "Meeting ID: 837 1928 3719 Passcode: 482913"],
    ["a Zoom invite", ZOOM],
    ["a Google Meet invite", MEET],
    ["a Teams invite", TEAMS],
    ["a two-page call transcript", TRANSCRIPT],
    ["an invite with Windows line ends", ZOOM.replaceAll("\n", "\r\n")],
  ] as const) {
    test(name, () => expect(secretKinds(text)).toEqual([]));
  }

  test("the transcript is about two pages", () => expect(TRANSCRIPT.split(/\s+/).length).toBeGreaterThan(550));

  test("sentences near the new rules", () => {
    for (const text of [
      "first pass: score them, second pass: enrich",
      "leads that pass: Series-B2B, 200+ employees",
      "the key to renewals is timing",
      "sort key: last_activity_date_2026_q4",
      "use key 3f2b8c1e-4d5a-4f7b-9c0d-1e2f3a4b5c6d for the row",
      "the key commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b fixed it",
      "the key for commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
      "the key for that commit is 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
      "token wf_0tckAPv7HnBx2QeRmZsaB3dE5",
      "api key integrations and webhook secret rotation as buying signals",
      "the password 1Password generated, or a password 12-characters long",
      "the primary key 0015g00000AbCdEfGHI",
      "sam@acme.com / HubSpot admin",
      "login is via SSO / Okta",
      "log-ins from ops@acme.com / marketing-2026",
      "monkey 9f8b7c6d5e4f3a2b1c0d9f8b7c6d5e4f",
    ]) expect([text, secretKinds(text)]).toEqual([text, []]);
  });
});

describe("a login in a curl command, and the word for password in other languages", () => {
  const value = j("Verano", "2026!");
  test("curl -u, however it is written", () => {
    for (const text of [
      `curl -u ops:${j("Winter", "2026")} https://api.acme.com`,
      `curl -sSu 'ops:${value}' https://api.acme.com`,
      `curl https://api.acme.com \\\n  --user "ops@acme.com:${value}" \\\n  -H 'Accept: application/json'`,
      `curl -H "Authorization: Basic ${btoa(`ops:${value}`)}" https://api.acme.com`,
    ]) expect([text, secretKinds(text)]).toEqual([text, ["a password"]]);
    expect(secretKinds(`curl -u ${hex(32)}: https://api.acme.com`)).toEqual(["an API key or token"]);
    for (const text of ["curl -u $USER:$PASS https://api.acme.com", "curl -u user:password https://api.acme.com", "curl -u <user>:<password> https://api.acme.com", "curl -u ACME_USER:ACME_API_TOKEN https://api.acme.com", "curl https://api.acme.com:8443/v1 -o - | sort -u a:b2c3", "the curl example uses basic auth, user: ops"]) {
      expect([text, secretKinds(text)]).toEqual([text, []]);
    }
  });

  test("the word before a colon", () => {
    for (const word of ["Contraseña", "contrasena", "CONTRASEÑA", "Contraseña".normalize("NFD"), "Mot de passe ", "Mot de passe\u00a0", "Passwort", "Passwort für HubSpot", "Kennwort", "Senha", "senha do CRM", "Wachtwoord", "Lösenord", "Adgangskode", "Hasło", "Пароль", "我们的密码", "パスワード"]) {
      const text = `usuario ops, ${word}: ${value}`;
      expect([text, secretKinds(text)]).toEqual([text, ["a password"]]);
    }
    expect(secretKinds(`**Contraseña:** ${value}`)).toEqual(["a password"]);
    expect(secretKinds(`密码：${value}`)).toEqual(["a password"]);
  });

  test("sentences about passwords, and invites, in those languages", () => {
    for (const text of [
      "Contraseña: obligatoria para todos los usuarios",
      "Mot de passe : oublié ? Les clients relancent le support",
      "Passwort: 12-stellig, wird alle 90 Tage geändert",
      "Senha: <senha>, wachtwoord: ********",
      "parola chiave: B2B-SaaS-2026, palabra clave: SaaS2026",
      "ID de reunión: 837 1928 3719\nContraseña: 482913",
      "Entrar na reunião Zoom\nhttps://us02web.zoom.us/j/83719283719?pwd=Zk9vYmFyQmF6\n\nID da reunião: 837 1928 3719\nSenha: 482913",
      "Zoom-Meeting beitreten\nMeeting-ID: 837 1928 3719\nPasswort: aB3xY9",
    ]) expect([text, secretKinds(text)]).toEqual([text, []]);
  });
});

test("a long run of any one thing is checked in time that grows with its length", () => {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let x = 7;
  const base64 = Array.from({ length: 1000 }, () => letters[(x = (x * 48271) % 2147483647) % 64]).join("");
  // Each after the words that switch every rule on; one that grew with the square of the length would take far longer than this allows.
  const cues =
    "key token secret bearer pass pw contraseña curl authorization @ :// meet.google.com/ meeting private key sk- sk-ant- akia aws ghp_ xox xapp- hooks.slack.com aiza ya29. sk_ whsec_ pat- sg. key- ak_ glpat- npm_ eyj ";
  for (const piece of ["a", "A", "7", "-", "_", ".", "*", " ", "\n", "/", base64, "a=", "a:", "a@", "a.", "1 ", "key=", "curl -u ", "contraseña ", "https://a", "id de reunión: 12345678 "]) {
    const text = cues + piece.repeat(200_000 / piece.length);
    const began = process.cpuUsage();
    secretKinds(text);
    const { user, system } = process.cpuUsage(began);
    expect([piece.slice(0, 20), (user + system) / 1e6 < 5]).toEqual([piece.slice(0, 20), true]);
  }
}, 120_000);

describe("the client is in the words, not in front of them", () => {
  const next = (m: string) => m.split("\n").find((l) => l.startsWith("next: "));

  test("acme: …, for acme …, and a name further in", async () => {
    const f = factory(["acme", "Acme"], ["globex", "Globex Corp"]);
    const want = 'next: gw idea acme "lookalikes off closed won"';
    for (const args of [["acme: lookalikes off closed won"], ["for acme lookalikes off closed won"], ["for", "acme", "lookalikes", "off", "closed", "won"], ["acme:", "lookalikes off closed won"], ["For ACME: lookalikes off closed won"], ["acme, lookalikes off closed won"], ["acme - lookalikes off closed won"]]) {
      expect([args, next(await ideaError(f, args))]).toEqual([args, want]);
    }
    // Further in, the words stay whole: only the person knows which of them to drop.
    expect(next(await ideaError(f, ["lookalikes off closed won for Acme"]))).toBe('next: gw idea acme "lookalikes off closed won for Acme"');
    expect(next(await ideaError(f, ["Acme's churned accounts, back to the AE"]))).toBe(`next: gw idea acme "Acme's churned accounts, back to the AE"`);
    expect(next(await ideaError(f, ["Globex Corp: renewals due in 60 days"]))).toBe('next: gw idea globex "renewals due in 60 days"');
    expect(listPlays(f)).toEqual([]); // never run for them
  });

  test("two clients named, or none: still for the person to say", async () => {
    const f = factory(["acme", "Acme"], ["globex", "Globex Corp"]);
    expect(next(await ideaError(f, ["lookalikes of Acme and Globex customers"]))).toBe('next: gw idea <client> "lookalikes of Acme and Globex customers"');
    expect(next(await ideaError(f, ["for lookalikes off closed won"]))).toBe('next: gw idea <client> "for lookalikes off closed won"');
    // A client was typed, and it isn't here: the one the idea is about is no stand-in for it.
    expect(next(await ideaError(f, ["initech", "lookalikes of Globex customers"]))).toBe('next: gw idea <client> "lookalikes of Globex customers"');
    // Put first, one client is meant, whoever else the idea is about.
    expect(next(await ideaError(f, ["acme: lookalikes of Globex customers"]))).toBe('next: gw idea acme "lookalikes of Globex customers"');
    expect(await ideaError(f, ["amce", "lookalikes of Globex customers"])).toStartWith('Unknown client "amce". Did you mean acme?');
  });
});

describe("a factory made before the newer ignore lines", () => {
  const OLD = "# mine\nnode_modules/\nclients/*/.clay/\r\n/clients/*/gold/\n.greenware/";

  test("gw doctor names each missing line and the one command that adds them", () => {
    const f = factory(["acme"]);
    expect(missingIgnores(f.root)).toEqual([]);
    expect(ignoreLinesCheck(f)).toBeNull();
    writeFileSync(join(f.root, ".gitignore"), OLD);
    const missing = missingIgnores(f.root);
    expect(missing).toContain("plays/*/*/deliverables/results.json");
    expect(missing).not.toContain("clients/*/.clay/"); // there, whatever its line end
    expect(missing).not.toContain("clients/*/gold/"); // there, as /clients/*/gold/
    const check = ignoreLinesCheck(f)!;
    for (const line of missing) expect(check.detail).toContain(line);
    expect(check.ok).toBeNull();
    expect(check.fix).toStartWith("gw doctor --fix");
  });

  test("the fix only adds lines: every byte that was there stays, and a second run adds nothing", () => {
    const f = factory(["acme"]);
    const path = join(f.root, ".gitignore");
    writeFileSync(path, OLD);
    const missing = missingIgnores(f.root);
    expect(addMissingIgnores(f.root)).toEqual(missing);
    const text = readFileSync(path, "utf8");
    expect(text).toStartWith(`${OLD}\n`);
    for (const line of missing) expect(text.split("\n").filter((l) => l === line)).toHaveLength(1);
    expect(ignoreLinesFixed(f.root)).toBeNull();
    expect(readFileSync(path, "utf8")).toBe(text);
    rmSync(path);
    expect(ignoreLinesFixed(f.root)).toContain("✓ Added");
    expect(readFileSync(path, "utf8")).toBe(FACTORY_GITIGNORE);
  });

  test("gw doctor says so and gw doctor --fix does it", () => {
    const { root } = factory(["acme"]);
    const path = join(root, ".gitignore");
    writeFileSync(path, OLD);
    const home = tmp();
    const doctor = (...args: string[]) => {
      const env = { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: home, GREENWARE_STATE_DIR: join(home, "state"), GW_HOME: root, GW_NO_UPDATE_CHECK: "1", GW_CLAY_BIN: "/nonexistent/clay", GW_CLAUDE_BIN: "/nonexistent/claude", HERDR_BIN_PATH: "/nonexistent/herdr" };
      const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "doctor", ...args], { cwd: root, env });
      return r.stdout.toString().replace(/\s+/g, " ");
    };
    expect(doctor()).toContain("plays/*/*/deliverables/results.json");
    expect(readFileSync(path, "utf8")).toBe(OLD); // looking changes nothing
    expect(doctor("--fix")).toContain("✓ Added ");
    expect(readFileSync(path, "utf8")).toStartWith(`${OLD}\n`);
    expect(doctor()).not.toContain("factory .gitignore");
  });

  test("one bad file never hides the rest: a damaged play, a damaged client and an unreadable .gitignore are each named, and the healthy client still gets its play", async () => {
    const f = factory(["acme", "Acme"], ["bravo", "Bravo"], ["globex", "Globex Corp"]);
    createPlay(f, "bravo", "another idea", { id: "fine" });
    writeFileSync(join(playDir(f, createPlay(f, "bravo", "a torn one", { id: "torn" })), "state.json"), "{");
    writeFileSync(join(f.root, "clients/globex/client.yaml"), "id: globex\nname: [oops\n");
    const ignores = join(f.root, ".gitignore");
    rmSync(ignores);
    mkdirSync(ignores); // a folder can't be read as a file, whoever runs the test

    const home = process.env.GW_HOME;
    process.env.GW_HOME = f.root;
    const failed = () => runDoctor().filter((c) => c.ok === false).map((c) => c.name);
    try {
      expect(failed()).toEqual(expect.arrayContaining(["play bravo/torn", "client globex", "factory .gitignore"]));
      rmSync(ignores, { recursive: true });
      writeFileSync(ignores, OLD);
      const checks = runDoctor();
      expect(checks.find((c) => c.name === "factory .gitignore")).toMatchObject({ ok: null, fix: expect.stringMatching(/^gw doctor --fix   # /) });
      expect(checks.filter((c) => c.ok === false).map((c) => c.name)).toEqual(expect.arrayContaining(["play bravo/torn", "client globex"]));
      expect(checks.some((c) => c.name.startsWith("client acme"))).toBe(true);
    } finally {
      if (home === undefined) delete process.env.GW_HOME;
      else process.env.GW_HOME = home;
    }

    // The damaged client still counts by its folder's name, and the others start plays as before.
    const next = (m: string) => m.split("\n").find((l) => l.startsWith("next: "));
    expect(next(await ideaError(f, ["bravo: renewals due"]))).toBe('next: gw idea bravo "renewals due"');
    expect(next(await ideaError(f, ["globex: renewals due"]))).toBe('next: gw idea globex "renewals due"');
    expect(await ideaError(f, ["bravo", "renewals due in 60 days"])).toBe("");
    expect(listPlays(f, "bravo").map((p) => p.idea)).toEqual(["another idea", "renewals due in 60 days"]);
    expect(await ideaError(f, ["globex", "renewals due"])).toContain("clients/globex/client.yaml");
  });

  test("the records a one-off search left are ignored afterwards", () => {
    const { root } = factory(["acme"]);
    writeFileSync(join(root, ".gitignore"), OLD);
    Bun.spawnSync(["git", "init", "-q"], { cwd: root });
    const ignored = () => Bun.spawnSync(["git", "check-ignore", "-q", "plays/acme/la-01/deliverables/results.json"], { cwd: root }).exitCode === 0;
    expect(ignored()).toBe(false);
    addMissingIgnores(root);
    expect(ignored()).toBe(true);
    expect(existsSync(join(root, "factory.yaml"))).toBe(true);
  });
});
