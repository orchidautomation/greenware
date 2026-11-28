"""Pull recent posts for LinkedIn authors via treg harvestapi.linkedin.user.posts.

Usage: python3 li_authors.py <outdir> <max_pages> <handle> [<handle> ...]
Follows paginationToken. Saves each page as author__<handle>__p<n>.json.
"""
import json, subprocess, sys, os, concurrent.futures as cf

outdir, max_pages, handles = sys.argv[1], int(sys.argv[2]), sys.argv[3:]
os.makedirs(outdir, exist_ok=True)

def pull(h):
    total, n_posts, token = 0, 0, None
    for page in range(1, max_pages + 1):
        path = os.path.join(outdir, f"author__{h}__p{page}.json")
        if os.path.exists(path):
            d = json.load(open(path))
        else:
            cmd = ["treg", "--json", "call", "harvestapi.linkedin.user.posts",
                   "--query", f"profilePublicIdentifier={h}", "--query", f"page={page}",
                   "--query", "scrapePostedLimit=year"]
            if token:
                cmd += ["--query", f"paginationToken={token}"]
            p = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
            try:
                d = json.loads(p.stdout)
            except Exception:
                return h, total, n_posts, f"parse-fail p{page}: {p.stderr[:200]}"
            d["author_handle"] = h
            json.dump(d, open(path, "w"))
            total += (d.get("_treg") or {}).get("charged_micro") or 0
        res = d.get("result") or {}
        els = res.get("elements") or []
        n_posts += len(els)
        token = (res.get("pagination") or {}).get("paginationToken")
        if not els or not token:
            break
    return h, total, n_posts, "ok"

grand = 0
with cf.ThreadPoolExecutor(max_workers=4) as ex:
    for h, cost, n, msg in ex.map(pull, handles):
        grand += cost
        print(f"{h}: {n} posts, ${cost/1e6:.4f} ({msg}); running ${grand/1e6:.4f}", flush=True)
print(f"TOTAL ${grand/1e6:.4f}")
