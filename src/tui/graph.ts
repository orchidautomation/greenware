import { renderMermaidASCII } from "beautiful-mermaid";

/**
 * The Graph tab, fitted to the pane (ORCHID-287). A plan's `flowchart LR` drawn left to right is often hundreds of
 * columns wide, so the tab tries, in order: the graph as written, top to bottom with wrapped labels, then an
 * indented outline that wraps like text. A label is never cut: a drawing is used only when every line fits.
 */

export interface FlowNode {
  id: string;
  label: string;
  /** The Mermaid opener, e.g. "[", "{", "[[", "([". */
  shape: string;
}

export interface FlowEdge {
  from: string;
  to: string;
  label?: string;
}

export interface Flowchart {
  /** Nodes in order of first appearance. */
  nodes: FlowNode[];
  edges: FlowEdge[];
}

const SHAPES: Array<[string, string]> = [
  ["([", "])"],
  ["[[", "]]"],
  ["((", "))"],
  ["[(", ")]"],
  ["{{", "}}"],
  ["[/", "/]"],
  ["[\\", "\\]"],
  ["[", "]"],
  ["(", ")"],
  ["{", "}"],
  [">", "]"],
];

function cleanLabel(raw: string): string {
  return raw
    .trim()
    .replace(/^"(.*)"$/s, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Reads `ID`, `ID[label]`, `ID{label}`… at the start of `s`. */
function readNode(s: string): { node: FlowNode; rest: string } | null {
  const id = /^([A-Za-z0-9_][\w-]*)/.exec(s);
  if (!id) return null;
  const after = s.slice(id[1]!.length);
  for (const [open, close] of SHAPES) {
    if (!after.startsWith(open)) continue;
    const end = after.indexOf(close, open.length);
    if (end < 0) continue;
    return { node: { id: id[1]!, label: cleanLabel(after.slice(open.length, end)), shape: open }, rest: after.slice(end + close.length).trimStart() };
  }
  return { node: { id: id[1]!, label: "", shape: "" }, rest: after.trimStart() };
}

/** Reads an edge operator, with its label if it has one, at the start of `s`. */
function readEdge(s: string): { label?: string; rest: string } | null {
  const plain = /^(-->|---|-\.->|-\.-|==>|===)\s*(?:\|([^|]*)\|)?/.exec(s);
  if (plain) return { label: plain[2] ? cleanLabel(plain[2]) : undefined, rest: s.slice(plain[0].length).trimStart() };
  const labelled = /^(?:--\s*(.+?)\s*-->|--\s*(.+?)\s*---|-\.\s*(.+?)\s*\.->|==\s*(.+?)\s*==>)/.exec(s);
  if (labelled) return { label: cleanLabel(labelled[1] ?? labelled[2] ?? labelled[3] ?? labelled[4] ?? ""), rest: s.slice(labelled[0].length).trimStart() };
  return null;
}

/** The nodes and edges of a Mermaid flowchart. Subgraphs, styles and classes are ignored. */
export function parseFlowchart(source: string): Flowchart {
  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  const see = (n: FlowNode) => {
    const known = nodes.get(n.id);
    if (!known) nodes.set(n.id, { ...n, label: n.label || n.id });
    else if (n.label && known.label === known.id) nodes.set(n.id, n);
  };
  for (const raw of source.split("\n")) {
    const line = raw.trim().replace(/;$/, "");
    if (!line || /^(flowchart|graph|subgraph|end$|classDef|class |style |linkStyle|click |%%|direction )/.test(line)) continue;
    let head = readNode(line);
    if (!head) continue;
    see(head.node);
    let rest = head.rest;
    for (let edge = readEdge(rest); edge; edge = readEdge(rest)) {
      const next = readNode(edge.rest);
      if (!next) break;
      see(next.node);
      edges.push({ from: head.node.id, to: next.node.id, ...(edge.label ? { label: edge.label } : {}) });
      head = next;
      rest = next.rest;
    }
  }
  return { nodes: [...nodes.values()], edges };
}

function wrapWords(text: string, width: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const word of text.split(" ")) {
    if (cur && cur.length + 1 + word.length > width) {
      out.push(cur);
      cur = word;
    } else cur = cur ? `${cur} ${word}` : word;
  }
  if (cur) out.push(cur);
  return out;
}

const CLOSE = Object.fromEntries(SHAPES);

/** The chart again, top to bottom, every label wrapped at `labelWidth`. */
export function topDownSource(chart: Flowchart, labelWidth: number): string {
  const shape = (n: FlowNode) => n.shape || "[";
  const label = (n: FlowNode) => wrapWords(n.label.replace(/["[\]{}()|]/g, " ").replace(/\s+/g, " ").trim(), labelWidth).join("<br/>");
  const edgeLabel = (l: string) => wrapWords(l.replace(/[|"]/g, " ").replace(/\s+/g, " ").trim(), labelWidth).join(" ");
  return [
    "flowchart TD",
    ...chart.nodes.map((n) => `  ${n.id}${shape(n)}${label(n)}${CLOSE[shape(n)]}`),
    ...chart.edges.map((e) => `  ${e.from} -->${e.label ? `|${edgeLabel(e.label)}|` : ""} ${e.to}`),
  ].join("\n");
}

function draw(source: string): string[] | null {
  try {
    // Plain text always: the board colors lines itself, and auto color mode leaks ANSI codes in real terminals.
    const lines = renderMermaidASCII(source, { colorMode: "none", paddingX: 2, paddingY: 0 }).split("\n");
    while (lines.length && !lines.at(-1)!.trim()) lines.pop();
    return lines.map((l) => l.trimEnd());
  } catch {
    return null;
  }
}

const widest = (lines: string[]) => lines.reduce((n, l) => Math.max(n, Bun.stringWidth(l)), 0);

/** Nodes in flow order: breadth-first from the starts, ends (nothing leaves them) last. */
function flowOrder(chart: Flowchart): FlowNode[] {
  const into = new Set(chart.edges.map((e) => e.to));
  const from = new Set(chart.edges.map((e) => e.from));
  const seen = new Set<string>();
  const order: string[] = [];
  const visit = (start: string) => {
    for (const queue = [start]; queue.length; ) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      order.push(id);
      for (const e of chart.edges) if (e.from === id) queue.push(e.to);
    }
  };
  for (const n of chart.nodes) if (!into.has(n.id)) visit(n.id);
  for (const n of chart.nodes) visit(n.id);
  const byId = new Map(chart.nodes.map((n) => [n.id, n]));
  const nodes = order.map((id) => byId.get(id)!);
  return [...nodes.filter((n) => from.has(n.id)), ...nodes.filter((n) => !from.has(n.id))];
}

/** The chart as an outline: each node, then where it goes (with the branch's label), indented under it. */
export function outline(chart: Flowchart): Array<{ text: string; node: boolean }> {
  const byId = new Map(chart.nodes.map((n) => [n.id, n]));
  const mark = (n: FlowNode) => (n.shape === "{" || n.shape === "{{" ? "◇" : "□");
  return flowOrder(chart).flatMap((n) => {
    const out = chart.edges.filter((e) => e.from === n.id);
    return [
      { text: `${mark(n)} ${n.label}`, node: true },
      ...out.map((e) => ({ text: `${e.label ? `${e.label} ` : ""}→ ${byId.get(e.to)?.label ?? e.to}`, node: false })),
      ...(out.length ? [] : [{ text: "(end)", node: false }]),
    ];
  });
}

export type GraphFit = { mode: "drawn"; lines: string[] } | { mode: "outline"; lines: Array<{ text: string; node: boolean }> };

/** The graph that fits `width` columns: the drawing as written, top to bottom with wrapped labels, or the outline. */
export function graphFit(source: string, width: number): GraphFit {
  const asWritten = draw(source);
  if (asWritten && widest(asWritten) <= width) return { mode: "drawn", lines: asWritten };
  const chart = parseFlowchart(source);
  if (!chart.edges.length) return { mode: "outline", lines: chart.nodes.length ? outline(chart) : source.split("\n").map((text) => ({ text, node: false })) };
  // Redrawn top to bottom, a graph with many merges (several branches into one result) crosses its own edges
  // and garbles branch labels: those read better as the outline.
  const merges = chart.nodes.filter((n) => chart.edges.filter((e) => e.to === n.id).length > 1).length;
  if (chart.nodes.length > 16 || merges > 2) return { mode: "outline", lines: outline(chart) };
  for (const labelWidth of [24, 18, 14]) {
    const td = draw(topDownSource(chart, labelWidth));
    if (td && widest(td) <= width) return { mode: "drawn", lines: td };
  }
  return { mode: "outline", lines: outline(chart) };
}
