/**
 * A filter's condition compares a field with one value. Clay's documentation describes a list only for `ContainAny`, and
 * for `NotContainAny` in a topic-intent reading; what Clay does with one anywhere else isn't known, and `is not` a list
 * can leave nobody out (ORCHID-765). So Plan refuses one, and no view says whom it reaches or leaves out.
 */
type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && !Array.isArray(v);

const TOPIC_INTENT = /^signal_(?:Person|Company)TopicIntent_/;
const takesList = (n: Node) => n.operator === "ContainAny" || (n.operator === "NotContainAny" && TOPIC_INTENT.test(String(n.key)));
const listOf = (n: Node): unknown[] | null => (Array.isArray(n.value) ? n.value : Array.isArray(n.values) ? n.values : null);

interface Listed {
  node: Node;
  /** Whether the group it stands in joins its conditions with and. */
  and: boolean;
}

/** The conditions that compare with a list where Clay's documentation describes one value, at any depth. */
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

/** The same condition as Clay's documentation has it. `own`: with the list's own values, and not a word for each. */
function corrected({ node, and }: Listed, own: boolean): string {
  const { value: _value, values: _values, ...bare } = node;
  const operator = String(node.operator);
  if (/^(?:(?:Not)?Empty|True|False)$/.test(operator)) return `${operator} takes no value: ${JSON.stringify(bare)}`;
  const values = [...new Set(listOf(node)!)].map((v, i) => (own ? v : `<value ${i + 1}>`));
  if (!values.length) return "The list is empty: write the value it compares with, or take the condition out";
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

/**
 * Every list in a plan's audiences and signals that Clay may not read as one, with the conditions to write instead.
 * `own`: with the people and companies in them, for a person at a gate. An error a play keeps in state.json names nobody.
 */
export function listValueErrors(prereqs: unknown, own: boolean): string[] {
  if (!isNode(prereqs)) return [];
  const of = (what: "audience" | "signal", entries: unknown) =>
    (Array.isArray(entries) ? entries : []).filter(isNode).flatMap((x) =>
      listConditions(x.filter).map((c) =>
        `prereqs.json: ${what} ${JSON.stringify(x.name ?? x.id ?? "without a name")} compares ${fieldOf(c.node)} with a list under ${String(c.node.operator)}. Clay's documentation describes a list only for ContainAny, so this condition may match nobody or everybody. ${corrected(c, own)}`));
  return [...of("audience", prereqs.audiences), ...of("signal", prereqs.signals)];
}
