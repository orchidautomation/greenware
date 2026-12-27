/**
 * The map a factory carries for any agent that opens it (ORCHID-753): AGENTS.md, and a CLAUDE.md that points to it. Each
 * is written once and never replaced: a file that is there is the person's.
 */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./fsutil.ts";

export const GUIDE_FILE = "AGENTS.md";
export const GUIDE_POINTER = "CLAUDE.md";

export const FACTORY_GUIDE = `# This is a Greenware factory

It holds the Clay plays built for one or more clients, and what each one taught. Greenware (\`gw\`) runs the plays; people approve them. If gw started you as a stage of a play, your stage's instructions come first and this page is only background.

## Find your way

| Where | What it is |
|---|---|
| \`index/<client>/<play>.md\` | One short page per play: whether it is live, what it does, audiences, cost, who approved it, where to read more. **Start here.** |
| \`clients/<client>/CLAUDE.md\` | Who the client is |
| \`clients/<client>/standards.md\`, \`decisions.md\` | Rules and choices every play of the client follows |
| \`clients/<client>/answers.md\`, \`audiences.md\` | Facts and audiences earlier plays established, ready to reuse |
| \`clients/<client>/lessons/<play>.md\` | What to carry forward from a play: choices, corrections, problems and what solved them |
| \`plays/<client>/<play>/\` | One play: \`idea.md\` (what was asked), \`spec.md\` and \`plan.md\` (why it is built this way), \`approvals/\` (who agreed to what), \`verification.md\` (what was tested), \`published.json\` (what went live), \`deliverables/README.md\` (how it works and how to run it) |
| \`blueprints/\` | This factory's own reusable designs, when it has any |

## Answer common questions

- **What is live for a client?** \`grep -H "^- Now: live" index/<client>/*.md\`. That is what was published and when; git can't tell whether someone turned it off in Clay since. \`gw check <client>\` asks Clay.
- **Why was it built this way?** The play's \`spec.md\` and \`plan.md\`, then \`approvals/\` and \`feedback/\` for what people said.
- **What can I reuse?** \`answers.md\`, \`audiences.md\` and \`lessons/\` of the client.
- **Has something like this been built?** \`grep -ril "<word>" index/\`, then read the plays it names. A play still being worked on is on its own branch, \`greenware/<client>/<play>\`, and in its open pull request.

When you use a lesson, name it: \`lesson <play>#<number>\`.

## Don't edit these

gw signs or writes them, and refuses to run a play whose signed files were changed:

- signed: \`state.json\`, \`approvals/*.json\`, \`snapshot.json\`, \`setup.json\`, \`segment-count.json\`, \`search-size.json\`, \`made-events.json\` and \`next-time.json\` in a play, and \`audience-recipes.json\` and \`read-only-functions.json\` of a client
- written by gw: \`events.jsonl\`, \`published.json\`, \`build/graph.json\`, everything in \`index/\`, and \`answers.*\`, \`audiences.md\`, \`decisions.*\`, \`workspace.json\` and \`resources.json\` of a client

To change a play that is finished, start a new one: \`gw idea <client> "change <play>: …"\`. A person's approval at a gate is theirs alone: never approve one yourself.

Never commit what \`.gitignore\` keeps out: Clay logins, \`.greenware/\` (the signing secret), holdouts, suppression lists, and files of people or companies.

## Commits and pull requests

\`gw save\` shows whether plays are saved to git, and where. When they are, gw commits each play to its own branch, \`greenware/<client>/<play>\`, when its idea is accepted, at Gate A, at Gate B and when it is published, and keeps one draft pull request per play up to date. Don't commit play files yourself, and don't add commits to those branches. People merge the pull requests. gw never undoes a change made on GitHub: it leaves that file as it is there and says so. A play whose page in \`index/\` says "not saved" is whole only in the folder it ran in: don't go on with a copy of it from GitHub.

For anything else (a client's \`CLAUDE.md\`, a blueprint): make a branch, commit only the files you changed with a plain message ("acme: correct the ICP"), and open a pull request. \`gw client decide\` and \`gw client standard\` do that for you with \`--branch\`.
`;

/** The guide files that are gw's: a person's own AGENTS.md or CLAUDE.md isn't. */
export function guideFiles(root: string): string[] {
  const starts = (name: string, with_: string) => lstatSync(join(root, name), { throwIfNoEntry: false })?.isFile() === true && readFileSync(join(root, name), "utf8").startsWith(with_);
  return [...(starts(GUIDE_FILE, FACTORY_GUIDE.slice(0, FACTORY_GUIDE.indexOf("\n"))) ? [GUIDE_FILE] : []), ...(starts(GUIDE_POINTER, `Read [${GUIDE_FILE}](${GUIDE_FILE})`) ? [GUIDE_POINTER] : [])];
}

const there = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Writes the guide a factory lacks and returns the files written. With an AGENTS.md or CLAUDE.md of the person's own, that one is left alone. */
export function writeFactoryGuide(root: string): string[] {
  const wrote: string[] = [];
  const put = (name: string, text: string) => {
    if (there(join(root, name))) return;
    writeAtomic(join(root, name), text);
    wrote.push(name);
  };
  put(GUIDE_FILE, FACTORY_GUIDE);
  put(GUIDE_POINTER, `Read [${GUIDE_FILE}](${GUIDE_FILE}): the map of this factory.\n\n@${GUIDE_FILE}\n`);
  return wrote;
}
