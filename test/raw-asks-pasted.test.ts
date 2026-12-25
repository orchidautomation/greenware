/**
 * ORCHID-757, second pass: what clients really paste. Keys as people write them down, whole calendar invites and call
 * notes, the client's name in the wrong place, and factories made before gw's newer ignore lines.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommand, UsageError } from "../src/cli/args.ts";
import { ignoreLinesCheck, ignoreLinesFixed } from "../src/cli/ignore-lines.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { ideaCommand } from "../src/cli/idea-input.ts";
import { addClient, addMissingIgnores, type Factory, FACTORY_GITIGNORE, initFactory, loginFolder, missingIgnores } from "../src/core/factory.ts";
import { createPlay, listPlays, playDir } from "../src/core/play.ts";
import { ClientConfig } from "../src/core/schemas.ts";
import { findSecrets, refuseSecrets, SecretError, secretKinds, secretsIn } from "../src/core/secrets.ts";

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

const message = (run: () => unknown): string => {
  try {
    run();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};
/** Run `fn` as if a person were at the keyboard and the screen. */
async function atTerminal<T>(fn: () => Promise<T>): Promise<T> {
  const was = [process.stdin.isTTY, process.stdout.isTTY] as const;
  const log = console.log;
  console.log = () => {};
  process.stdin.isTTY = process.stdout.isTTY = true;
  try {
    return await fn();
  } finally {
    console.log = log;
    [process.stdin.isTTY, process.stdout.isTTY] = was;
  }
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

describe("passwords as chat apps and documents write them", () => {
  const [V, T] = [j("Summer", "2026", "!"), j("Tr0ub", "4dor", "&3")];
  const pasted: [string, string][] = [
    ["a long dash", `Password — ${V}`],
    ["a plain dash", `pw - ${T}`],
    ["an arrow", `password → ${j("hunter", "2")}`],
    ["a no-break space", `password\u00a0:\u00a0${V}`],
    ["a zero-width space in the word", `pass\u200bword: ${V}`],
    ["a full-width colon", `password： ${V}`],
    ["the value on the next line", `Password:\n${V}`],
    ["a blank line between", `Password:\r\n\r\n${j("hunter", "2")}`],
    ["the next line, no colon", `Password\n${V}`],
    ["a table row", `| Password | ${V} |`],
    ["a table with headings", `| Tool | Login | Password |\n|---|---|---|\n| HubSpot | ops | ${V} |`],
    ["cells from a spreadsheet", `Tool\tLogin\tPassword\nHubSpot\tops\t${j("hunter", "22")}`],
    ["a CSV", `tool,login,password\nhubspot,ops,${V}`],
    ["the tool in brackets", `password (HubSpot): ${j("hunter", "2")}`],
    ["the tool before the colon", `password HubSpot: ${V}`],
    ["is now", `password is now ${T}`],
    ["has been changed to", `The password has been changed to ${T}`],
    ["creds", `creds: svc_clay ${V}`],
    ["creds, a plain value", `creds: svc_clay ${j("hunter", "22")}`],
    ["a plain word, then the rest of the login", `password: ${j("sword", "fish")}, user: ops`],
    ["credentials with a colon", `credentials: ops:${V}`],
    ["an address, then the next line", `ops@acme.com\n${V}`],
    ["a # before it", `password: # ${V}`],
    ["numbered", `password #1: ${T}`],
    ["numbered, with a space", `password # 1: ${V}`],
    ["a numbered # before it", `password: #1 ${V}`],
    ["numbered without a #", `password 2 is ${V}`],
  ];
  for (const [name, text] of pasted) test(name, () => expect(secretKinds(`Notes from the call.\n${text}\nThanks!`)).toEqual(["a password"]));

  test("an API key the same ways", () => {
    for (const text of [`API key — ${hex(32)}`, `API key #2: ${hex(32)}`, `api key: # ${hex(32)}`, `api key #3: ${V}`, `api key # 3: ${hex(32)}`, `api key (Smartlead): ${hex(32)}`, `API key is now ${hex(32)}`, `| API key | ${hex(32)} |`, `API key\t${hex(32)}`]) expect([text, secretKinds(text)]).toEqual([text, ["an API key or token"]]);
  });

  test("brackets around a password or a key don't hide it, and a stand-in is still one", () => {
    const likely = j("hunt", "er22", "abc");
    for (const v of [likely, V, T, j("Winter", "2026")]) {
      for (const text of [`password: <${v}>`, `password: “<${v}>”`, `password: "<${v}>"`, `password: '<${v}>'`, `password is [${v}]`, `pwd = {${v}}, user: ops`, `Password:\n<${v}>`, `Contraseña: <${v}>`]) expect([text, secretKinds(text)]).toEqual([text, ["a password"]]);
      expect(message(() => refuseSecrets(`password: “<${v}>”`, "This idea"))).not.toContain(v);
    }
    for (const v of [j("hunter", "2"), V]) {
      for (const wrap of [`<<${v}>>`, `< ${v} >`, `([${v}])`, `<< ${v} >>`, `“< ${v} >”`]) {
        for (const text of [`password: ${wrap}`, `password: ${wrap}, thanks`, `Password:\n${wrap}`]) expect([text, findSecrets(text).map((x) => text.slice(x.start, x.end))]).toEqual([text, [v]]);
      }
    }
    expect(secretKinds(`password: <${j("1234", "5678")}>`)).toEqual(["a password"]);
    for (const text of [`API key: <${hex(32)}>`, `token: [${hex(32)}]`]) expect([text, secretKinds(text)]).toEqual([text, ["an API key or token"]]);
    for (const text of [
      "password: <password>", "password: <your password>", "password: <password1>", "password: “<the password>”", "password: <PASSWORD_2>", "password: <new-password-2>", "password: [redacted]", "password: <12-character>",
      "password: {{password1}}", "password: {{contact.password1}}", "password: {{hs_token22abc}}", "api key: <your-api-key-2>", "api key: {{HUBSPOT_TOKEN_2026}}", "passwords (SOC2, 2FA) are the hook", "password: <SSO/2FA>", "token: [audseg_0t8xk2m4n6p8q0r2s4t6]", "password: <abc123>", "password: <min8chars>", "password: <min-12-characters>", "password: <xxxx1234>", "api key: <xxxxxxxxxxxx1234>", "ops@acme.com <Q3 2026>", "login: <user1>",
    ]) expect([text, secretKinds(text)]).toEqual([text, []]);
  });

  test("reading past brackets never finds less than reading them as part of the text", () => {
    let seed = 7;
    const pick = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return ((x ^ (x >>> 14)) >>> 0) % n;
    };
    const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz0123456789!@#$%^&*?~-_.+/=";
    const places: ((v: string) => string)[] = [
      (v) => `password: ${v}`, (v) => `pwd=${v}, user: ops`, (v) => `api key: ${v}`, (v) => `token ${v} thanks`, (v) => `creds: ops ${v}`, (v) => `ops@acme.com / ${v}`,
      (v) => `Passwort: "${v}"`, (v) => `(password ${v})`, (v) => `password (tool7) ${v}`, (v) => `| tool | password |\n|---|---|\n| crm | ${v} |`, (v) => `login: ops:${v}`,
    ];
    let hidden = 0;
    const lost: string[] = [];
    for (let n = 0; n < 8_000; n++) {
      let v = Array.from({ length: 8 + pick(32) }, () => letters[pick(letters.length)]).join("");
      for (let k = 1 + pick(3); k--; ) {
        const from = pick(v.length);
        const to = from + pick(v.length - from + 1);
        const [open, close] = ["<>", "[]", "{}", "()"][pick(4)]!.split("");
        v = v.slice(0, from) + open + v.slice(from, to) + close + v.slice(to);
      }
      const text = places[pick(places.length)]!(v);
      const found = findSecrets(text);
      for (const x of secretsIn(text)) {
        hidden++;
        // All of it, or a command would show the rest.
        if (!found.some((y) => y.start <= x.start && y.end >= x.end)) lost.push(text);
      }
    }
    expect(hidden).toBeGreaterThan(3_000);
    expect(lost).toEqual([]);
  });

  test("the saved idea keeps the characters the check reads past", () => {
    const f = factory(["acme"]);
    const text = "Lookalikes\u00a0— “closed\u200b won”, 50–200 people\r\nＡＢＣ list";
    expect(createPlay(f, "acme", text, { id: "p-01" }).idea).toBe(text);
    expect(readFileSync(join(playDir(f, { client: "acme", id: "p-01" }), "idea.md"), "utf8")).toBe(`# Idea\n\n${text}\n`);
  });
});

describe("keys known by their shape", () => {
  const shapes: [string, string][] = [
    ["a Linear API key", j("lin_", "api_", mixed(40))],
    ["an Airtable token", j("pat", mixed(14), ".", hex(64))],
    ["a Notion token", j("ntn_", mixed(46))],
    ["a Notion token", j("secret_", mixed(43))],
    ["an OpenRouter API key", j("sk-", "or-v1-", hex(64))],
    ["a Hugging Face token", j("hf_", mixed(34))],
    ["a Groq API key", j("gsk_", mixed(52))],
    ["a Postman API key", j("PMAK-", hex(24), "-", hex(34))],
    ["an Azure storage key", j("DefaultEndpointsProtocol=https;AccountName=acme;Account", "Key=", mixed(86), "==")],
    ["a signed link", j("https://acme.blob.core.windows.net/leads.csv?sv=2024-01-01&sig", "=", mixed(43), "%3D")],
    ["a Zapier webhook URL", j("https://hooks.zapier.com/", "hooks/catch/123456/", "ab12cd3/")],
    ["a Discord webhook URL", j("https://discord.com/", "api/webhooks/123456789012345678/", mixed(68))],
    ["a LinkedIn session cookie", j("li_at", "=AQED", mixed(60))],
  ];
  for (const [kind, key] of shapes) {
    test(`${kind}: certain, so --not-a-secret doesn't let it in`, () => {
      expect(findSecrets(`Use this one ${key} for the list`)).toMatchObject([{ kind, certain: true, line: 1 }]);
      expect(() => refuseSecrets(key, "This idea", { notASecret: true })).toThrow(SecretError);
    });
  }
});

describe("ideas about security, identity and IT are ideas", () => {
  // The first four are the review's; the rest are asks a security, identity or IT vendor's team would make.
  const ideas = [
    "password: # of resets per month, by department",
    "password: #1 priority for CISOs",
    "API key management for HubSpot and Salesforce admins",
    "Password managers: #1 1Password, #2 LastPass. Password 1: weak, password 2: reused",
    "Passwords are dead. Find CISOs who just hired a Head of Identity.",
    "passwords are IT's #1 support ticket, target IT directors at 500+ companies",
    "password: CISO, IT director, Head of IAM",
    "Hook: passwords are broken",
    "Password managers: companies on 1Password or LastPass with 200+ seats up for renewal in Q3",
    "Lookalikes of our passwordless wins (FIDO2, passkeys) at B2B SaaS, routed to AEs",
    "Password reset tickets cost $70 each: find Heads of IT at 1,000-5,000 person firms",
    "API key leaks: engineering leaders whose company had a GitHub incident in 2025",
    "secret scanning buyers: DevSecOps leads at Series-B startups using GitGuardian",
    "token theft is up 40%, so target SOC managers at banks running Okta or Auth0",
    "Find accounts still on SOC2 Type-2 prep, plus anyone hiring for ISO27001",
    "credentials: CISSP, CISM or ISO27001 lead auditor in the title or bio",
    "login: SSO via Okta, then M365. Who else runs that stack?",
    "MFA fatigue is the pain, password sprawl is the hook, CIOs are the persona",
    "Access token pricing changed, so reach every API-first company on our old plan",
    "password - CISOs at B2B SaaS\nphishing - Heads of Security Awareness",
    "Persona | Pain | Password\nCISO | breaches | rotation every 90 days",
    "password → passkey migration, FIDO2-ready, 500+ employees",
    "Password: 365-day rotation rules are gone in NIST 800-63B, tell compliance leads",
    "IT service desks: passwords, VPN, M365 licences. Score by ticket volume",
    "Identity teams replacing CyberArk after the password: vaulting contract ends FY26",
    "username enumeration bug, CVE-2024-12345: which of our prospects run that version?",
    "private key management (HSM, KMS): platform leads at fintechs with PCI-DSS 4.0 due",
    "Bearer of bad news sequence: tell admins their Windows-10 support ends",
  ];
  for (const text of ideas) test(text.slice(0, 60), () => expect(findSecrets(text)).toEqual([]));

  test("Gong and Loom passcodes, like Zoom's", () => {
    for (const text of [
      j("Recording: https://acme.app.gong.io/call?id=83719283719 passcode: ", "aB3xYz9"),
      j("https://us-1234.app.gong.io/e/c-share/?tkn=abc\nIntro call with Jo\nPasscode: ", "493021"),
      j("https://www.loom.com/share/", hex(32), " password: ", "Demo", "2026!"),
      j("Loom passcode: ", "aB3xYz9", ", watch the part about churn"),
      j("Gong call passcode is ", "493021"),
    ]) {
      expect([text, secretKinds(text)]).toEqual([text, []]);
    }
    expect(secretKinds(j("https://www.loom.com/share/", hex(32), "\nand the Salesforce passcode: ", "aB3xYz9"))).toEqual(["a password"]);
  });
});

describe("a wrong refusal is cheap", () => {
  const likely = `Lookalikes of our best customers.\nTheme: password: ${j("sword", "fish")}\nRoute to AEs`;
  const certain = `Lookalikes.\nkey ${j("sk-", "ant-", mixed(40))}`;

  test("a likely one: the line, the kind, never the value, and the command that goes on", () => {
    const f = factory(["acme"]);
    const error = message(() => createPlay(f, "acme", likely));
    expect(error).toStartWith("This idea looks like it holds a password on line 2, so nothing was saved.");
    expect(error).not.toContain("swordfish");
    expect(error).toContain("\nnext: gw idea acme - --not-a-secret");
    expect(listPlays(f)).toEqual([]);
    expect(createPlay(f, "acme", likely, { notASecret: true }).idea).toBe(likely);
  });

  test("a certain one: refused with the flag too, and no way on is offered", () => {
    const f = factory(["acme"]);
    for (const notASecret of [false, true]) {
      const error = message(() => createPlay(f, "acme", certain, { notASecret }));
      expect(error).toContain("holds an Anthropic API key on line 2, so nothing was saved.");
      expect(error).not.toContain("--not-a-secret");
    }
    expect(listPlays(f)).toEqual([]);
  });

  test("the flag on the command; the flags already typed are kept in the command that goes on, their values aren't", async () => {
    const f = factory(["acme"]);
    expect(await ideaError(f, ["acme", likely, "--id", "p-07", "--json"])).toContain('next: gw idea acme - --id "<the same id>" --json --not-a-secret');
    expect(await ideaError(f, ["acme", likely, "--id", "p-07", "--not-a-secret"])).toBe("");
    expect(listPlays(f).map((p) => p.idea)).toEqual([likely]);
  });

  test("at a terminal gw asks, and only a typed yes saves it", async () => {
    const f = factory(["acme"]);
    const ask = async (answer: string | null) => {
      const asked: string[] = [];
      const asker = { question: async (q: string) => (asked.push(q), answer), close: () => {} };
      const lines: string[] = [];
      const code = await atTerminal(() => ideaCommand(f, parseCommand("idea", ["acme", likely], () => new UsageError("sub")), { json: false, print: (l) => void lines.push(l), emit: () => {} }, { noRun: true, asker: () => asker }));
      return { code, asked: asked.join("\n"), out: lines.join("\n") };
    };
    for (const answer of ["", "no", null, "ok", "k", "sure", "yes, but"]) expect(await ask(answer)).toMatchObject({ code: 1, out: expect.stringContaining("Nothing was saved") });
    expect(listPlays(f)).toEqual([]);
    const yes = await ask("y");
    expect(yes.asked).toContain("[y/N]");
    expect(yes.asked + yes.out.split("Created")[0]).not.toContain("swordfish");
    expect(listPlays(f)).toHaveLength(1);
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
    // Git's own answer: the .greenware/ that is there covers the plays' too, and a line that lets a file in keeps nothing out.
    for (const line of missing.filter((l) => l !== "plays/*/*/.greenware/" && !l.startsWith("!"))) expect(check.detail).toContain(line);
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

describe("git is asked what it would commit", () => {
  const repo = (f: Factory) => Bun.spawnSync(["git", "init", "-q"], { cwd: f.root });
  const commits = (f: Factory, path: string) => Bun.spawnSync(["git", "check-ignore", "-q", path], { cwd: f.root }).exitCode !== 0;
  const write = (f: Factory, path: string, text: string) => (mkdirSync(join(f.root, path, ".."), { recursive: true }), writeFileSync(join(f.root, path), text));

  test("a line that lets a login back in: a failure in a git repository, and --fix wins it back at the end", () => {
    const f = factory(["acme"]);
    write(f, "clients/acme/.clay/session.json", "{}");
    write(f, ".gitignore", `${FACTORY_GITIGNORE}!clients/acme/.clay/\n!.env\n`);
    expect(missingIgnores(f.root)).toEqual([]); // every line is there
    expect(ignoreLinesCheck(f)!.ok).toBeNull(); // not in git yet: a note
    repo(f);
    expect(commits(f, "clients/acme/.clay/session.json")).toBe(true);
    expect(ignoreLinesCheck(f)).toMatchObject({ ok: false, detail: expect.stringContaining("missing or undone further down: .env, clients/*/.clay/"), fix: expect.stringMatching(/^gw doctor --fix/) });
    expect(ignoreLinesFixed(f.root)).toStartWith("✓ Added 2 lines to .gitignore: .env, clients/*/.clay/");
    for (const path of ["clients/acme/.clay/session.json", ".env"]) expect([path, commits(f, path)]).toEqual([path, false]);
    expect(readFileSync(join(f.root, ".gitignore"), "utf8")).toStartWith(`${FACTORY_GITIGNORE}!clients/acme/.clay/\n!.env\n`);
    expect(ignoreLinesCheck(f)).toBeNull();
  });

  test("a .gitignore further down: --fix can't help, so the file and line are named", () => {
    const f = factory(["acme"]);
    repo(f);
    write(f, "clients/acme/.gitignore", "# ours\n!.clay/\n");
    write(f, "clients/acme/.clay/session.json", "{}");
    expect(commits(f, "clients/acme/.clay/session.json")).toBe(true);
    const check = ignoreLinesCheck(f)!;
    expect(check).toMatchObject({ ok: false, detail: expect.stringContaining("delete line 2 of clients/acme/.gitignore (!.clay/), which lets git commit clients/acme/.clay") });
    expect(check.fix).toBe("delete line 2 of clients/acme/.gitignore (!.clay/), then run gw doctor again");
    const before = readFileSync(join(f.root, ".gitignore"), "utf8");
    expect(ignoreLinesFixed(f.root)).toStartWith("✗ .gitignore: delete line 2 of clients/acme/.gitignore");
    expect(readFileSync(join(f.root, ".gitignore"), "utf8")).toBe(before);
  });

  test("a .gitignore that is a link: git doesn't read it, and --fix never writes through it", () => {
    const f = factory(["acme"]);
    repo(f);
    const shared = join(tmp(), "shared-ignores");
    writeFileSync(shared, "node_modules/\n");
    rmSync(join(f.root, ".gitignore"));
    symlinkSync(shared, join(f.root, ".gitignore"));
    const check = ignoreLinesCheck(f)!;
    expect(check).toMatchObject({ ok: false, detail: expect.stringContaining(".gitignore is a link") });
    expect(() => ignoreLinesFixed(f.root)).toThrow("is a link, and git doesn't read a .gitignore through one");
    expect(readFileSync(shared, "utf8")).toBe("node_modules/\n");
    // The command it prints makes it a file, and then --fix does the rest.
    expect(Bun.spawnSync(["bash", "-c", check.fix!], { cwd: f.root }).exitCode).toBe(0);
    expect(ignoreLinesFixed(f.root)).toStartWith("✓ Added ");
    expect(ignoreLinesCheck(f)).toBeNull();
    expect(readFileSync(shared, "utf8")).toBe("node_modules/\n");
  });

  test("odd spaces: a space in front makes it another pattern, one behind doesn't", () => {
    const f = factory(["acme"]);
    repo(f);
    write(f, ".gitignore", FACTORY_GITIGNORE.replace("clients/*/.clay/\n", " clients/*/.clay/\n").replace("clients/*/.clay*/\n", "\u00a0clients/*/.clay*/\n").replace("clients/*/gold/\n", "clients/*/gold/  \n"));
    expect(commits(f, "clients/acme/.clay/session.json")).toBe(true);
    const { detail } = ignoreLinesCheck(f)!;
    expect(detail).toContain("clients/*/.clay/");
    expect(detail).not.toContain("gold");
    ignoreLinesFixed(f.root);
    expect(commits(f, "clients/acme/.clay/session.json")).toBe(false);
  });

  test("a login git already has: ignoring it isn't enough, and the command that takes it out", () => {
    const f = factory(["acme"]);
    repo(f);
    write(f, "clients/acme/.clay/session.json", "{}");
    Bun.spawnSync(["git", "add", "-f", "clients/acme/.clay/session.json"], { cwd: f.root });
    expect(ignoreLinesCheck(f)).toMatchObject({ ok: false, detail: expect.stringContaining("git already has a file of a login or secret"), fix: expect.stringContaining("rm -r --cached -- clients/acme/.clay") });
  });

  test("a login folder with a name of its own: refused by gw client add, found by gw doctor", () => {
    const f = factory(["acme"]);
    for (const clayConfigHome of ["login", ".", join(f.root, "logins")]) {
      const error = message(() => addClient(f, { id: "globex", domain: "globex.com", clayConfigHome }));
      expect(error).toContain("where git would commit it");
      expect(error).toEndWith("\nnext: gw client add globex --domain globex.com --clay-config-home .clay-login");
      expect(existsSync(join(f.root, "clients/globex"))).toBe(false);
    }
    for (const [i, clayConfigHome] of [".clay-login", "clay-login", tmp(), "~/logins/x"].entries()) addClient(f, { id: `ok-${i}`, clayConfigHome });
    repo(f);
    expect(ignoreLinesCheck(f)).toBeNull();
    // Set by hand, or by an older gw.
    const yaml = join(f.root, "clients/acme/client.yaml");
    const text = readFileSync(yaml, "utf8");
    writeFileSync(yaml, text.replace(/clayConfigHome: .*/, "clayConfigHome: login"));
    expect(ignoreLinesCheck(f)).toMatchObject({ ok: false, detail: expect.stringContaining("clients/acme/login/") });
    expect(ignoreLinesFixed(f.root)).toBe("✓ Added 1 line to .gitignore: clients/acme/login/");
    expect(commits(f, "clients/acme/login/session.json")).toBe(false);
    writeFileSync(yaml, text.replace(/clayConfigHome: .*/, "clayConfigHome: ."));
    expect(ignoreLinesCheck(f)!.fix).toContain("clients/acme/client.yaml keeps the client's Clay login among its other files");
    expect(ignoreLinesFixed(f.root)).toStartWith("✗ ");
    expect(commits(f, "clients/acme/CLAUDE.md")).toBe(true); // nothing else was hidden
  });

  test("the factory by any path: a link to it, a backslash in its name, and one that isn't there yet", () => {
    for (const name of ["fac", "fac\\1"]) {
      const real = join(tmp(), name);
      const link = join(tmp(), "link");
      const f = initFactory(real, { runner: "scripted", clay: "twin" });
      symlinkSync(real, link);
      // Opened by one path, with the login folder given by the other: git commits it all the same.
      for (const [root, other] of [[real, link], [link, real]] as const) {
        const add = (clayConfigHome: string) => message(() => addClient({ ...f, root }, { id: "globex", clayConfigHome }));
        for (const home of [join(other, "logins"), join(root, "logins"), other]) expect([root, home, add(home)]).toEqual([root, home, expect.stringContaining("where git would commit it")]);
        const client = (clayConfigHome: string) => ClientConfig.parse({ schema: "greenware.client/v1", id: "acme", name: "Acme", clayConfigHome });
        expect(loginFolder({ ...f, root }, client(join(other, "clients/acme/.clay")))).toBe("clients/acme/.clay");
        expect(loginFolder({ ...f, root }, client(join(real, "..", "elsewhere")))).toBeNull();
      }
    }
    const f = { ...factory(), root: join(tmp(), "not-yet") };
    const at = (clayConfigHome: string) => loginFolder(f, ClientConfig.parse({ schema: "greenware.client/v1", id: "acme", name: "Acme", clayConfigHome }));
    expect([at(".clay"), at(join(f.root, "logins")), at(join(f.root, "..", "logins"))]).toEqual(["clients/acme/.clay", "logins", null]);
  });

  test("the folder an export is written in", () => {
    const f = factory(["acme"]);
    repo(f);
    expect(commits(f, "plays/acme/la-01/.table-export-Ab12/runs.csv")).toBe(false);
  });
});
