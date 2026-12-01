/**
 * docs/reference/cli.mdx promises "every gw command and flag". Keep it true: every usage entry in `gw --help`
 * (the HELP text in main.ts) must have its own section in the reference (a `### gw <command>` heading, or a row
 * of the Herdr table) that names every flag the entry takes.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const HELP = readFileSync(join(ROOT, "src", "cli", "main.ts"), "utf8").match(/const HELP = `([\s\S]*?)`;/)![1]!;
const DOC = readFileSync(join(ROOT, "docs", "reference", "cli.mdx"), "utf8");

/** Each `  gw <command> …` usage entry with its continuation lines: the command words and the flags it names. */
function usage(help: string): { command: string; flags: string[] }[] {
  const out: { command: string; text: string }[] = [];
  for (const line of help.split("\n")) {
    const m = line.match(/^ {2}gw (\S.*)$/);
    if (m) {
      // The synopsis ends where the description column starts (two or more spaces).
      const [synopsis, description = ""] = m[1]!.split(/ {2,}/, 2);
      const words: string[] = [];
      for (const w of synopsis!.split(" ")) {
        if (!/^[a-z][a-z|-]*$/.test(w)) break;
        words.push(w);
      }
      out.push({ command: words.join(" "), text: `${synopsis}\n${description}` });
    } else if (out.length && /^ {6,}\S/.test(line)) out.at(-1)!.text += `\n${line}`;
  }
  return out
    .filter((e) => e.command)
    .flatMap((e) => {
      // `gw herdr inbox|gates|idea|client` is four commands with one usage line.
      const [head, last] = [e.command.split(" ").slice(0, -1), e.command.split(" ").at(-1)!];
      // A description that points at another command ("poll gw status --json") names that command's flags.
      const own = e.text.replace(/\bgw [a-z].*$/gm, "");
      const flags = [...new Set([...own.matchAll(/(?<![\w-])(--[a-z][a-z-]*|-[a-zA-Z])\b/g)].map((m) => m[1]!))];
      return last.split("|").map((w) => ({ command: [...head, w].join(" "), flags }));
    });
}

/** The reference's text for one command: its `### gw …` section, else its Herdr table row. */
function section(doc: string, command: string): string | null {
  const lines = doc.split("\n");
  const at = lines.findIndex((l) => /^### /.test(l) && l.slice(4).split(", ").includes(`gw ${command}`));
  if (at >= 0) {
    const end = lines.findIndex((l, i) => i > at && /^#{2,3} /.test(l));
    return lines.slice(at, end < 0 ? undefined : end).join("\n");
  }
  return lines.find((l) => l.startsWith(`| \`gw ${command}\``) || l.startsWith(`| \`gw ${command} `)) ?? null;
}

/** Commands and flags `gw --help` names that the reference doesn't. */
function missing(help: string, doc: string): string[] {
  const gaps: string[] = [];
  for (const { command, flags } of usage(help)) {
    const text = section(doc, command);
    if (text === null) {
      // The plugin's internal hooks get a sentence under the Herdr table, not a row.
      if (!/^herdr (view|open-pane)$/.test(command) || !doc.includes(`\`gw ${command}\``)) gaps.push(`gw ${command}: no section`);
      continue;
    }
    for (const f of flags) if (!text.includes(f)) gaps.push(`gw ${command}: ${f}`);
  }
  return [...new Set(gaps)];
}

test("every command and flag in gw --help is documented in its own section of docs/reference/cli.mdx", () => {
  expect(usage(HELP).length).toBeGreaterThan(40);
  expect(missing(HELP, DOC)).toEqual([]);
});

test("the check catches a flag or command the reference leaves out", () => {
  const help = "Usage:\n  gw logs <client>/<play> [--tail]\n  gw frobnicate [--x]\n  gw herdr view                     internal\n";
  expect(missing(help, DOC)).toEqual(["gw logs: --tail", "gw frobnicate: no section"]);
  // A flag named only in another command's section doesn't count for this one.
  expect(missing("Usage:\n  gw wait <client>/<play> [--fix]\n", DOC)).toEqual(["gw wait: --fix"]);
});
