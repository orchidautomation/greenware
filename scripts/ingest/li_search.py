"""Run LinkedIn post keyword searches through treg (harvestapi) and save raw pages.

Usage: python3 li_search.py <outdir> <pages> <query> [<query> ...]
Prints a running cost total. Each page = up to 50 posts.
"""
import json, subprocess, sys, os, re, concurrent.futures as cf

outdir, pages, queries = sys.argv[1], int(sys.argv[2]), sys.argv[3:]
os.makedirs(outdir, exist_ok=True)

def slug(s):
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:60]

def run(q, page):
    path = os.path.join(outdir, f"search__{slug(q)}__p{page}.json")
    if os.path.exists(path):
        return q, page, 0, "cached"
    cmd = ["treg", "--json", "call", "harvestapi.linkedin.post.search",
           "--query", f"search={q}", "--query", "sortBy=relevance",
           "--query", "scrapePostedLimit=year", "--query", f"page={page}"]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    try:
        d = json.loads(p.stdout)
    except Exception:
        return q, page, 0, f"parse-fail: {p.stdout[:200]} {p.stderr[:200]}"
    cost = (d.get("_treg") or {}).get("charged_micro") or 0
    n = len((d.get("result") or {}).get("elements") or [])
    with open(path, "w") as f:
        json.dump({"query": q, "page": page, **d}, f)
    return q, page, cost, f"{n} posts"

jobs = [(q, p) for q in queries for p in range(1, pages + 1)]
total = 0
with cf.ThreadPoolExecutor(max_workers=4) as ex:
    for q, page, cost, msg in ex.map(lambda a: run(*a), jobs):
        total += cost
        print(f"{q!r} p{page}: {msg} (${cost/1e6:.4f}; total ${total/1e6:.4f})", flush=True)
print(f"TOTAL ${total/1e6:.4f}")
