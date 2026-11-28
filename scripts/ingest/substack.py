"""Pull a Substack publication's full archive (public text) via its JSON API.

Usage: python3 substack.py <outdir> <base_url> [<base_url> ...]
Writes <outdir>/<host>/<slug>.md with title, date, url and body as text.
"""
import json, sys, os, re, time, html, urllib.request, urllib.parse

outdir, bases = sys.argv[1], sys.argv[2:]
UA = {"User-Agent": "Mozilla/5.0 (research archive)"}

def get(url):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode())

def strip_html(h):
    h = re.sub(r"(?is)<(script|style).*?</\1>", "", h or "")
    h = re.sub(r"(?i)<br\s*/?>|</p>|</h\d>|</li>", "\n", h)
    h = re.sub(r"(?i)<li[^>]*>", "- ", h)
    h = re.sub(r"<[^>]+>", "", h)
    return re.sub(r"\n{3,}", "\n\n", html.unescape(h)).strip()

for base in bases:
    base = base.rstrip("/")
    host = urllib.parse.urlparse(base).netloc
    d = os.path.join(outdir, host)
    os.makedirs(d, exist_ok=True)
    n, total = 0, 0
    slugs = []
    try:
        req = urllib.request.Request(base + "/sitemap.xml", headers=UA)
        xml = urllib.request.urlopen(req, timeout=60).read().decode()
        locs = re.findall(r"<loc>([^<]+)</loc>", xml)
        subs = [l for l in locs if l.endswith(".xml")]
        for sm in subs:
            xml2 = urllib.request.urlopen(urllib.request.Request(sm, headers=UA), timeout=60).read().decode()
            locs += re.findall(r"<loc>([^<]+)</loc>", xml2)
        slugs = sorted({l.split("/p/")[1].strip("/") for l in locs if "/p/" in l})
    except Exception as e:
        print(host, "sitemap fail", e)
    for slug in slugs:
        path = os.path.join(d, slug + ".md")
        total += 1
        if os.path.exists(path):
            continue
        try:
            post = get(f"{base}/api/v1/posts/{slug}")
        except Exception:
            continue
        body = strip_html(post.get("body_html") or "") or (post.get("truncated_body_text") or post.get("description") or "")
        with open(path, "w") as f:
            f.write(f"# {post.get('title')}\n\n- url: {post.get('canonical_url') or base + '/p/' + slug}\n"
                    f"- date: {post.get('post_date')}\n- audience: {post.get('audience')}\n"
                    f"- subtitle: {post.get('subtitle') or ''}\n\n{body}\n")
        n += 1
        time.sleep(2.5)
    print(f"{host}: {total} posts listed, {n} new saved", flush=True)
