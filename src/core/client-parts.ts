import type { ClientPart } from "./client-facts.ts";
import { rulesPart } from "./client-rules.ts";
import { fieldsPart } from "./field-meanings.ts";

/**
 * What the client sheet is made of: a new part is one more name here. An approval goes to the parts in this order, and the
 * rules stay first: they adopt what research proposed, and a part that owns one of those standards then writes over it.
 * Asked for by call, since the parts and the engine
 * modules they read import each other.
 */
export const clientParts = (): readonly ClientPart[] => [rulesPart, fieldsPart];
