/**
 * Whether git keeps this factory's logins, secret and client data out of commits (ORCHID-757). Git itself is asked, on a
 * sample path for each kind, because reading the lines of .gitignore says yes when a later line, a .gitignore further
 * down, or a link in its place has let them back in. `gw doctor` says what git would commit; `gw doctor --fix` adds
 * lines, changes nothing a person wrote, and names the line at fault when adding can't help.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commented } from "../core/comments.ts";
import { diskProblem } from "../core/disk.ts";
import { addMissingIgnores, type Factory, listClients, loadClient, loadFactory, loginFolder, missingIgnores } from "../core/factory.ts";
import { playDirs } from "../core/play.ts";
import { printable, shellArg } from "../core/printable.ts";
import type { Check } from "./doctor.ts";
import { decided, git } from "./git-asked.ts";
import { hideOldLogs, privateFiles } from "./private-files.ts";

const NAME = "factory .gitignore";

interface Sample {
  path: string;
  /** The .gitignore line that keeps it out. */
  pattern: string;
  /** A login or the signing secret: anyone who has it can act as the client or as gw. */
  key?: boolean;
  /** For a login folder no line can keep out (it holds the client's other files): the client.yaml that names it. */
  yaml?: string;
}

const CLIENT: readonly Sample[] = [
  { path: ".clay/session.json", pattern: "clients/*/.clay/", key: true },
  { path: ".clay-login/session.json", pattern: "clients/*/.clay*/", key: true },
  { path: "clay-login/session.json", pattern: "clients/*/clay-login/", key: true },
  { path: "gold/closed_won.csv", pattern: "clients/*/gold/" },
  { path: "suppression/customers.csv", pattern: "clients/*/suppression/" },
  { path: "reps/reps.json", pattern: "clients/*/reps/" },
  { path: "ledger.jsonl", pattern: "clients/*/ledger.jsonl" },
  { path: "client.yaml.1.2.tmp", pattern: "*.tmp" },
];
const PLAY: readonly Sample[] = [
  { path: "deliverables/accounts.csv", pattern: "plays/*/*/deliverables/*.csv" },
  { path: "deliverables/results.json", pattern: "plays/*/*/deliverables/results.json" },
  { path: "results.json", pattern: "plays/*/*/results.json" },
  { path: ".table-export-x/runs.csv", pattern: "plays/*/*/.table-export-*/" },
  { path: "test-rows/start.json", pattern: "plays/*/*/test-rows/" },
  { path: "build/node.json", pattern: "plays/*/*/build/*" },
  { path: "evidence/run.json", pattern: "plays/*/*/evidence/" },
  { path: "notes/people.jsonl", pattern: "plays/*/*/*/**/*.jsonl" },
  { path: "people.jsonl", pattern: "plays/*/*/[!e]*.jsonl" },
  { path: "enriched.jsonl", pattern: "plays/*/*/e[!v]*.jsonl" },
  { path: ".greenware/context.md", pattern: "plays/*/*/.greenware/" },
  { path: "state.json.1.2.tmp", pattern: "*.tmp" },
];
/** Lists of people and companies, wherever someone put them. */
const LISTS: readonly Sample[] = [
  ...[["closed-won.csv", "*.[cC][sS][vV]"], ["LEADS.CSV", "*.[cC][sS][vV]"], ["leads.csv.bak", "*.[cC][sS][vV].*"], ["leads.tsv", "*.[tT][sS][vV]"], ["leads.xls", "*.[xX][lL][sS]"], ["leads.XLSX", "*.[xX][lL][sS][xXmMbB]"], ["leads.numbers", "*.numbers"], ["leads.ndjson", "*.ndjson"], ["leads.parquet", "*.parquet"]].map(([path, pattern]) => ({ path: path!, pattern: pattern! })),
  ...["results", "rows", "records", "people", "contacts", "leads", "accounts"].flatMap((word) => [{ path: `new-${word}.json`, pattern: `*${word}.json` }, { path: `${word}-2026-01.json`, pattern: `*${word}[-_.0-9]*[0-9].json` }]),
];
const FACTORY: readonly Sample[] = [
  { path: ".greenware/secret", pattern: ".greenware/", key: true },
  { path: "onboarding/acme/page.html", pattern: "onboarding/" },
  { path: "prereqs/setup.sh", pattern: "prereqs/" },
  { path: ".env", pattern: ".env", key: true },
  { path: ".env.local", pattern: ".env.*", key: true },
];

/** One path of every kind, for each client and play there is and for the next one. */
function samples(f: Factory): Sample[] {
  const under = (dir: string, all: readonly Sample[]) => all.map((s) => ({ ...s, path: `${dir}/${s.path}` }));
  const clients = listClients(f);
  const own = clients.flatMap((id): Sample[] => {
    let folder: string | null;
    try {
      folder = loginFolder(f, loadClient(f, id));
    } catch {
      return []; // a client.yaml that can't be read is doctor's own line
    }
    if (folder === null || /^clients\/[^/]+\/(?:\.clay|clay-login)$/.test(folder)) return []; // outside, or in CLIENT
    const home = `clients/${id}`;
    if (folder === "" || folder === home || home.startsWith(`${folder}/`)) return [{ path: `${folder && `${folder}/`}session.json`, pattern: "", key: true, yaml: `${home}/client.yaml` }];
    return [{ path: `${folder}/session.json`, pattern: /^clients\/[^/]+\/\.clay/.test(folder) ? "clients/*/.clay*/" : `${folder.replace(/[\\*?[\]!# ]/g, "\\$&")}/`, key: true }];
  });
  return [
    ...FACTORY,
    ...["", "out/", "clients/any-client/", "clients/any-client/research/", "plays/any-client/any-play/", "plays/any-client/any-play/notes/"].flatMap((dir) => LISTS.map((s) => ({ ...s, path: `${dir}${s.path}` }))),
    ...["any-client", ...clients].flatMap((id) => under(`clients/${id}`, CLIENT)),
    ...["any-client/any-play", ...playDirs(f).map((r) => `${r.client}/${r.id}`)].flatMap((ref) => under(`plays/${ref}`, PLAY)),
    ...own,
  ];
}

/** The record of what was built, which a person's own `build/` line keeps out: `!` can't let a file back in under a folder that is ignored. */
const BUILT = "plays/any-client/any-play/build/graph.json";

interface Exposed {
  /** The line that keeps the record of what was built out of git, when one does. */
  keepsOut: string | null;
  /** The factory is in a git repository now, so the next commit is at stake. */
  inGit: boolean;
  key: boolean;
  /** Lines that adding to the factory's .gitignore puts right. */
  missing: string[];
  /** What a person has to change, one sentence each. */
  byHand: string[];
}

/** What git would commit and must not. */
function exposed(f: Factory): Exposed {
  const scratch = mkdtempSync(join(tmpdir(), "gw-ignore-"));
  try {
    readFileSync(join(f.root, ".gitignore")); // a folder or a file without permission: the caller says so
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      rmSync(scratch, { recursive: true, force: true });
      throw e;
    }
  }
  try {
    const inGit = git(f.root, ["rev-parse", "--is-inside-work-tree"])?.trim() === "true";
    const all = samples(f);
    const paths = [...all.map((s) => s.path), BUILT];
    // Not in git yet: an empty repository answers what git would do once it is.
    const empty = join(scratch, "repo", ".git");
    const rules = git(scratch, ["init", "-q", "repo"]) === null ? null : decided(f.root, paths, inGit ? undefined : empty);
    if (!rules) return { inGit, key: false, missing: missingIgnores(f.root), byHand: [], keepsOut: null }; // no git to ask
    const open = all.filter((s) => {
      const rule = rules.get(s.path);
      return !rule || rule.pattern.startsWith("!");
    });
    const missing = new Set<string>();
    const byHand = new Set<string>();
    for (const s of open) {
      if (s.yaml) {
        byHand.add(`${s.yaml} keeps the client's Clay login among its other files (clayConfigHome); give it a folder of its own, such as .clay, and sign in again`);
        continue;
      }
      const at = letIn(f.root, join(scratch, "tree"), empty, s.path);
      if (at) byHand.add(`delete line ${at.line} of ${printable(at.file)} (${printable(at.pattern)}), which lets git commit ${printable(dirname(s.path) === "." ? s.path : at.dir)}`);
      else missing.add(s.pattern); // never there, or undone in the factory's own file, where a line at the end wins
    }
    if (isLink(f.root)) byHand.add(".gitignore is a link, and git doesn't read one through a link: put the file itself there, then run gw doctor --fix");
    const built = rules.get(BUILT);
    // Said once the factory's own lines are there: the one that lets it in is among them.
    const keepsOut = built && !built.pattern.startsWith("!") && !missing.size ? `line ${built.line} of ${printable(built.file)} (${printable(built.pattern)})` : null;
    return { inGit, key: open.some((s) => s.key), missing: [...missing], byHand: [...byHand], keepsOut };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const isLink = (root: string) => lstatSync(join(root, ".gitignore"), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

/**
 * The `!` line that lets `path` in, when it is in a .gitignore below the factory's own. Git names it only when asked about a folder that exists, so it
 * is asked in a copy that has the .gitignore files on the way to `path`, and its folders, and nothing else.
 */
function letIn(root: string, tree: string, gitDir: string, path: string): { file: string; line: number; pattern: string; dir: string } | null {
  const parts = path.split("/");
  const dirs = parts.map((_, i) => parts.slice(0, i).join("/"));
  if (!dirs.slice(1).some((dir) => existsSync(join(root, dir, ".gitignore")))) return null;
  mkdirSync(join(tree, dirs.at(-1)!), { recursive: true });
  for (const dir of dirs) {
    const from = join(root, dir, ".gitignore");
    if (lstatSync(from, { throwIfNoEntry: false })?.isFile()) copyFileSync(from, join(tree, dir, ".gitignore"));
  }
  const ways = [...dirs.slice(1), path];
  const rules = decided(tree, ways, gitDir);
  for (const dir of ways.reverse()) {
    const rule = rules?.get(dir);
    if (rule?.pattern.startsWith("!")) return rule.file === ".gitignore" ? null : { ...rule, dir };
  }
  return null;
}

/** The folders logins are kept in under a name of their own. */
const loginFolders = (f: Factory) => [...new Set(samples(f).filter((s) => s.key && !s.yaml && s.pattern.endsWith("/") && !s.pattern.includes("*")).map((s) => s.path.slice(0, s.path.lastIndexOf("/"))))];

/** Null when git keeps everything out. A login or secret git would commit is a failure; the rest is a note, and so is all of it while the factory isn't in git. */
export function ignoreLinesCheck(f: Factory): Check | null {
  let x: Exposed;
  let had: string[] = [];
  let holds: ReturnType<typeof privateFiles> = { files: [], waiting: [], logs: [], keys: [], generated: [], people: [] };
  try {
    x = exposed(f);
    if (x.inGit) holds = privateFiles(f, loginFolders(f));
    had = holds.files.filter((t) => t.why === "login").map((t) => t.path);
  } catch (e) {
    const path = join(f.root, ".gitignore");
    const refused = diskProblem(e as Error, [f.root]);
    return {
      name: NAME,
      ok: false,
      detail: refused ? refused.message : `${path} can't be read, so git may commit files that hold client data or logins: ${(e as Error).message}`,
      fix: refused ? commented("gw doctor", "again, once that is done") : `restore ${path} from git, or move it aside, then run gw doctor --fix`,
    };
  }
  const { missing, byHand, keepsOut } = x;
  const { logs } = holds;
  // A key comes first and whole: it works for whoever reads it, until it is revoked.
  const { keys, generated, people } = holds;
  const others = holds.files.filter((t) => t.why !== "login" && t.why !== "a key");
  const waiting = holds.waiting.filter((t) => t.why !== "a key");
  if (!missing.length && !byHand.length && !holds.files.length && !holds.waiting.length && !logs.length && !generated.length && !people.length && !keepsOut) return null;
  const detail = [
    ...(keys.length ? [`${keys.length === 1 ? "a file holds a key" : `${keys.length} files hold a key`} git has or would commit: ${keys.map(printable).join(", ")}. Whoever can read the repository, or its history, has it: revoke it where it was made, then use a new one`] : []),
    ...(missing.length ? [`git would commit files that hold client data or logins, because ${missing.length === 1 ? "a line is" : `${missing.length} lines are`} missing or undone further down: ${missing.map(printable).join(", ")}`] : []),
    ...(byHand.length ? [`${missing.length ? "and by hand: " : "git would commit files that hold client data or logins: "}${byHand.join("; ")}`] : []),
    ...(had.length ? [`git already has ${had.length === 1 ? "a file" : `${had.length} files`} of a login or secret, which ignoring doesn't take out: ${printable(had[0]!)}${had.length > 1 ? ", …" : ""} (if it was ever pushed, sign in again too)`] : []),
    ...(others.length ? [`git already has ${others.length === 1 ? "a file" : `${others.length} files`} with private data in: ${others.slice(0, 5).map((t) => `${printable(t.path)} (${t.why})`).join(", ")}${others.length > 5 ? `, and ${others.length - 5} more` : ""}`] : []),
    ...(waiting.length ? [`git would commit ${waiting.length === 1 ? "a file" : `${waiting.length} files`} with private data in: ${waiting.slice(0, 5).map((t) => `${printable(t.path)} (${t.why})`).join(", ")}${waiting.length > 5 ? `, and ${waiting.length - 5} more` : ""}`] : []),
    ...(logs.length ? [`${logs.length === 1 ? "an event log" : `${logs.length} event logs`} in git ${logs.length === 1 ? "was" : "were"} written before gw left private data out: ${logs.slice(0, 5).map(printable).join(", ")}${logs.length > 5 ? ", …" : ""}`] : []),
    ...(generated.length ? [`${generated.length === 1 ? "a file has" : `${generated.length} files have`} a value that looks generated: check whether it's a key: ${generated.slice(0, 5).map(printable).join(", ")}${generated.length > 5 ? `, and ${generated.length - 5} more` : ""}`] : []),
    ...(people.length ? [`${people.length === 1 ? "a file" : `${people.length} files`} can name people or companies a play reaches or leaves out, so this repository has to be private: ${people.slice(0, 5).map(printable).join(", ")}${people.length > 5 ? `, and ${people.length - 5} more` : ""}`] : []),
    ...(keepsOut ? [`${keepsOut} keeps each play's build/graph.json, gw's record of what was built, out of git; it holds no private data`] : []),
  ].join("; ");
  // The files stay where they are; git only stops following them. What it recorded before stays in its history.
  const untrack = [...new Set([...had.map(dirname), ...others.map((t) => t.path)])];
  // A file no line of the factory's matches needs one of its own, or the next `git add -A` takes it again.
  const own = [...others, ...waiting].filter((t) => t.why === "people's contacts" || t.why === "a list of companies").map((t) => t.path).slice(0, 5);
  const ownLines = own.length ? `printf '%s\\n' ${own.map((p) => shellArg(`/${p.replace(/[\\*?[\]!# ]/g, "\\$&")}`)).join(" ")} >> ${shellArg(join(f.root, ".gitignore"))}` : "";
  const keyed = keys.find((path) => !logs.includes(path));
  const fix = isLink(f.root)
    ? copyInPlace(f.root)
    : missing.length
      ? commented("gw doctor --fix", `adds the missing lines at the end${logs.length ? " and takes the private data out of those event logs" : ""}, with the other fixes gw doctor lists`)
      : byHand.length
        ? `${byHand[0]!.replace(/, which lets .*/, "")}, then run gw doctor again`
        : untrack.length
          ? `${ownLines && `${ownLines} && `}git -C ${shellArg(f.root)} rm -r --cached -- ${untrack.slice(0, 5).map(shellArg).join(" ")} && git -C ${shellArg(f.root)} commit -m "stop tracking ${had.length ? "logins" : "private data"}"${untrack.length > 5 ? "   # the first 5; run gw doctor again for the rest" : ""}`
          : logs.length
            ? commented("gw doctor --fix", "takes the private data out of those event logs, then commit them")
            : ownLines
              ? ownLines
              : keyed
                ? keyAdvice(keyed)
                : generated.length
                  ? CHECK_GENERATED
                  : !keepsOut
                    ? PRIVATE_REPOSITORY
                    : `take ${keepsOut} out, or make it name the folder you mean, such as /build/`;
  return { name: NAME, ok: x.inGit && (x.key || had.length > 0 || keys.length > 0) ? false : null, detail, fix };
}

const CHECK_GENERATED = "open the file and look at its long mixed values: an id, such as a sheet's, a base's or a list's, can stay. If one is a key, change it where it was made";
const PRIVATE_REPOSITORY = "nothing to change in the files: keep the repository private, and give access only to people who may see who the client contacts";

/**
 * What to do about a key in a file git has. gw signs its own records and an approval covers a play's files, so changing
 * one by hand stops the play; the key is worthless once it is revoked, and that is the fix for the history too.
 */
function keyAdvice(path: string): string {
  if (/^plays\/|^clients\/[^/]+\/audience-recipes\.json$/.test(path)) return `revoke the key where it was made and put a new one in Clay; leave ${printable(path)} as it is, because gw signed it or an approval covers it (a snapshot.json is written without keys the next time Build runs)`;
  return `revoke the key where it was made, then take it out of ${printable(path)} by hand and commit that`;
}

function copyInPlace(root: string): string {
  const path = join(root, ".gitignore");
  return `cp ${shellArg(path)} ${shellArg(`${path}.new`)} && mv ${shellArg(`${path}.new`)} ${shellArg(path)}`;
}

/** What `gw doctor --fix` did about it, for a person. Null when there was nothing to do. */
export function ignoreLinesFixed(root: string): string | null {
  const f = loadFactory(root);
  const { missing } = exposed(f);
  const lines: string[] = [];
  if (missing.length) {
    const added = addMissingIgnores(root, missing);
    lines.push(`✓ Added ${added.length} line${added.length === 1 ? "" : "s"} to .gitignore: ${added.map(printable).join(", ")}`);
  }
  if (git(root, ["rev-parse", "--is-inside-work-tree"])?.trim() === "true") lines.push(...hideOldLogs(f));
  // Asked again: what is still open needs a person.
  const left = exposed(f);
  for (const what of [...left.byHand, ...left.missing.map((p) => `${printable(p)} is in .gitignore now, and git still doesn't follow it`)]) lines.push(`✗ .gitignore: ${what}`);
  return lines.length ? lines.join("\n") : null;
}
