/**
 * A filter's condition compares a field with one value. Clay's help describes a list only for `ContainAny`, and
 * for `NotContainAny` in a topic-intent reading; what Clay does with one anywhere else isn't known, and `is not` a list
 * can leave nobody out (ORCHID-765). So Plan refuses one, and no view says whom it reaches or leaves out. Several
 * addresses in one text are a list too: Clay compares with the whole text, which nobody's address is.
 */
type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && !Array.isArray(v);

/** What stands between the values of a list written as text: commas, semicolons, pipes, spaces, line breaks, quotes and brackets. */
const BETWEEN = "\\s,;|\"'`“”‘’«»，；、()\\[\\]{}<>\\u200b\\ufeff";
const HOST = "(?:[\\p{L}\\p{N}-]{1,63}\\.){1,6}(?:\\p{L}{2,24}|xn--[a-z0-9-]{2,59})";
const DOMAIN = new RegExp(`^(?:https?://)?${HOST}(?::\\d{1,5})?(?:[/?#][^${BETWEEN}]*)?$`, "iu");
const EMAIL = new RegExp(`^[\\p{L}\\p{N}._%+'-]{1,64}@${HOST}$`, "iu");
const parts = (text: string) => text.split(new RegExp(`[${BETWEEN}]+`)).filter(Boolean);

/** Exactly one email address or one domain (or a page's URL), and nothing beside it: the only text that says for certain whom it names. */
export function oneAddress(text: string): "email" | "domain" | null {
  if (EMAIL.test(text)) return "email";
  // `a.example/b.example` reads as a page, and may be two domains.
  return DOMAIN.test(text) && !text.replace(/^https?:\/\//i, "").split(/[/?#&=+:]/).slice(1).some((x) => x.includes("@") || DOMAIN.test(x)) ? "domain" : null;
}

/** The addresses or domains in a text that is nothing but several of them. `Globex, Inc.` is one value. */
function addressesIn(text: string): string[] | null {
  if (oneAddress(text)) return null;
  const found = parts(text);
  return found.length > 1 && found.every((x) => EMAIL.test(x) || DOMAIN.test(x)) ? found : null;
}

/** The values of a list, however it is written: as one, in an object, or in one text. Null for one value. */
function listIn(value: unknown): unknown[] | null {
  if (typeof value === "string") return addressesIn(value);
  if (Array.isArray(value)) return value.flatMap((x) => (typeof x === "string" ? (addressesIn(x) ?? [x]) : [x]));
  if (!isNode(value)) return null;
  for (const inner of Object.values(value)) {
    const found = listIn(inner);
    if (found) return found;
  }
  return null;
}
const listOf = (n: Node): unknown[] | null => listIn(n.value) ?? listIn(n.values);

const TOPIC_INTENT = /^signal_(?:Person|Company)TopicIntent_/;
const TOPIC_FIELDS = new Set(["topicName", "tier", "provider", "score"]);
/** A reading of topic intent: Clay knows it by its key and by the one-step path inside `newTopics`. */
const isTopicIntent = (n: Node) => TOPIC_INTENT.test(String(n.key)) && Array.isArray(n.dataPath) && n.dataPath.length === 1 && TOPIC_FIELDS.has(String(n.dataPath[0]));
function takesList(n: Node): boolean {
  if (n.operator !== "ContainAny" && !(n.operator === "NotContainAny" && isTopicIntent(n))) return false;
  const values = [n.value, n.values].find(Array.isArray);
  return !!values && !values.some((x) => typeof x === "string" && addressesIn(x));
}

interface Listed {
  node: Node;
  /** Whether the group it stands in joins its conditions with and. */
  and: boolean;
}

/** The conditions that compare with a list where Clay's help describes one value, at any depth. */
export function listConditions(filter: unknown, and = true): Listed[] {
  if (Array.isArray(filter)) return filter.flatMap((x) => listConditions(x, and));
  if (!isNode(filter)) return [];
  if (typeof filter.operator === "string" && listOf(filter) && !takesList(filter)) return [{ node: filter, and }];
  const own = !/^or$/i.test(String(filter.combinationMode ?? "And"));
  return [...listConditions(filter.items, own), ...listConditions(filter.condition), ...listConditions(filter.expression)];
}

/** A long list is shown by its first few, which say how the others are written. */
const SHOWN = 5;
const some = (nodes: Node[]) => (nodes.length <= SHOWN ? nodes : nodes.slice(0, 2)).map((x) => JSON.stringify(x)).join(", ");
const rest = (nodes: Node[]) => (nodes.length <= SHOWN ? "" : `, and one like these for each of the other ${nodes.length - 2} values`);

/** The same condition as Clay's help has it. `own`: with the list's own values, and not a word for each. */
function corrected({ node, and }: Listed, own: boolean): string {
  const { value: _value, values: _values, ...bare } = node;
  const operator = String(node.operator);
  if (/^(?:(?:Not)?Empty|True|False)$/.test(operator)) return `${operator} takes no value: ${JSON.stringify(bare)}`;
  const values = [...new Set(listOf(node)!)].map((v, i) => (own ? v : `<value ${i + 1}>`));
  if (!values.length) return "The list is empty: write the value it compares with, or take the condition out";
  if (operator === "ContainAny") return `Write each as a value of its own: ${JSON.stringify({ ...bare, value: values.length <= SHOWN ? values : [...values.slice(0, 2), "…"] })}`;
  const not = operator.startsWith("Not");
  const each = values.map((value): Node => ({ ...bare, operator: operator === "NotContainAny" ? "NotContain" : operator, value }));
  if (each.length === 1) return `Write the value itself: ${some(each)}`;
  if (not) {
    const how = and ? "beside the group's other conditions" : 'in a group of their own with "combinationMode": "And"';
    return `Write one condition per value, joined with and, for "none of these", ${how}: ${some(each)}${rest(each)}`;
  }
  const any = JSON.stringify({ ...bare, operator: "ContainAny", value: values.length <= SHOWN ? values : [...values.slice(0, 2), "…"] });
  // Conditions on one deal have to stand in one And group, so an Or beside it could match another deal.
  if (Array.isArray(node.dataPath) && node.dataPath[0] === "opportunity") return `For "any of these" on a deal, use ContainAny, which also matches a value inside a longer text: ${any}`;
  const how = and ? 'in a group of their own with "combinationMode": "Or"' : "beside the group's other conditions";
  return `Write one condition per value, joined with or, for "any of these", ${how}: ${some(each)}${rest(each)}; or use ContainAny, which also matches a value inside a longer text: ${any}`;
}

const fieldOf = (n: Node) => String(n.key ?? (Array.isArray(n.dataPath) ? n.dataPath.at(-1) : undefined) ?? "a field");

/** One such condition of `where`, with the conditions to write instead. */
export function listError(where: string, c: Listed, own: boolean): string {
  const operator = String(c.node.operator);
  const text = [c.node.value, c.node.values].some((v) => typeof v === "string" || (Array.isArray(v) && v.some((x) => typeof x === "string" && addressesIn(x))));
  const known = operator === "ContainAny" ? "Clay's help describes that as separate values" : "Clay's help describes a list only for ContainAny";
  return `${where} compares ${fieldOf(c.node)} with a list under ${operator}${text ? " (several values in one text)" : ""}. ${known}, so this condition may match nobody or everybody. ${corrected(c, own)}`;
}

/** The filters in a signal's input. Its other lists are ids and settings, and the conditions on a changed field have operators of their own (`changes_to`). */
function inputConditions(input: unknown): Listed[] {
  if (Array.isArray(input)) return input.flatMap(inputConditions);
  if (!isNode(input)) return [];
  if (input.type === "GroupOp" || /^[A-Z]/.test(String(input.operator ?? ""))) return listConditions(input);
  return Object.values(input).flatMap(inputConditions);
}

/**
 * Every list in a plan's audiences and signals that Clay may not read as one, with the conditions to write instead.
 * `own`: with the people and companies in them, for a person at a gate. An error a play keeps in state.json names nobody.
 */
export function listValueErrors(prereqs: unknown, own: boolean): string[] {
  if (!isNode(prereqs)) return [];
  const of = (what: "audience" | "signal", entries: unknown) =>
    (Array.isArray(entries) ? entries : []).filter(isNode).flatMap((x) =>
      [...listConditions(x.filter), ...(what === "signal" ? inputConditions(x.input) : [])].map((c) => listError(`prereqs.json: ${what} ${JSON.stringify(x.name ?? x.id ?? "without a name")}`, c, own)));
  return [...of("audience", prereqs.audiences), ...of("signal", prereqs.signals)];
}
