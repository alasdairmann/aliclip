"""Caption sync check: Parakeet on the rendered file's audio vs the caption cues the
helper burns in. Usage: python3 test/sync_check.py <rendered.mp4> <prep id>"""
import importlib.util, json, os, re, subprocess, sys, tempfile
H = os.path.expanduser("~/Library/Application Support/AliClip/aliclip_host.py")
spec = importlib.util.spec_from_file_location("host", H); h = importlib.util.module_from_spec(spec); spec.loader.exec_module(h)
h.send = lambda m: None
out, prep = sys.argv[1], sys.argv[2]
meta = json.load(open(os.path.join(h._prep_dir(prep), "prep.json")))
total = meta["duration"]
cues = h.caption_cues([[t - meta["t0"], w] for t, w in meta["words"] if -0.2 <= t - meta["t0"] < total], total)
wav = tempfile.mktemp(suffix=".wav"); h._to_wav(out, wav)
heard = h.transcribe_wav(wav, 0.0, 0); os.remove(wav)
norm = lambda s: re.sub(r"[^a-z0-9]", "", s.lower())
diffs = []
for a, b, txt in cues:
    first = norm(txt.split()[0])
    cands = [w for w in heard if norm(w["text"]) == first and abs(w["t"] - a) < 2.0]
    if cands:
        w = min(cands, key=lambda w: abs(w["t"] - a)); diffs.append(a - w["t"])
        if len(diffs) % 8 == 1: print(f"cue {a:6.2f}s '{txt}'  heard '{w['text']}' at {w['t']:6.2f}s  caption {'early' if a < w['t'] else 'late'} by {abs(a - w['t']):.2f}s")
diffs.sort()
print(f"{len(diffs)}/{len(cues)} cues matched; caption minus speech: median {diffs[len(diffs)//2]:+.2f}s, "
      f"10th {diffs[len(diffs)//10]:+.2f}s, 90th {diffs[len(diffs)*9//10]:+.2f}s (negative = caption shows first)")
