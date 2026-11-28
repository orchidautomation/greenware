"""YouTube search -> transcripts via treg.

Usage: python3 yt.py <outdir> <max_videos> <query> [<query> ...]
Saves <outdir>/index.json (all hits) and <outdir>/<video_id>.md transcripts.
"""
import json, subprocess, sys, os, re, concurrent.futures as cf

outdir, max_videos, queries = sys.argv[1], int(sys.argv[2]), sys.argv[3:]
os.makedirs(outdir, exist_ok=True)
spent = 0

def call(args):
    p = subprocess.run(["treg", "--json", "call", *args], capture_output=True, text=True, timeout=180)
    try:
        return json.loads(p.stdout)
    except Exception:
        return {}

idx_path = os.path.join(outdir, "index.json")
index = json.load(open(idx_path)) if os.path.exists(idx_path) else {}

def search(q):
    d = call(["treg.youtube.search.videos", "--method", "POST", "--data", json.dumps({"q": q})])
    vids = (((d.get("result") or {}).get("output") or {}).get("videos")) or []
    return q, vids, (d.get("_treg") or {}).get("charged_micro") or 0

with cf.ThreadPoolExecutor(4) as ex:
    for q, vids, c in ex.map(search, queries):
        spent += c
        for v in vids:
            vid = v.get("video_id")
            if vid and vid not in index:
                index[vid] = {"title": v.get("title"), "author": v.get("author"), "views": v.get("number_of_views"),
                              "length": v.get("video_length"), "published": v.get("published_time"), "query": q}
        print(f"search {q!r}: {len(vids)} (${c/1e6:.4f})", flush=True)
json.dump(index, open(idx_path, "w"), indent=1)

rel = re.compile(r"clay|claygent|gtm|go.to.market|claude|outbound|enrich|kiln|sculpt|agent", re.I)
cands = [(k, v) for k, v in index.items() if rel.search((v["title"] or "") + " " + (v["author"] or ""))]
cands.sort(key=lambda kv: -(kv[1].get("views") or 0))
cands = cands[:max_videos]
print(f"{len(index)} unique videos, {len(cands)} selected for transcripts", flush=True)

def transcript(kv):
    vid, meta = kv
    path = os.path.join(outdir, f"{vid}.md")
    if os.path.exists(path):
        return vid, 0, "cached"
    url = f"https://www.youtube.com/watch?v={vid}"
    d = call(["scrapecreators.x.v1-youtube-video-transcript", "--query", f"url={url}", "--query", "language=en"])
    cost = (d.get("_treg") or {}).get("charged_micro") or 0
    r = d.get("result") or {}
    text = r.get("transcript_only_text") or ""
    if not text and isinstance(r.get("transcript"), list):
        text = " ".join(seg.get("text", "") for seg in r["transcript"])
    if not text:
        return vid, cost, "no-transcript"
    with open(path, "w") as f:
        f.write(f"# {meta['title']}\n\n- url: {url}\n- channel: {meta['author']}\n- views: {meta['views']}\n"
                f"- length: {meta['length']}\n- published: {meta['published']}\n\n{text}\n")
    return vid, cost, f"{len(text)} chars"

with cf.ThreadPoolExecutor(4) as ex:
    for vid, c, msg in ex.map(transcript, cands):
        spent += c
        print(f"transcript {vid}: {msg} (${c/1e6:.4f}; total ${spent/1e6:.4f})", flush=True)
print(f"TOTAL ${spent/1e6:.4f}")
