/**
 * The sample play with a value only a person can supply: a Plan that lists it and draws the settings step, and a Build
 * that makes that step and one that holds on it, as the prompts ask. For tests, and for settings-gw.ts.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { type Factory, loadClient } from "../src/core/factory.ts";
import { SETTINGS_NODE } from "../src/core/open-settings.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext, StageRunResult } from "../src/runner/types.ts";

export const scripted = new ScriptedRunner("lookalikes");
export type Stage = (ctx: StageContext) => Promise<StageRunResult> | StageRunResult;
/** The scripted sample play with some stages replaced; `seen` lists the stages whose agent ran. */
export function runner(over: Partial<Record<string, Stage>>, seen: string[] = []): Runner {
  return { name: "scripted", runStage: async (ctx) => (seen.push(ctx.stage), over[ctx.stage] ? over[ctx.stage]!(ctx) : scripted.runStage(ctx)) };
}
export const json = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
export const save = (dir: string, file: string, v: unknown) => writeFileSync(join(dir, file), JSON.stringify(v));

/** The sample Plan with prereqs.json fields added. */
export const planWith = (extra: object, graph = true): Stage => async (ctx) => {
  const r = await scripted.runStage(ctx);
  save(ctx.dir, "prereqs.json", { ...json(ctx.dir, "prereqs.json"), ...extra });
  if (graph) {
    const plan = readFileSync(join(ctx.dir, "plan.md"), "utf8");
    writeFileSync(join(ctx.dir, "plan.md"), plan.replace("| Find similar companies | tool | Suppression check |", `| ${SETTINGS_NODE} | code | Pick channel |\n| Pick channel | code | — |\n$&`));
  }
  return r;
};

/** The sample Build, plus the settings step and a step that holds on it, as the Build prompt asks. */
export const buildSettings = (f: () => Factory, edit: { code?: string; skip?: boolean } = {}): Stage => async (ctx) => {
  const again = existsSync(join(ctx.dir, "snapshot.json"));
  const r = await scripted.runStage(ctx);
  if (!r.ok) return r;
  if (edit.skip) {
    // Declared as a deviation, so only the settings check can catch it.
    const b = json(ctx.dir, "build.json");
    save(ctx.dir, "build.json", { ...b, planDeltas: [...b.planDeltas, ...[SETTINGS_NODE, "Pick channel"].map((node) => ({ kind: "node-dropped", node, reason: "the channel is typed into the post step instead" }))] });
    return r;
  }
  const gw = (...args: string[]) => {
    const x = clayx(args, { factory: f(), client: loadClient(f(), "acme"), stage: "build", play: ctx.play, mode: "twin" });
    if (x.exitCode !== 0) throw new Error(`${args.join(" ")}: ${x.stderr}`);
    return x.json as Record<string, any>;
  };
  const built = json(ctx.dir, "build.json");
  const code = edit.code ?? readFileSync(join(ctx.dir, "settings.py"), "utf8");
  if (again) {
    const node = built.nodes.find((n: { name: string }) => n.name === SETTINGS_NODE);
    gw("workflows", "nodes", "update", built.workflowId, node.id, "--input", JSON.stringify({ code }));
    gw("workflows", "nodes", "get", built.workflowId, node.id);
    return r;
  }
  const graph = gw("workflows", "graph", "get", built.workflowId, "--mode", "full");
  const trigger = graph.nodes.find((n: { name: string }) => n.name === "Find similar companies").incomingEdges[0].sourceNode;
  const id = gw("workflows", "nodes", "create", built.workflowId, "--input", JSON.stringify({ nodeType: "code", name: SETTINGS_NODE, code, outputSchema: { review_channel: { type: "string", description: "review channel" }, review_channel_missing: { type: "string", description: "review channel missing" } }, incomingEdges: [{ sourceNode: trigger }] })).nodeId;
  const pin = (o: string) => ({ type: "string", sourceNodeId: id, sourcePath: `$.${o}` });
  const reader = gw("workflows", "nodes", "create", built.workflowId, "--input", JSON.stringify({
    nodeType: "code", name: "Pick channel", inputSchema: { type: "object", properties: { channel: pin("review_channel"), why: pin("review_channel_missing") } }, outputSchema: { outcome: { type: "string", description: "outcome" } },
    code: 'def handler(context):\n    why = context.get_input("why")\n    return {"outcome": why or "routed"}', incomingEdges: [{ sourceNode: id }],
  })).nodeId;
  gw("workflows", "graph", "get", built.workflowId, "--mode", "full");
  built.nodes.push({ id, name: SETTINGS_NODE, nodeType: "code" }, { id: reader, name: "Pick channel", nodeType: "code" });
  save(ctx.dir, "build.json", built);
  return r;
};

const OUTPUT = "Run output: held:pending_ae_review";
/**
 * The sample Build of an older plan, whose to-dos bring a value only in words: it writes each value a person gave into a
 * step's code, `as` they gave it or in another form.
 */
export const buildValues = (f: () => Factory, as: (value: string) => string = (v) => v): Stage => async (ctx) => {
  const r = await scripted.runStage(ctx);
  if (!r.ok) return r;
  const values = (json(ctx.dir, "setup.json").external as { value: string | null }[]).flatMap((x) => (x.value ? [as(x.value)] : []));
  const { workflowId, nodes } = json(ctx.dir, "build.json");
  const node = nodes.find((n: { name: string }) => n.name === OUTPUT);
  const code = `def handler(context):\n    given = ${JSON.stringify(values)}\n    return {"status": "${ctx.play.id}:held:pending_ae_review", "receipt": context.get_input("run_id") or ""}\n`;
  for (const args of [["update", workflowId, node.id, "--input", JSON.stringify({ code })], ["get", workflowId, node.id]]) {
    const x = clayx(["workflows", "nodes", ...args], { factory: f(), client: loadClient(f(), "acme"), stage: "build", play: ctx.play, mode: "twin" });
    if (x.exitCode !== 0) throw new Error(`${args[0]}: ${x.stderr}`);
  }
  return r;
};

/** The prereqs.json to-dos as an older Plan wrote them, put in place once today's Plan is through. */
export const olderPlan = (dir: string, external: object[]) => save(dir, "prereqs.json", { ...json(dir, "prereqs.json"), external });

/** The to-dos of each kind of play ways-on.ts walks. */
export const TODO = "slack.channel";
export const OWNER = "owner.fallback";
export type Kind = "value" | "word" | "answer";
export const EXTRA: Record<Kind, { external: object[]; testCases?: object[] }> = {
  value: {
    external: [{ key: TODO, what: "The Slack channel id reviews go to", neededBy: "launch", setting: { name: "review_channel", where: "Slack > the channel > About", kind: "id" } }],
    testCases: [{ id: "no-channel", holds: "review_channel", inputs: { domain: "northwind.example" }, expect: "is posted for review" }],
  },
  // Written by an older gw, whose plans didn't say what a to-do brings back.
  word: { external: [{ key: TODO, what: "Invite the Clay app to the review channel", neededBy: "launch" }] },
  answer: { external: [{ key: TODO, what: "Create the review channel", neededBy: "launch" }, { key: OWNER, what: "Confirm the Salesforce User Id that gets leads with no owner", neededBy: "launch" }] },
};

/** The stages that read this kind's to-dos. An older plan is made by today's Plan, and then has its own to-dos put back. */
export const stages = (kind: Kind, f: () => Factory): Partial<Record<string, Stage>> =>
  kind === "value" ? { plan: planWith(EXTRA[kind], true), build: buildSettings(f) } : {
    plan: planWith({ external: EXTRA[kind].external.map((x) => ({ ...x, brings: "nothing" })) }, false),
    // A value nobody gave leaves nothing to write.
    build: (ctx) => (json(ctx.dir, "setup.json").external.some((x: { value: string | null }) => x.value) ? buildValues(f) : scripted.runStage.bind(scripted))(ctx),
  };
