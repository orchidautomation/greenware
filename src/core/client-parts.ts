import type { ClientPart } from "./client-facts.ts";
import { rulesPart } from "./client-rules.ts";
import { fieldsPart } from "./field-meanings.ts";
import { icpPart } from "./icp.ts";
import { repsPart } from "./reps.ts";

/**
 * What the client sheet is made of: a new part is one more name here. They are read and approved in this order. The rules
 * stay first: they adopt what research proposed, and a part that owns one of those standards then writes over it. The
 * fields come before what counts by them (which deals are new business), and the reps last, because saving them tells the
 * client's plays. They are read one after the other but for those that read `alone`. Asked for by call, since the parts and the engine modules they read import each other.
 */
export const clientParts = (): readonly ClientPart[] => [rulesPart, fieldsPart, icpPart, repsPart];
