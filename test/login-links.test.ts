import { expect, test } from "bun:test";
import { loginLinkErrors } from "../src/core/login-links.ts";
import { type OwedSetting, SETTINGS_NODE, settingsCode } from "../src/core/open-settings.ts";

/** ORCHID-782: a record's link on login.salesforce.com opens a sign-in page, so Build may not leave one. */

const LOGIN = "https://login.salesforce.com";
const code = (id: string, body: string, properties: Record<string, unknown> = {}) => ({ id, name: id, nodeType: "code", code: `def handler(context):\n${body.split("\n").map((l) => `    ${l}`).join("\n")}\n`, inputSchema: { type: "object", properties } });
const pin = (from: string, path: string) => ({ type: "string", sourceNodeId: from, sourcePath: path });
const tool = (id: string, text: string, properties: Record<string, unknown> = {}) => ({ id, name: id, nodeType: "tool", inputSchema: { type: "object", properties }, tools: [{ actionKey: "slack-send-message", inputMappingConfig: { text: { type: "reference", expression: text } } }] });
const errors = (...nodes: object[]) => loginLinkErrors({ nodes });
const X = 'x = context.get_input("crm")\nid = context.get_input("id")\n';

test("a record's link on the sign-in address is refused however the code falls back to it", () => {
  for (const body of [
    `base = x or "${LOGIN}"\nreturn {"link": base + "/" + id}`,
    `base = x or '${LOGIN}/'\nreturn {"link": f"{base.rstrip('/')}/{id}"}`,
    `base = x if x else "https://test.salesforce.com"\nreturn {"link": f"{base}/lightning/r/Account/{id}/view"}`,
    `base = context.get_input("crm", "${LOGIN}")\nlink = "{}/{}".format(base, id)\nreturn {"link": link}`,
    `if not x:\n    x = "${LOGIN}"\nreturn {"link": "%s/%s" % (x, id)}`,
    `return {"link": (x or "${LOGIN}").rstrip("/") + "/" + id}`,
    `return {"link": "/".join([x or "${LOGIN}", id])}`,
    `return {"link": "${LOGIN}/" + id}`,
    `return {"link": f"${LOGIN}/{id}"}`,
    `return {"link": f"{x or '${LOGIN}'}/{id}"}`,
    // Given another value that is no answer of anything, or an answer before it falls back.
    `base = x or "${LOGIN}"\nbase = base.rstrip("/")\nreturn {"link": base + "/" + id}`,
    `base = context.get_input("r")["instance_url"]\nif not base:\n    base = "${LOGIN}"\nreturn {"link": base + "/" + id}`,
    // Another value it may not get, and one it gets only after the link is made.
    `base = "${LOGIN}"\nrow = context.get_input("row")\nif row.get("crm_url"):\n    base = row["crm_url"]\nreturn {"link": base + "/" + id}`,
    `base = "${LOGIN}"\nrow = context.get_input("row")\ntry:\n    base = row["crm_url"]\nexcept KeyError:\n    pass\nreturn {"link": base + "/" + id}`,
    `base = "${LOGIN}"\nlink = base + "/" + id\nbase = context.get_input("row")["next"]\nreturn {"link": link, "next": base}`,
    `base = "${LOGIN}"\ntoken = base + "/services/oauth2/token"\nlink = f"{base}/{id}"\nbase = context.get_input("r")["instance_url"]\nreturn {"link": link, "token": token}`,
    `base = x or "${LOGIN}"\nr = context.get_input("signed_in")\nif r:\n    base = r.get("instance_url")\nreturn {"link": f"{base}/{id}"}`,
    `BASE = "${LOGIN}"\nbase = x or BASE\nreturn {\n    "text": "New lead",\n    "link": base + "/" + id,\n}`,
  ]) expect([body, ...errors(code("Build links", X + body))]).toEqual([body, expect.stringMatching(/^"Build links" makes a record's link on Salesforce's sign-in address.*https:\/\/<company>\.my\.salesforce\.com .*send the record's ID with no link/)]);
});

test("the address is followed through the steps that pass it on to the one that makes the link", () => {
  const base = code("Settings", `${X}base = x or "${LOGIN}"\nreturn {"crm_base": base, "id": id}`);
  const again = code("Clean", 'b = context.get_input("b")\nreturn {"url": b.strip()}', { b: pin("Settings", "$.crm_base") });
  const send = tool("Tell the rep", "New lead: {{url}}/{{id}}", { url: pin("Clean", "$.url"), id: pin("Settings", "$.id") });
  expect(errors(base)).toEqual([]);
  expect(errors(send, again, base)).toEqual([expect.stringContaining('"Tell the rep" makes a record\'s link')]);
  expect(errors(send, again, base)[0]).toContain('which "Settings" gives it');
  expect(errors(base, code("Link", 'return {"link": context.get_input("b") + "/" + context.get_input("id")}', { b: pin("Settings", "$.crm_base") }))[0]).toContain('"Link" makes');
  expect(errors(tool("Write it", `${LOGIN}/{{id}}`))[0]).toContain('"Write it" makes');

  // The setting's own value, as a person typed it before Build.
  const setting: OwedSetting = { key: "crm", name: "crm_url", what: "The CRM's address", where: "Setup", kind: "url", required: true, value: LOGIN, by: null, at: null };
  const held = (value: string) => errors({ id: "s", name: SETTINGS_NODE, nodeType: "code", code: settingsCode([{ ...setting, value }]) }, tool("Tell", "{{base}}/{{id}}", { base: pin("s", "$.crm_url") }));
  expect(held(LOGIN)[0]).toContain(`which "${SETTINGS_NODE}" gives it`);
  expect(held("https://acme.my.salesforce.com")).toEqual([]);
});

test("what isn't surely a record's link on that address passes", () => {
  for (const body of [
    'base = x or ""\nreturn {"link": base + "/" + id if base else ""}',
    `# never ${LOGIN}/ + id\nreturn {"link": x + "/" + id}`,
    `if x == "${LOGIN}":\n    x = ""\nreturn {"link": x + "/" + id}`,
    `if x.startswith("${LOGIN}"):\n    return {"held": "sign-in address"}\nbase = x\nreturn {"link": base + "/" + id}`,
    `if x in ("${LOGIN}", "https://test.salesforce.com"):\n    return {"link": ""}\nreturn {"link": x + "/" + id}`,
    `LOGIN = "${LOGIN}"\nbase = x\nif base == LOGIN:\n    return {"link": ""}\nreturn {"link": base + "/" + id}`,
    `return {"text": "Sign in at ${LOGIN} first, then open " + id}`,
    `login = "${LOGIN}"\nreturn {"text": f"Sign in at {login}. The lead is {id}."}`,
    `base = "${LOGIN}"\nreturn {"token_url": base + "/services/oauth2/token"}`,
    `return {"token_url": f"{x or '${LOGIN}'}/services/oauth2/token"}`,
    `return {"sso": f"${LOGIN}/saml/{id}"}`,
    `return {"install": f"${LOGIN}/packaging/installPackage.apexp?p0={id}"}`,
    // Signs in there first, and only then takes the org's own address from the answer.
    `base = "${LOGIN}"\nr = post(base + "/services/oauth2/token")\nbase = r["instance_url"]\nreturn {"link": base + "/" + id}`,
    `base = x or "${LOGIN}"\nr = post(f"{base}/services/oauth2/token")\nif r:\n    base = r.get("instance_url")\nreturn {"link": f"{base}/{id}"}`,
    `base = "${LOGIN}"\nbase = post(base.rstrip("/") + "/" + "services/oauth2/token")["instance_url"]\nreturn {"link": base + "/" + id}`,
    `base = "${LOGIN}"\nr = post(urljoin(base, "/services/oauth2/token"))\nbase = r["instance_url"]\nreturn {"link": base + "/" + id}`,
    `other = "${LOGIN}"\nreturn {"link": x + "/" + id}`,
    `return {"text": """never closed ${LOGIN}/`,
  ]) expect([body, ...errors(code("Links", X + body))]).toEqual([body]);
  const base = code("Settings", `base = context.get_input("x") or "${LOGIN}"\nreturn {"crm_base": base}`);
  const send = tool("Tell", "{{url}}/{{id}}", { url: pin("Settings", "$.crm_base") });
  expect(errors(base, send)).toHaveLength(1);
  // A branch that asks for the address keeps it from the message.
  expect(errors(base, { id: "c", name: "Real address?", nodeType: "conditional", rules: [{ value: LOGIN }] }, send)).toEqual([]);
  expect(errors(base, tool("Tell", "Sign in at {{url}}, then open {{id}}", { url: pin("Settings", "$.crm_base") }))).toEqual([]);
  expect(errors(tool("Token", `${LOGIN}/services/oauth2/token?u={{id}}`))).toEqual([]);
});
