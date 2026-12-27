import catalog from "./action-catalog.json" with { type: "json" };

/**
 * Whether a Clay action stays inside Clay (it reads, looks up, computes, or writes Clay's own Audiences) or can reach
 * outside it (sends a message, writes a CRM, a sheet, a sequencer, calls a URL). Tests run steps for real, and a sent
 * message can't be unsent, so an action is inside only when it is proven inside (ORCHID-752).
 *
 * Neither thing Clay tells us is reliable alone. Its type label calls activecampaign-create-object "Enrich Data"; a
 * name can hide its write (reply, forward, append) or name one it doesn't do (generate-email-permutations). So:
 *   - any label but exactly ["Enrich Data"] → outside, unless REVIEWED_INSIDE lists the action
 *   - "Enrich Data" with a write word in its key → outside, unless REVIEWED_INSIDE lists it
 *   - "Enrich Data" with no write word → inside, unless REVIEWED_OUTSIDE lists it
 *   - an HTTP action, an action the recorded catalog doesn't have, or one with no label → outside
 * action-catalog.json is Clay's public list, rebuilt with scripts/record-clay-actions.ts; test/action-reach.test.ts
 * fails until a person has read every action a new recording adds.
 */
export type Reach = "inside" | "outside";
export interface ActionReach {
  reach: Reach;
  why: string;
}

const AUDIENCES = "b1ab3d5d-b0db-4b30-9251-3f32d8b103c1";
const CLAY_UTILITIES = "4299091f-3cd3-4d68-b198-0143575f471d";
const GONG = "48aa0220-fa5b-43d8-a1a3-ffcbebfb713a";

/** An action key that names a write, a send or a run. Whole words only: `email` and `campaign` are what most finds look for. */
export const WRITE_WORDS = /(?:^|-)(?:add|append|approve|archive|assign|autofill|block|blocklist|book|buy|call|cancel|charge|convert|create|customize|delete|dial|dispatch|enroll|execute|export|finish|forward|generate|import|insert|invite|launch|log|message|move|notify|pause|pay|post-(?:to|message|comment|update)|publish|push|register|remove|reply|request|resume|run|runner|schedule|send|set|share|sms|start|stop|submit|subscribe|sync|tag|task|transfer|trigger|undelete|unenroll|unsubscribe|update|upload|upsert|webhook|write)(?:-|$)/;

const HTTP = /(?:^|-)http(?:-|$)/;

/** Actions whose label or name says write but that a person has read as staying inside Clay, by package and key, with why. */
export const REVIEWED_INSIDE: Readonly<Record<string, string>> = {
  // Labelled "Send Data" or "Add Data".
  [`${AUDIENCES}/upsert-audiences-record`]: "writes a record in Clay's own Audiences",
  [`${AUDIENCES}/update-audiences-record`]: "writes a record in Clay's own Audiences",
  [`${AUDIENCES}/upsert-audiences-activity`]: "writes an activity in Clay's own Audiences",
  "e4f59f92-dfce-4fbf-8764-2601bf1e144f/emailbison-find-lead": "a lookup: finds a lead and returns it",
  "70cda03a-a576-4a6c-b3b3-55e241f828b5/instantly-v2-find-leads": "a lookup: finds leads and returns them",
  "b616dc1d-5d8c-4ae9-86dd-7407d1169a0e/google-docs-find-document-v2": "a lookup: finds a document and returns it",
  "33e29508-31ff-481e-ab3f-8830bab872d7/reddit-get-link-comments": "a read: returns a public post's comments",
  "cdf813ec-799c-4406-8b99-43436479fbf9/sendoso-get-recommendations": "a read: returns gift suggestions and sends none",
  // Labelled "Enrich Data", with a write word in the key.
  [`${CLAY_UTILITIES}/generate-email-permutations`]: "a pure read: lists possible addresses for a name and domain, and mails none",
  "6c973999-fb78-4a5a-8d99-d2fee5b73878/remove-whitespace-from-text": "a pure read: returns the text it was given, trimmed",
  "7dd89384-6b2e-4496-a5bb-c4149d7d4277/autobound-generate-content": "returns written text to the workflow and sends none",
  "742dbb83-86c1-47dc-b81c-49e1b5bf3880/leadiq-generate-value-proposition": "returns written text to the workflow and sends none",
  [`${GONG}/gong-get-call-details`]: "a read: `call` is the recorded call it returns",
  [`${GONG}/gong-get-call-transcript`]: "a read: `call` is the recorded call it returns",
  "ad4e574c-b683-4a49-a602-743f8a47752c/versium-online-audience-append-v2": "an enrichment: `append` is Versium's word for returning matched contact data",
  "ebf884ca-565c-450f-a612-032deaee6d9c/zenrows-run-scrape": "a read: fetches a web page and returns its content",
};

/** "Enrich Data" actions with no write word that a person could not read as staying inside Clay, with why. */
export const REVIEWED_OUTSIDE: Readonly<Record<string, string>> = {
  "6626f86e-dd0d-4d45-8992-0ce58bb5745f/ads-smart-match": "matches people for an ad platform, and nothing says it keeps them in Clay",
};

/**
 * The twin's made-up actions (fixtures/twin/default/catalog.json), under a package id Clay never issues (its ids are
 * UUIDs). use-ai is not here: like the real one, only its own settings can prove it (golive.ts nodeFacts).
 */
const TWIN_PACKAGE = "pkg_clay";
const TWIN_INSIDE: ReadonlySet<string> = new Set(["find-similar-companies", "enrich-company", "find-people", "lookup-audiences-record", "lookup-in-audiences", "upsert-audiences-record"]);

/** Use AI: Clay's action list leaves it out, so it is known by the package id Clay's CLI help gives it. */
const USE_AI_PACKAGES: ReadonlySet<string> = new Set(["67ba01e9-1898-4e7d-afe7-7ebe24819a57", TWIN_PACKAGE]);
export const isUseAi = (packageId: string, actionKey: string) => actionKey === "use-ai" && USE_AI_PACKAGES.has(packageId);

/** Whether an action writes a record in Clay's own Audiences, by package too: an ad platform's "audience" is another thing. */
export const writesAudiences = (packageId: string, actionKey: string) => (packageId === AUDIENCES || packageId === TWIN_PACKAGE) && /^(?:upsert|update)-audiences-(?:record|activity)$/.test(actionKey);

const LABELS: ReadonlyMap<string, readonly string[]> = new Map(catalog.actions.map((a) => [`${a.package}/${a.key}`, a.labels as string[]]));

const PACKAGES: ReadonlyMap<string, string[]> = catalog.actions.reduce((all, a) => all.set(a.key, [...(all.get(a.key) ?? []), a.package]), new Map<string, string[]>());
/** The packages that have an action, for a place where Clay shows only its key: a tool of a saved Claygent. Empty when nobody knows it. Only simulated Clay (`twin`) has the made-up ones. */
export const packagesWith = (actionKey: string, twin = false): readonly string[] => PACKAGES.get(actionKey) ?? (twin && TWIN_INSIDE.has(actionKey) ? [TWIN_PACKAGE] : []);

/** Whether a text names a Clay action that is known to send or write outside Clay, by its key alone: `hubspot-create-object`, or an HTTP action with a method that writes. */
export function namesSend(text: string): boolean {
  const said = text.toLowerCase().replaceAll("_", "-");
  if (/(?:^|[^a-z0-9])http(?![a-z0-9])/.test(said) && /\b(?:post|put|patch|delete)\b/.test(said)) return true;
  return (said.match(/[a-z0-9]+(?:-[a-z0-9]+)+/g) ?? []).some((key) => {
    const of = HTTP.test(key) ? [] : catalog.actions.filter((a) => a.key === key && a.labels.length);
    return of.length > 0 && of.every((a) => actionReach(a.package, a.key).reach === "outside");
  });
}

const inside = (why: string): ActionReach => ({ reach: "inside", why });
const outside = (why: string): ActionReach => ({ reach: "outside", why });

/**
 * Actions outside Clay that only tell the client's own team something: a message in their Slack or Teams. A record in a
 * CRM isn't one: it can be a campaign's member or start a sequence. By package and key, each read by a person: an action that
 * isn't here counts as one that can reach somebody (list-use.ts).
 */
const TEAM_NOTES: Readonly<Record<string, readonly string[]>> = {
  "ad402586-6ea0-418c-8f42-3eae964728e9": ["send-message-to-channel-botname", "slack-send-for-approval-to-channel", "slack-send-message-to-dm"],
  "e0c0107d-488e-47a6-bdc6-205768e50ae1": ["microsoft-teams-send-message-to-channel"],
  [TWIN_PACKAGE]: ["send-message-to-channel-botname", "slack-send-message-to-dm"],
};
export const teamNote = (packageId: string, actionKey: string): boolean => Object.hasOwn(TEAM_NOTES, packageId) && TEAM_NOTES[packageId]!.includes(actionKey);

/** Whether an action, by the package id and key a tool step holds, stays inside Clay, and why in plain words. */
export function actionReach(packageId: string, actionKey: string): ActionReach {
  if (HTTP.test(actionKey)) return outside("it calls a web address, and Greenware can't tell what that does");
  if (isUseAi(packageId, actionKey)) return outside("it is an AI step whose settings Greenware hasn't read");
  if (packageId === TWIN_PACKAGE && TWIN_INSIDE.has(actionKey)) return inside("a made-up action of the Clay twin that only reads or writes Clay's own data");
  const id = `${packageId}/${actionKey}`;
  const labels = LABELS.get(id);
  if (!labels) return outside("it isn't in the list of Clay actions Greenware has reviewed");
  if (!labels.length) return outside("Clay gives it no type, so nothing says it only reads");
  if (Object.hasOwn(REVIEWED_INSIDE, id)) return inside(REVIEWED_INSIDE[id]!);
  if (Object.hasOwn(REVIEWED_OUTSIDE, id)) return outside(REVIEWED_OUTSIDE[id]!);
  if (labels.length !== 1 || labels[0] !== "Enrich Data") return outside(`Clay labels it "${labels.join('" and "')}"`);
  const word = WRITE_WORDS.exec(actionKey)?.[0].replace(/^-|-$/g, "");
  if (word) return outside(`its name says it can write or send ("${word}"), though Clay labels it "Enrich Data"`);
  return inside('Clay labels it "Enrich Data" and its name says no write');
}
