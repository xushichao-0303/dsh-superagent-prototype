import sys, json, os
for p in sys.argv[1:]:
    inp = cache = out = 0
    n = 0
    proc = os.popen("zstd -dc \"%s\"" % p)
    for line in proc:
        if '"usage"' not in line: continue
        try: o = json.loads(line)
        except: continue
        if o.get("type") != "assistant/message": continue
        d = o.get("data") or {}
        u = d.get("usage") or (d.get("message") or {}).get("usage") or {}
        if not u: continue
        n += 1
        inp += u.get("inputTokens", 0); cache += u.get("cacheReadTokens", 0); out += u.get("outputTokens", 0)
    total = inp + cache
    print("%s steps=%d input=%d cacheRead=%d output=%d hit=%.2f%%" % (os.path.basename(os.path.dirname(p)), n, inp, cache, out, 100*cache/total if total else 0))