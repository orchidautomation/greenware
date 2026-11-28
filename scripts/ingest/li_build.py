"""Dedupe raw LinkedIn pages into a corpus (jsonl) and print author stats.

Usage: python3 li_build.py <rawdir> <out_jsonl>
"""
import json, glob, os, sys, re, collections

rawdir, out = sys.argv[1], sys.argv[2]
posts = {}
for path in sorted(glob.glob(os.path.join(rawdir, "*.json"))):
    d = json.load(open(path))
    src = d.get("query") or d.get("author_handle") or os.path.basename(path)
    res = d.get("result") or {}
    els = res.get("elements") or res.get("output", {}).get("posts") or []
    for e in els:
        pid = e.get("id")
        if not pid or not e.get("content"):
            continue
        a = e.get("author") or {}
        eng = e.get("engagement") or {}
        rec = posts.get(pid) or {
            "id": pid,
            "url": e.get("linkedinUrl"),
            "date": (e.get("postedAt") or {}).get("date"),
            "author": a.get("name"),
            "author_handle": a.get("publicIdentifier") or a.get("universalName"),
            "author_type": a.get("type"),
            "author_info": a.get("info"),
            "likes": eng.get("likes", 0) or 0,
            "comments": eng.get("comments", 0) or 0,
            "shares": eng.get("shares", 0) or 0,
            "content": e["content"],
            "matched": [],
        }
        if src not in rec["matched"]:
            rec["matched"].append(src)
        posts[pid] = rec

# relevance: must mention clay or gtm/claude/agent terms
pat = re.compile(r"\b(clay|claygent|gtm|go-to-market|claude|codex|workflow|enrich|outbound|signal)\b", re.I)
kept = [p for p in posts.values() if pat.search(p["content"])]
for p in kept:
    p["score"] = p["likes"] + 3 * p["comments"] + 5 * p["shares"]
    c = p["content"].lower()
    p["mentions_workflows"] = bool(re.search(r"clay\W+workflows?|workflows? (in|on) clay|clay cli|clay plugin|agent plugin", c))
kept.sort(key=lambda p: -p["score"])
with open(out, "w") as f:
    for p in kept:
        f.write(json.dumps(p) + "\n")

print(f"raw unique {len(posts)}, kept {len(kept)}, workflow-mentions {sum(p['mentions_workflows'] for p in kept)}")
auth = collections.Counter()
auth_wf = collections.Counter()
eng = collections.Counter()
for p in kept:
    if p["author_type"] == "company":
        continue
    k = (p["author"], p["author_handle"])
    auth[k] += 1
    eng[k] += p["score"]
    if p["mentions_workflows"]:
        auth_wf[k] += 1
print("\nTOP AUTHORS by workflow-mention posts:")
for k, n in auth_wf.most_common(40):
    print(f"  {n:3d} wf / {auth[k]:3d} posts / eng {eng[k]:6d}  {k[0]}  ({k[1]})")
print("\nTOP AUTHORS by total engagement (>=3 posts):")
for k, v in eng.most_common(60):
    if auth[k] >= 3:
        print(f"  eng {v:6d} / {auth[k]:3d} posts  {k[0]}  ({k[1]})")
