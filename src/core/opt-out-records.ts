import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { packagesWith, writesAudiences } from "../clay/action-reach.ts";
import { rowAudienceIds } from "./audience-recipes.ts";
import { clayText } from "./client-text.ts";
import { clientDir, type Factory } from "./factory.ts";
import { fieldMapIn, isMapped } from "./fields.ts";
import { type GoLiveEdit, goLiveTriggers, nodeFacts, nodeReach, withValueAt } from "./golive.ts";
import { buildsFunction } from "./pipeline.ts";
import { playDir, type PlayRef } from "./play.ts";
import type { OptOutUse, PlayState, SnapshotRecord } from "./schemas.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { shownSnapshot } from "./snapshot.ts";
import { primitiveNodes } from "./standard-constraints.ts";
import { audienceTable, section, SUPPRESSION_REF } from "./validate.ts";
import { readWorkspaceFacts } from "./workspace.ts";

/**
 * An opt-out belongs to the person, and a person can be on two records (ORCHID-792). The recipe that reads them all is
 * knowledge/synthesis/08-opt-outs.md. Greenware doesn't prove that a play follows it: nobody has seen what Clay's
 * lookup returns on a real run, so no gate says that every record is checked.
 *
 * What both gates do say is which opt-out field or list the play reads, for a person to look at, and that a second
 * record isn't confirmed. The field is taken only from what a step or trigger is given, never from a name, a
 * description or a prompt's own words, and at Gate B from what goes live. The line never stops a play.
 */

type Raw = Record<string, unknown>;
type Read = (args: string[]) => { exitCode: number; json?: unknown };
const isRecord = (v: unknown): v is Raw => v !== null && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const idOf = (n: Raw) => str(n.id) || str(n.nodeId);

/** Every object in a value, itself included. */
function* objects(v: unknown): Generator<Raw> {
  if (isRecord(v)) yield v;
  if (v !== null && typeof v === "object") for (const x of Object.values(v)) yield* objects(x);
}
const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : v !== null && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
/** The names in a path: `$.result.records[0].fields.audf_x` and `$["Email Opt-Out"]` alike. */
const segments = (path: string): string[] => path.split(/[.[\]"']/).map((x) => x.trim()).filter((x) => x && x !== "$");
/** The fields a filter compares. */
const filtered = (filter: unknown): string[] => [...objects(filter)].flatMap((x) => list(x.dataPath).map(String));

// ---------- What a draft reads ----------

const properties = (n: Raw): Raw => (isRecord(n.inputSchema) && isRecord(n.inputSchema.properties) ? n.inputSchema.properties : {});
const toolsOf = (n: Raw): Raw[] => list(n.tools).filter(isRecord);
const inputsOf = (t: Raw): Raw => (isRecord(t.inputMappingConfig) ? t.inputMappingConfig : {});
/** Every saved audience a value names, whole or inside a query: for a filter, a rule or a lookup, where the text is what Clay goes by. */
const audienceIds = (v: unknown): string[] => strings(v).flatMap((x) => x.match(/(?<![A-Za-z0-9_])(?:audseg|seg)_[A-Za-z0-9_]+/g) ?? []);
/** A value without what only people read: every text called a name or a description, however deep. */
const settings = (v: unknown): unknown => (Array.isArray(v) ? v.map(settings)
  : isRecord(v) ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !(typeof x === "string" && /^(?:name|description)$/.test(k))).map(([k, x]) => [k, settings(x)])) : v);
/** The saved audiences a value is set to. One inside a longer text isn't: a mention in a prompt or a note shows nobody who is in it. */
const audiencesSet = (v: unknown): string[] => strings(settings(v)).filter((x) => /^(?:audseg|seg)_[A-Za-z0-9_]+$/.test(x));

const uncommented = (code: string) => code.replace(/("""|''')[\s\S]*?\1/g, "").replace(/^((?:[^"'#\n]|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')*)#.*$/gm, "$1");
/** What a code step looks up by name: `row["x"]` and `.get("x")`, but not `out["x"] = …`. */
const codeReads = (code: string) => [...code.matchAll(/(?:(?<=[\w\])])\[|\.get(?:_input)?\()\s*(["'])([^"'\n]+)\1(?!\s*\]\s*=(?!=))/g)].map((m) => m[2]!);
/** The opt-out fields set in the recipe's judging step. */
const recipeFields = (code: string) => {
  const set = [...code.matchAll(/^OPT_OUT_FIELDS\s*=\s*(\[.*)$/gm)];
  return set.length === 1 ? [...set[0]![1]!.matchAll(/\[\s*(["'])([\w-]+)\1\s*,/g)].map((m) => m[2]!) : [];
};
/** The name of an email list in the code Greenware generated for it (suppression.ts). A list of domains is no opt-out. */
const emailList = (code: string) => /^# \[GREENWARE\] suppress: ([a-z0-9-]+) · \d+ emails from .*\n(?:#.*\n)*SUPPRESSED = frozenset\(/m.exec(code)?.[1];

interface Reads {
  /** Every name a step or trigger takes a value by. Most are no opt-out field. */
  names: string[];
  /** Fields a step says are opt-outs. */
  said: string[];
  /** Saved audiences a step or trigger is set to. */
  audiences: string[];
  lists: string[];
}

function draftReads(nodes: readonly Raw[], triggers: readonly Raw[]): Reads {
  const out: Reads = { names: triggers.flatMap(filtered), said: [], audiences: triggers.flatMap(audiencesSet), lists: [] };
  const byId = new Map(nodes.map((n) => [idOf(n), n]));
  /** Whether a step hands on a record's own fields. Any other step's output only has names that look like one. */
  const holdsRecord = (id: unknown) => {
    const source = byId.get(str(id));
    return !source || source.nodeType === "trigger" || (source.nodeType === "tool" && toolsOf(source).some((t) => /audiences/.test(str(t.actionKey))));
  };
  for (const n of nodes) {
    if (n.nodeType === "trigger") continue;
    const props = properties(n);
    const pinned = new Set(Object.entries(props).flatMap(([name, v]) => (isRecord(v) && v.sourceNodeId ? [name] : [])));
    /** A path that starts at one of the step's own inputs: a pinned one is read where it is pinned to. */
    const own = ([first, ...more]: string[]) => (first === undefined ? [] : !pinned.has(first) ? [first, ...more] : holdsRecord((props[first] as Raw).sourceNodeId) ? more : []);
    const { code, outputSchema: _, name: __, description: ___, ...body } = n;
    for (const x of objects(body)) if (x.sourceNodeId && holdsRecord(x.sourceNodeId)) out.names.push(...segments(str(x.sourcePath ?? x.path)));
    out.names.push(...Object.keys(props).filter((name) => !pinned.has(name)));
    for (const text of strings(body)) for (const m of text.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) out.names.push(...own(segments(m[1]!)));
    for (const x of objects(n.rulesConditionalConfig)) {
      out.names.push(...own(list(x.dataPath).map(String)));
      out.audiences.push(...audienceIds(x.condition));
    }
    for (const t of toolsOf(n)) {
      if (writesAudiences(str(t.actionPackageId), str(t.actionKey))) continue; // it sets the field
      const given = inputsOf(t);
      const looksUp = /audiences/.test(str(t.actionKey));
      out.audiences.push(...(looksUp ? audienceIds(settings(given)) : audiencesSet(given)));
      if (looksUp) out.names.push(...Object.keys(given).flatMap((k) => k.split("|").slice(1)), ...filtered(given));
    }
    for (const raw of new Set([code, isRecord(n.nodeConfig) ? n.nodeConfig.code : undefined].map(str))) {
      const list = emailList(raw);
      if (list) out.lists.push(list);
      const plain = uncommented(raw);
      out.names.push(...codeReads(plain).flatMap((x) => own([x])));
      out.said.push(...recipeFields(plain));
    }
  }
  return out;
}

// ---------- Which of it is an opt-out ----------

const OPT_OUT = /opt(?:ed|ing)?\W*out|unsubscrib|do\W*not\W*(?:contact|e-?mail|call|market)|\bdnc\b/i;
/** `_` is part of a word to a regex, and most of an id. */
const optsOut = (text: string) => OPT_OUT.test(text.replaceAll("_", " "));

type Field = { id: string; name: string; dataType: string };

/** The opt-out fields and lists among what is read. `people` is the workspace's own list of fields on people, null when it can't be read. */
function optOutUse(reads: Pick<Reads, "names" | "said" | "lists">, people: readonly Field[] | null, dir: string): OptOutUse {
  const names = new Set(reads.names);
  const mapped = fieldMapIn(dir).map.do_not_contact;
  const own = isMapped(mapped) && mapped.entityType === "people" ? mapped : null;
  const known = people?.filter((x) => (names.has(x.id) || names.has(x.name)) && (x.id === own?.id || optsOut(x.id) || optsOut(x.name))) ?? [];
  // An id of the shape Clay gives a client's own fields, that Clay doesn't list.
  const meant = [...names].filter((x) => x === own?.id || (/^audf_/.test(x) && optsOut(x)));
  const ids = [...new Set([...reads.said, ...known.map((x) => x.id), ...meant])];
  return {
    fields: ids.map((id) => {
      const field = people?.find((x) => x.id === id);
      const name = field?.name ?? (own?.id === id ? own.name : undefined);
      return { id, ...(name ? { name: clayText(name) } : {}), ...(!people ? { problem: "unread" as const } : !field ? { problem: "missing" as const } : field.dataType !== "boolean" ? { problem: "type" as const } : {}) };
    }),
    lists: [...new Set(reads.lists)],
  };
}

/** What Build signs into snapshot.json about opt-outs: what the draft it just read uses, and what goes live once golive.md is applied. `names`: each plan trigger's draft id. */
export function builtOptOuts(f: Factory, play: PlayRef, draft: { graph: unknown; rawTriggers: Record<string, Raw> }, edits: readonly GoLiveEdit[], names: ReadonlyMap<string, string>, read: Read): Pick<SnapshotRecord, "optOuts" | "unusedSuppressions"> {
  const dir = playDir(f, play);
  const nodes = (isRecord(draft.graph) ? list(draft.graph.nodes) : []).filter(isRecord);
  // A workspace without Audiences has no fields on people to ask for.
  const r = readWorkspaceFacts(join(clientDir(f, play.client), "workspace.json"))?.audiencesAvailable === false ? null : read(["audiences", "fields", "list", "--entity-type", "people"]);
  const data = r?.exitCode === 0 && isRecord(r.json) && Array.isArray(r.json.data) ? r.json.data.filter(isRecord) : null;
  const people = data?.map((x) => ({ id: str(x.id), name: str(x.name), dataType: str(x.dataType) })) ?? null;
  const saved = new Map<string, unknown>();
  const filterOf = (id: string) => {
    if (!saved.has(id)) {
      const a = read(["audiences", "get", id]);
      saved.set(id, a.exitCode === 0 && isRecord(a.json) ? a.json.filter : null);
    }
    return saved.get(id);
  };
  const used = (of: readonly Raw[], triggers: readonly Raw[]) => {
    const reads = draftReads(of, triggers);
    // An audience can leave out the members of another.
    const audiences = new Set(reads.audiences);
    for (const id of audiences) for (const x of audienceIds(filterOf(id))) audiences.add(x);
    return { audiences, use: optOutUse({ ...reads, names: [...reads.names, ...[...audiences].flatMap((id) => filtered(filterOf(id)))] }, people, dir) };
  };
  const tested = used(nodes, Object.values(draft.rawTriggers));
  const live = !edits.length ? tested : used(
    nodes.map((n) => edits.reduce<Raw>((body, e) => {
      if (e.target.kind !== "node" || e.target.name !== n.name) return body;
      try {
        return withValueAt(body, e.path, e.to) as Raw;
      } catch {
        return body; // nothing there to set: Build and Publish both refuse such an edit
      }
    }, n)),
    goLiveTriggers({ triggerSettings: draft.rawTriggers } as SnapshotRecord, [...edits], names).map((t) => t.settings),
  );
  const planText = existsSync(join(dir, "plan.md")) ? readFileSync(join(dir, "plan.md"), "utf8") : "";
  const cuts = (loadPrereqs(dir)?.audiences ?? []).filter((a) => a.role !== "suppression").flatMap((a) => audienceIds(a.filter));
  const unused = unusedSuppressions(planText, loadSetup(f, play)?.audiences ?? {}, new Set([...live.audiences, ...cuts]));
  return { optOuts: { tested: tested.use, live: live.use }, ...(unused.length ? { unusedSuppressions: unused } : {}) };
}

// ---------- What a plan says ----------

/** What a step of a plan is, when it opens with one of the types the Plan prompt asks for. */
const STEP = /^(trigger|code|conditional|merge|delay|tool|(?:write|update|look up) (?:to|in) audiences)\s*(?:\([^)]*\))?\s*:/i;
const stepType = (text: string) => STEP.exec(text.replaceAll("*", "").trim())?.[1]!.toLowerCase();
/** The action a tool step calls: the first thing in code marks that isn't its package. */
const actionOf = (text: string) => [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!).find((x) => !/^(?:pkg_\w+|[0-9a-f]{8}-[0-9a-f-]{27})$/.test(x))?.split("/").at(-1)!.trim();
const reachOf = (key: string): "inside" | "outside" | null => {
  const packages = packagesWith(key, true);
  return packages.length ? (nodeReach("tool", packages.map((p) => `clay_action:${p}/${key}`)).inside ? "inside" : "outside") : null;
};

/** Whether a plan has a step that may write a draft, send or enroll: every step does, unless its own type or its action says that it surely doesn't. */
export function planReaches(planText: string): boolean {
  const steps = primitiveNodes(planText);
  return !steps.length || steps.some(({ text }) => {
    const type = stepType(text);
    if (!type || (text.match(/[a-z0-9]+(?:-[a-z0-9]+)+/g) ?? []).some((key) => reachOf(key) === "outside")) return true;
    return type === "tool" && reachOf(actionOf(text) ?? "") !== "inside";
  });
}

/** The fields a plan's steps say they are given: each `inputs:`, over as many lines as it has, up to the end of its sentence. */
function planGiven(planText: string): string {
  return primitiveNodes(planText).flatMap(({ text }) => [
    ...[...text.matchAll(/\binputs?\s*:\s*([\s\S]*?)(?=\boutputs?\s*:|;|\.(?:\s|$)|$)/gi)].map((m) => m[1]!),
    ...(stepType(text) === "trigger" ? [text.split(/\.\s|\n/)[0]!] : []),
  ]).join("\n");
}

/** What an audience is called in a plan: its ids, its key and its name. */
const named = (words: readonly string[], flags: string) => new RegExp(`(?<![A-Za-z0-9_])(?:${[...words].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![A-Za-z0-9_])`, flags);

/**
 * Whether a step of the plan is given an audience: it stands in an `inputs:` that is only a list of names. One with other
 * words in it can say the opposite ("everyone but X", "X, not applied yet"), and Greenware doesn't read sentences.
 */
function isGiven(planText: string, words: readonly string[]): boolean {
  if (!words.length) return false;
  return primitiveNodes(planText).some(({ text }) => [...text.matchAll(/\binputs?\s*:\s*([\s\S]*?)(?=\boutputs?\s*:|;|\.(?:\s|$)|$)/gi)].some((m) => {
    const list = m[1]!.replace(named(words, "gi"), "\0").replace(/`\0`/g, "\0").replace(/`[^`\n]*`/g, "");
    return list.includes("\0") && /^(?:[\s,*()\0-]|\band\b)*$/.test(list);
  }));
}

/** The plan's prerequisites, or none when the file is damaged: the gate's own lines say that. */
const planPrereqs = (dir: string) => {
  try {
    return loadPrereqs(dir);
  } catch {
    return null;
  }
};

function planUse(f: Factory, play: PlayState, planText: string): OptOutUse {
  const dir = playDir(f, play);
  const facts = readWorkspaceFacts(join(clientDir(f, play.client), "workspace.json"));
  const given = planGiven(planText);
  const table = audienceTable(section(planText, "## Audiences")).rows;
  const sources = new Set(table.filter((r) => /^source$/i.test(r.role.trim())).flatMap(rowAudienceIds));
  const filters = [
    ...(planPrereqs(dir)?.audiences ?? []).filter((a) => a.role === "source" || (a.id && sources.has(a.id)) || isGiven(planText, [a.id ?? a.name])).map((a) => a.filter),
    ...Object.values(facts?.audiences ?? {}).flat().filter((a) => sources.has(a.id) || isGiven(planText, [a.id])).map((a) => a.filter),
  ];
  const lists = primitiveNodes(planText).filter((n) => stepType(n.text) === "code").flatMap(({ text }) => /suppress: ([a-z0-9-]+)/.exec(text)?.[1] ?? SUPPRESSION_REF.exec(text)?.[1] ?? []);
  const names = [...given.matchAll(/`([^`\n]+)`/g)].flatMap((m) => (m[1]!.startsWith("$") ? segments(m[1]!) : [m[1]!]));
  return optOutUse({
    names: [...names, ...filters.flatMap(filtered)],
    said: [],
    lists: lists.filter((name) => {
      const code = join(clientDir(f, play.client), "suppression", `${name}.py`);
      return existsSync(code) && emailList(readFileSync(code, "utf8")) === name;
    }),
  }, facts?.audiencesAvailable && facts.fields.people ? facts.fields.people : null, dir);
}

// ---------- The lines ----------

const and = (all: string[]) => (all.length < 2 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`);
const label = (x: OptOutUse["fields"][number]) => (x.name ? `${x.name} (${x.id})` : x.id);
const uses = ({ fields, lists }: OptOutUse) => and([
  ...(fields.length ? [`the opt-out field${fields.length > 1 ? "s" : ""} ${and(fields.map(label))}`] : []),
  ...(lists.length ? [`the suppression list${lists.length > 1 ? "s" : ""} ${and(lists)}`] : []),
]);
const PROBLEM = {
  missing: (x: string) => `Clay has no field ${x} on people.`,
  type: (x: string) => `${x} isn't a yes-or-no field.`,
  unread: (x: string) => `Greenware couldn't check that ${x} is a yes-or-no field on people.`,
};
const SECOND = "that a second record with the same email is checked too.";

/** The one line both gates show for a play that may draft, send or enroll; null for one that surely doesn't. */
export function recordsLine(f: Factory, play: PlayState, gate: "A" | "B"): { text: string; warn: boolean } | null {
  if (play.deliverable !== "workflow" && !buildsFunction(play.deliverable)) return null;
  const kind = play.deliverable === "workflow" ? "play" : "function";
  let live: OptOutUse | undefined;
  let tested: OptOutUse | undefined;
  if (gate === "A") {
    const path = join(playDir(f, play), "plan.md");
    const text = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (text === null || !planReaches(text)) return null;
    live = tested = planUse(f, play, text);
  } else {
    const snap = shownSnapshot(f, play);
    if (!draftReaches(snap)) return null;
    live = snap?.optOuts?.live;
    tested = snap?.optOuts?.tested;
  }
  const now = live ? uses(live) : "";
  const before = tested ? uses(tested) : "";
  const once = now === before ? "" : "once published, ";
  const was = now === before ? "" : before ? ` The tested draft reads ${before}.` : " Greenware can't tell that the tested draft reads any.";
  if (!now) return { warn: true, text: `Opt-outs: ${once}Greenware can't tell which opt-out field or list this ${kind} uses, or whether it uses one.${was} Nor has it confirmed that a second record with the same email is checked.` };
  const problems = live!.fields.flatMap((x) => (x.problem ? [` ${PROBLEM[x.problem](label(x))}`] : []));
  return { warn: Boolean(was || problems.length), text: `Opt-outs: ${once}this ${kind} reads ${now}.${was}${problems.join("")} Greenware hasn't confirmed ${SECOND}` };
}

/** The audiences a plan lists to leave people out by, with every id each has: `ids` are those Gate A gave the new ones. */
function suppressionRows(planText: string, ids: Readonly<Record<string, string>>): { name: string; ids: string[]; words: string[] }[] {
  const rows = audienceTable(section(planText, "## Audiences")).rows.filter((r) => /^suppression$/i.test(r.role.trim()) && !SUPPRESSION_REF.test(r.cells.join(" ")));
  return rows.flatMap((r) => {
    const name = r.audience.replace(/[`*]/g, "").trim();
    const saved = rowAudienceIds(r);
    const own = ids[name];
    if (!saved.length && !own && !/^[\s`*]*new\b/i.test(r.origin)) return []; // delivered with the run, or a table
    const known = [...saved, ...(own ? [own] : [])];
    const bare = name.replace(/\(?\b(?:audseg|seg)_\w+\)?/g, "").trim();
    return [{ name: known.length && !name.includes(known[0]!) ? `${name} (${known[0]})` : name, ids: known, words: [...known, ...(r.key ? [r.key] : []), ...(bare.length > 3 ? [bare] : [])] }];
  });
}

/** After Build, the ones that no step or trigger going live is set to: a plan can list an opt-out audience and then use it nowhere. */
export const unusedSuppressions = (planText: string, ids: Readonly<Record<string, string>>, used: ReadonlySet<string>): string[] =>
  suppressionRows(planText, ids).filter((r) => !r.ids.some((id) => used.has(id))).map((r) => r.name);

/**
 * The same at Gate A: the ones that no step is given and no audience it starts from leaves out by its own filter.
 * `steps`: the numbers of those that only name it in words, which can mean either.
 */
export function planUnusedSuppressions(f: Factory, play: PlayState, planText: string): { name: string; steps: string[] }[] {
  const facts = readWorkspaceFacts(join(clientDir(f, play.client), "workspace.json"));
  const from = new Set(audienceTable(section(planText, "## Audiences")).rows.filter((r) => !/^suppression$/i.test(r.role.trim())).flatMap(rowAudienceIds));
  const cuts = new Set([
    ...(planPrereqs(playDir(f, play))?.audiences ?? []).filter((a) => a.role !== "suppression"),
    ...Object.values(facts?.audiences ?? {}).flat().filter((a) => from.has(a.id) || isGiven(planText, [a.id])),
  ].flatMap((a) => audienceIds(a.filter)));
  return suppressionRows(planText, {}).filter((r) => !r.ids.some((id) => cuts.has(id)) && !isGiven(planText, r.words))
    .map((r) => ({ name: r.name, steps: r.words.length ? primitiveNodes(planText).filter(({ text }) => named(r.words, "i").test(text)).map(({ n }) => n) : [] }));
}

const draftReaches = (snap: SnapshotRecord | null): boolean => {
  const steps = Object.entries(snap?.draftNodes ?? {}).filter(([id, n]) => !id.startsWith("(") && n.nodeType !== "trigger");
  return !steps.length || steps.some(([, n]) => !n.nodeType || !nodeReach(n.nodeType, n.tools).inside);
};
