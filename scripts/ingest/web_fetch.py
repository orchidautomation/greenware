"""Fetch pages via treg.web.extract and save markdown.

Usage: python3 web_fetch.py <outdir> <url> [<url> ...]   (or urls on stdin with '-')
"""
import json, subprocess, sys, os, re, concurrent.futures as cf

outdir = sys.argv[1]
urls = sys.argv[2:]
if urls == ["-"]:
    urls = [u.strip() for u in sys.stdin if u.strip()]
os.makedirs(outdir, exist_ok=True)

def slug(u):
    u = re.sub(r"^https?://(www\.)?", "", u)
    return re.sub(r"[^a-zA-Z0-9]+", "-", u).strip("-")[:120]

def fetch(u):
    path = os.path.join(outdir, slug(u) + ".md")
    if os.path.exists(path):
        return u, 0, os.path.getsize(path), "cached"
    p = subprocess.run(["treg", "--json", "call", "treg.web.extract", "--method", "POST",
                        "--header", "X-Treg-Route-Max-Cost: 0.02",
                        "--data", json.dumps({"url": u})], capture_output=True, text=True, timeout=180)
    try:
        d = json.loads(p.stdout)
    except Exception:
        return u, 0, 0, f"parse-fail {p.stderr[:150]}"
    cost = (d.get("_treg") or {}).get("charged_micro") or 0
    pages = ((d.get("result") or {}).get("output") or {}).get("pages") or []
    md = "\n\n".join(pg.get("markdown") or "" for pg in pages)
    if not md.strip():
        return u, cost, 0, "empty"
    with open(path, "w") as f:
        f.write(f"<!-- source: {u} -->\n\n{md}")
    return u, cost, len(md), "ok"

total = 0
with cf.ThreadPoolExecutor(max_workers=6) as ex:
    for u, cost, n, msg in ex.map(fetch, urls):
        total += cost
        print(f"{msg:10s} {n:8d}B ${cost/1e6:.4f}  {u}", flush=True)
print(f"TOTAL ${total/1e6:.4f}")
