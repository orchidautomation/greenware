"""Walk `clay <cmd> --help` recursively and write one markdown reference.

Usage: python3 cli_tree.py <path-to-clay-dist-index.js> <out.md>
"""
import subprocess, sys, re

cli, out = sys.argv[1], sys.argv[2]
seen, chunks = set(), []

def helptext(path):
    p = subprocess.run(["node", cli, *path, "--help"], capture_output=True, text=True, timeout=30)
    return (p.stdout or p.stderr)

def subcommands(txt):
    m = re.search(r"\nCommands:\n(.*?)(\n\S|\Z)", txt, re.S)
    if not m:
        return []
    names = []
    for line in m.group(1).splitlines():
        mm = re.match(r"^  ([a-z][a-z0-9-]*)\b", line)
        if mm and mm.group(1) != "help":
            names.append(mm.group(1))
    return names

def walk(path):
    key = " ".join(path)
    if key in seen or len(path) > 4:
        return
    seen.add(key)
    txt = helptext(path)
    chunks.append(f"## clay {key}\n\n```\n{txt.strip()}\n```\n")
    for s in subcommands(txt):
        walk(path + [s])

walk([])
with open(out, "w") as f:
    f.write("# Clay CLI reference (generated from `clay --help`, @clay-run/cli)\n\n")
    f.write("\n".join(chunks))
print(len(chunks), "commands")
