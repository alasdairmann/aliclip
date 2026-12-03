#!/usr/bin/env python3
"""AliClip native messaging host.

Chrome starts this script when the extension connects. Messages are JSON with a
4-byte little-endian length prefix (Chrome native messaging). Each request has an
`id`; replies echo it. Long jobs also send `progress` messages.

Requests:
  ping                                   -> versions
  ytdlp   {url, start?, end?, title}     -> runs yt-dlp, saves MP4
  job_start  {job, tracks:[name,...]}    -> creates a temp folder for chunks
  job_chunk  {job, track, data(base64)}  -> appends bytes to that track's file
  job_finish {job, title, start?, end?, offsets?:{track: sec}, duration?}
                                         -> ffmpeg joins/trims, saves one MP4
  job_abort  {job}
  reveal  {path}                         -> shows the file in Finder
  yt_transcript {url, start?, end?, force_audio?}
                                         -> YouTube captions, else audio + Parakeet
  captions_transcript {format, texts, start?, end?}
                                         -> page captions (WebVTT / json3) -> paragraphs
  job_transcribe {job, start?, end?, offsets?, duration?}
                                         -> fetched audio -> Parakeet -> paragraphs
  file_transcribe {file:{path,start}, start?, end?}
                                         -> transcribes a video AliClip already saved
  save_text {title, start?, end?, text}  -> saves a transcript .txt
  social_prep {prep, url? | job+offsets+duration, start?, end?, context}
                                         -> Social edit: clip + words + generated title (cached)
  social_render {prep, title, captions}  -> 1080x1920 MP4 with title + captions
  social_title {prep}                    -> "{who} on {topic}" title from the Claude API (key in Keychain)
  social_tweet {prep}                    -> tweet draft: '{who} on {topic}:' + a word-for-word quote
  layers                                 -> what's installed: core, transcribe, social
  install_layer {layer}                  -> downloads and sets up 'transcribe' or 'social'

From Terminal (install.sh uses these):
  aliclip_host.py --status
  aliclip_host.py --install transcribe|social [--model-from DIR]

Chunks arrive as separate small messages (Chrome caps a single message to the
host at 64 MiB) and are written straight to disk, so nothing large is held in memory.
"""
import base64, json, os, re, shutil, struct, subprocess, sys, threading, time, traceback

VERSION = "1.7.0"
# Homebrew lives in /opt/homebrew on Apple silicon and /usr/local on Intel Macs.
BREW = next((d for d in ("/opt/homebrew/bin", "/usr/local/bin") if os.path.exists(os.path.join(d, "ffmpeg"))),
            "/opt/homebrew/bin")
YTDLP = os.path.join(BREW, "yt-dlp")
FFMPEG = os.path.join(BREW, "ffmpeg")
FFPROBE = os.path.join(BREW, "ffprobe")
OUT_DIR = os.path.expanduser("~/Downloads")  # straight into Downloads (no subfolder to hunt for)
WORK_DIR = os.path.expanduser("~/Library/Caches/AliClip")
SUPPORT_DIR = os.path.expanduser("~/Library/Application Support/AliClip")
MODELS_DIR = os.path.join(SUPPORT_DIR, "models")
# Python packages for the optional features go in AliClip's own folder (one per
# Python version, so a Homebrew Python upgrade simply asks for a reinstall).
PYLIB = os.path.join(SUPPORT_DIR, "python", "py%d.%d" % sys.version_info[:2])
if os.path.isdir(PYLIB):
    sys.path.insert(0, PYLIB)
ENV = dict(os.environ, PATH=f"{BREW}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")

_out_lock = threading.Lock()
_jobs = {}  # job id -> {"dir": path, "files": {track: fileobj}}


# ---------- cancelling ----------
# Each request runs with its id in a thread-local. Every process it starts (yt-dlp,
# ffmpeg, ...) is tracked under that id in its own process group, so a "cancel"
# message can stop the whole tree. Requests check `cancelled()` between steps.

_tl = threading.local()
_cancel_lock = threading.Lock()
_cancelled = set()  # request ids the extension cancelled
_procs = {}  # request id -> [Popen]


class Cancelled(Exception):
    pass


def cancelled(rid=None):
    rid = getattr(_tl, "rid", None) if rid is None else rid
    return rid is not None and rid in _cancelled


def check_cancel(rid=None):
    if cancelled(rid):
        raise Cancelled()


class _TrackedPopen(subprocess.Popen):
    def __init__(self, *a, **kw):
        rid = getattr(_tl, "rid", None)
        check_cancel(rid)
        kw.setdefault("start_new_session", True)
        super().__init__(*a, **kw)
        if rid is not None:
            with _cancel_lock:
                _procs.setdefault(rid, []).append(self)
            if cancelled(rid):  # cancel arrived while starting
                _kill(self)


subprocess.Popen = _TrackedPopen  # subprocess.run uses it too


def _kill(p):
    if p.poll() is not None:
        return
    try:
        os.killpg(p.pid, 15)
    except OSError:
        try:
            p.terminate()
        except OSError:
            pass


def cmd_cancel(msg):
    target = msg.get("target")
    with _cancel_lock:
        _cancelled.add(target)
        procs = list(_procs.get(target, []))
    for p in procs:
        _kill(p)
    return {"ok": True}


# ---------- protocol ----------

def send(msg):
    data = json.dumps(msg).encode("utf-8")
    with _out_lock:
        sys.stdout.buffer.write(struct.pack("<I", len(data)))
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


def read_message():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    (n,) = struct.unpack("<I", raw)
    buf = b""
    while len(buf) < n:
        part = sys.stdin.buffer.read(n - len(buf))
        if not part:
            return None
        buf += part
    return json.loads(buf.decode("utf-8"))


# ---------- naming ----------

def fmt_t(sec):
    sec = int(round(float(sec)))
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    return f"{h}h{m:02d}m{s:02d}s" if h else f"{m}m{s:02d}s"


def slug(title):
    t = re.sub(r"[\\/:*?\"<>|#%&{}$!'@+`=]", " ", title or "video")
    t = re.sub(r"\s+", "-", t.strip())
    t = re.sub(r"-{2,}", "-", t).strip("-.")
    return (t[:80].rstrip("-.") or "video")


def out_path(title, start=None, end=None, suffix="", ext=".mp4"):
    os.makedirs(OUT_DIR, exist_ok=True)
    base = slug(title)
    if start is not None and end is not None:
        base += f"_{fmt_t(start)}-{fmt_t(end)}"
    base += suffix
    path = os.path.join(OUT_DIR, base + ext)
    n = 2
    while os.path.exists(path):
        path = os.path.join(OUT_DIR, f"{base} ({n}){ext}")
        n += 1
    return path


# ---------- helpers ----------

def probe(path):
    try:
        r = subprocess.run([FFPROBE, "-v", "error", "-show_entries", "stream=codec_type,codec_name:format=duration",
                            "-of", "json", path], capture_output=True, text=True, env=ENV, timeout=60)
        return json.loads(r.stdout or "{}")
    except Exception:
        return {}


def run_ffmpeg(args, total, rid):
    """Run ffmpeg, reporting progress (0-1) against `total` seconds."""
    cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-progress", "pipe:1", "-nostats"] + args
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=ENV)
    last = 0
    for line in p.stdout:
        if line.startswith("out_time_us=") and total:
            try:
                frac = min(1.0, int(line.split("=")[1]) / 1e6 / total)
            except ValueError:
                continue
            if time.time() - last > 0.4:
                last = time.time()
                send({"id": rid, "type": "progress", "stage": "saving", "progress": frac})
    err = p.stderr.read()
    p.wait()
    if cancelled(rid):
        out = args[-1] if args else ""
        if isinstance(out, str) and out.startswith(OUT_DIR + os.sep) and os.path.isfile(out):
            os.remove(out)
        raise Cancelled()
    if p.returncode != 0:
        raise RuntimeError("ffmpeg failed: " + err.strip()[-600:])


def ytdlp_version():
    try:
        return subprocess.run([YTDLP, "--version"], capture_output=True, text=True, env=ENV, timeout=20).stdout.strip()
    except Exception:
        return None


# ---------- commands ----------

def cmd_ping(msg):
    return {"version": VERSION, "ytdlp": ytdlp_version(), "ffmpeg": os.path.exists(FFMPEG), "outDir": OUT_DIR}


def yt_format(height=None):
    """H.264 + AAC first (opens in Final Cut); `height` caps the quality picked in the popup."""
    if not height:
        return "bv*[vcodec^=avc1]+ba[acodec^=mp4a]/bv*[vcodec^=avc1]+ba/bv*+ba/b"
    h = int(height)
    return (f"bv*[height={h}][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height={h}]+ba[acodec^=mp4a]/bv*[height={h}]+ba/"
            f"bv*[height<={h}][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<={h}]+ba/b[height<={h}]/bv*+ba/b")


MP3_ARGS = ["-vn", "-c:a", "libmp3lame", "-q:a", "2"]  # VBR ~190 kbps: transparent, not wasteful


def h264_args(height):
    """Fast hardware H.264 (Apple VideoToolbox), bitrate scaled to the picture size."""
    h = int(height or 1080)
    rate = "45M" if h >= 2000 else "24M" if h >= 1400 else "12M" if h >= 1000 else "8M" if h >= 700 else "4M"
    return ["-c:v", "h264_videotoolbox", "-b:v", rate, "-tag:v", "avc1", "-pix_fmt", "yuv420p"]


def to_h264(path, rid):
    """yt-dlp gives VP9/AV1 above 1080p; convert so QuickTime and Final Cut open it."""
    info = probe(path)
    v = next((x for x in info.get("streams", []) if x.get("codec_type") == "video"), None)
    if not v or v.get("codec_name") == "h264":
        return path
    r = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=height",
                        "-of", "csv=p=0", path], capture_output=True, text=True, env=ENV)
    height = int((r.stdout.strip() or "1080").split(",")[0] or 1080)
    tmp = path[:-4] + ".h264.mp4"
    total = float(info.get("format", {}).get("duration") or 0)
    send({"id": rid, "type": "progress", "stage": "saving", "progress": 0})
    run_ffmpeg(["-i", path, "-map", "0:v:0", "-map", "0:a:0?"] + h264_args(height) +
               ["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", tmp], total, rid)
    os.replace(tmp, path)
    return path


def cmd_yt_formats(msg):
    """Qualities a YouTube video offers (what the popup's picker lists)."""
    r = subprocess.run([YTDLP, "--no-playlist", "-J", msg["url"]], capture_output=True, text=True, env=ENV, timeout=60)
    if r.returncode != 0:
        raise RuntimeError("yt-dlp failed: " + r.stderr.strip()[-300:])
    info = json.loads(r.stdout)
    fmts = [f for f in info.get("formats", []) if f.get("vcodec") not in (None, "none") and f.get("height")]
    avc = [int(f["height"]) for f in fmts if str(f.get("vcodec", "")).startswith("avc1")]
    heights = sorted({int(f["height"]) for f in fmts}, reverse=True)
    # avcMax: the best quality that downloads straight as H.264 (no conversion) = the default pick.
    return {"heights": heights, "avcMax": max(avc) if avc else (heights[0] if heights else None)}


def cmd_ytdlp(msg):
    mp3 = msg.get("fmt") == "mp3"
    dest = out_path(msg.get("title"), msg.get("start"), msg.get("end"), ext=".mp3" if mp3 else ".mp4")
    return {"path": ytdlp_download(msg["id"], msg["url"], msg.get("start"), msg.get("end"), msg.get("height"), mp3, dest)}


def ytdlp_download(rid, url, start, end, height, mp3, dest):
    """yt-dlp to `dest` (its extension may change); returns the saved path."""
    tmpl = dest[:-4] + ".%(ext)s"
    # --print implies --quiet, which hides progress: --progress turns it back on.
    cmd = [YTDLP, "--no-playlist", "--newline", "--no-mtime", "--no-part", "--progress",
           "--progress-template", "download:ALIPROG %(progress._percent_str)s",
           "--print", "after_move:ALIPATH %(filepath)s",
           "-o", tmpl]
    if mp3:
        cmd += ["-f", "ba[acodec^=mp4a]/ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "2"]
    else:
        cmd += ["-f", yt_format(height), "--merge-output-format", "mp4", "--remux-video", "mp4"]
    if start is not None and end is not None:
        cmd += ["--download-sections", f"*{float(start)}-{float(end)}", "--force-keyframes-at-cuts"]
        if not mp3:
            # Exact cuts re-encode the section; yt-dlp's default (CRF 23) visibly softens 4K.
            cmd += ["--downloader-args", "ffmpeg_o:-c:v libx264 -crf 18 -preset veryfast -pix_fmt yuv420p"]
    cmd.append(url)
    t0 = time.time()
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=ENV)
    final, tail, streams, last_pct = None, [], 0, -1.0
    for line in p.stdout:
        line = line.rstrip()
        tail = (tail + [line])[-30:]
        if line.startswith("ALIPROG"):
            m = re.search(r"([\d.]+)%", line)
            if m:
                pct = float(m.group(1))
                if pct < last_pct - 50:  # second stream (audio) started
                    streams += 1
                last_pct = pct
                overall = min(0.95, pct / 100 if mp3 else (streams + pct / 100) / 2)
                send({"id": rid, "type": "progress", "stage": "downloading", "progress": overall})
        elif line.startswith("ALIPATH "):
            final = line[8:].strip()
        elif "[Merger]" in line or "FixupM3u8" in line or "Remux" in line or "ffmpeg" in line.lower():
            send({"id": rid, "type": "progress", "stage": "saving", "progress": 0.97})
    p.wait()
    if cancelled(rid):
        import glob
        stem = dest[:-4]
        for f in glob.glob(glob.escape(stem) + ".*"):
            try:
                if os.path.getmtime(f) >= t0 - 1:
                    os.remove(f)
            except OSError:
                pass
        raise Cancelled()
    if p.returncode != 0 or not final or not os.path.exists(final):
        errs = [l for l in tail if "ERROR" in l] or tail[-5:]
        raise RuntimeError("yt-dlp failed: " + " | ".join(errs)[-600:])
    if not mp3:
        final = to_h264(final, rid)
    return final


def cmd_job_start(msg):
    job = str(msg["job"])
    d = os.path.join(WORK_DIR, re.sub(r"[^\w-]", "_", job))
    shutil.rmtree(d, ignore_errors=True)
    os.makedirs(d, exist_ok=True)
    files = {}
    for t in msg.get("tracks", ["v"]):
        name = re.sub(r"[^\w]", "_", t)
        files[t] = open(os.path.join(d, name + ".bin"), "wb")
    _jobs[job] = {"dir": d, "files": files}
    return {"ok": True}


def cmd_job_chunk(msg):
    job = _jobs[str(msg["job"])]
    job["files"][msg["track"]].write(base64.b64decode(msg["data"]))
    return {"ok": True}


def _close(job):
    for f in job["files"].values():
        try:
            f.close()
        except Exception:
            pass


def cmd_job_abort(msg):
    job = _jobs.pop(str(msg["job"]), None)
    if job:
        _close(job)
        shutil.rmtree(job["dir"], ignore_errors=True)
    return {"ok": True}


def cmd_job_finish(msg):
    return {"path": finish_job(msg)}


def finish_job(msg, dest=None):
    """Joins/trims a fetched job with ffmpeg; saves to `dest` or ~/Downloads. Returns the path."""
    rid = msg["id"]
    job = _jobs.pop(str(msg["job"]))
    _close(job)
    try:
        start, end = msg.get("start"), msg.get("end")  # original video times, for the file name
        offsets = msg.get("offsets") or {}  # per track: where to start cutting inside its joined file
        duration = msg.get("duration")  # how long the cut is
        trimming = bool(offsets) and duration is not None
        tracks = [(t, f.name) for t, f in job["files"].items() if os.path.getsize(f.name) > 0]
        inputs = [path for _, path in tracks]
        if not inputs:
            raise RuntimeError("No video data was received.")
        mp3 = msg.get("fmt") == "mp3"
        dest = dest or out_path(msg.get("title"), start if trimming else None, end if trimming else None,
                                ext=".mp3" if mp3 else ".mp4")

        vcodec, acodec, total = None, None, 0.0
        for path in inputs:
            info = probe(path)
            for s in info.get("streams", []):
                if s.get("codec_type") == "video" and not vcodec:
                    vcodec = s.get("codec_name")
                if s.get("codec_type") == "audio" and not acodec:
                    acodec = s.get("codec_name")
            try:
                total = max(total, float(info.get("format", {}).get("duration") or 0))
            except ValueError:
                pass
        if not vcodec and not mp3:
            raise RuntimeError("The downloaded data has no video in it.")
        if mp3 and not acodec:
            raise RuntimeError("This video has no sound to save.")

        args = []
        if trimming:
            # Fast input seek to just before the cut, then an exact output seek.
            # Each input gets its own -ss (accurate seek: ffmpeg decodes from the
            # keyframe before and discards up to the exact time).
            for t, path in tracks:
                args += ["-ss", f"{float(offsets.get(t, 0)):.3f}", "-i", path]
            args += ["-t", f"{float(duration):.3f}"]
            total = float(duration)
        else:
            for path in inputs:
                args += ["-i", path]
        if not mp3:
            args += ["-map", "0:v:0"]
        audio_input = None
        for i, path in enumerate(inputs):
            if any(s.get("codec_type") == "audio" for s in probe(path).get("streams", [])):
                audio_input = i
                break
        if audio_input is not None:
            args += ["-map", f"{audio_input}:a:0"]

        if mp3:
            args += MP3_ARGS + [dest]
            send({"id": rid, "type": "progress", "stage": "saving", "progress": 0})
            run_ffmpeg(args, total, rid)
            return dest
        if trimming:
            args += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"]
        elif vcodec not in ("h264", "hevc"):
            # Whole video in VP9/AV1 (e.g. Instagram): hardware H.264 is many times faster.
            r = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=height",
                                "-of", "csv=p=0", inputs[0]], capture_output=True, text=True, env=ENV)
            args += h264_args(int((r.stdout.strip() or "1080").split(",")[0] or 1080))
        else:
            args += ["-c:v", "copy"]
            if vcodec == "hevc":
                args += ["-tag:v", "hvc1"]
        if audio_input is not None:
            if trimming or acodec not in ("aac", "mp3"):
                args += ["-c:a", "aac", "-b:a", "192k"]
            else:
                args += ["-c:a", "copy"]
        args += ["-movflags", "+faststart", dest]
        send({"id": rid, "type": "progress", "stage": "saving", "progress": 0})
        run_ffmpeg(args, total, rid)
        return dest
    finally:
        shutil.rmtree(job["dir"], ignore_errors=True)


# ---------- transcripts ----------
#
# Route 1: captions the site already has (YouTube via yt-dlp, others sent in by
# the extension as WebVTT / TikTok JSON). Route 2: audio only, transcribed here
# with NVIDIA's Parakeet model (open source, run with sherpa-onnx), which the
# optional Transcripts feature downloads into MODELS_DIR.

PARAKEET = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8"
MODEL_DIRS = [
    os.path.join(MODELS_DIR, PARAKEET),
    os.path.join(SUPPORT_DIR, PARAKEET),  # where AliClip 1.5 kept it
]
WORD_LEAD = 0.25  # Parakeet word times run ~0.25 s early
_rec = None
_rec_lock = threading.Lock()


def recognizer():
    global _rec
    with _rec_lock:
        if _rec is None:
            import sherpa_onnx
            d = next((c for c in MODEL_DIRS if os.path.isfile(os.path.join(c, "tokens.txt"))), None)
            if not d:
                raise RuntimeError("Transcripts aren't installed. Click Extract transcript to install them.")
            d += "/"
            _rec = sherpa_onnx.OfflineRecognizer.from_transducer(
                encoder=d + "encoder.int8.onnx", decoder=d + "decoder.int8.onnx", joiner=d + "joiner.int8.onnx",
                tokens=d + "tokens.txt", model_type="nemo_transducer", num_threads=6)
        return _rec


def _decode(r, a, sr, t0):
    import numpy as np
    s = r.create_stream()
    s.accept_waveform(sr, np.asarray(a, dtype="float32"))
    r.decode_stream(s)
    out, cur = [], None
    for t, ts in zip(s.result.tokens, s.result.timestamps):
        if t.startswith(" ") or cur is None:
            cur = {"text": t.strip(), "t": t0 + ts + WORD_LEAD}
            out.append(cur)
        else:
            cur["text"] += t
    return [w for w in out if w["text"]]


def transcribe_wav(wav, t0, rid):
    """~20 s chunks split at the quietest point; returns words."""
    import numpy as np, soundfile as sf
    a, sr = sf.read(wav, dtype="float32")
    if a.ndim > 1:
        a = a.mean(axis=1)
    if len(a) < sr * 0.3:
        return []
    a = np.concatenate([a, np.zeros(sr // 2, dtype="float32")])
    send({"id": rid, "type": "progress", "stage": "transcribing", "progress": 0})
    r = recognizer()
    words, pos, n, last = [], 0, len(a), 0
    while pos < n:
        end = min(n, pos + 20 * sr)
        if end < n:
            w = a[pos + 17 * sr:pos + 23 * sr]
            e = np.convolve(w ** 2, np.ones(1600), "same")
            end = pos + 17 * sr + int(np.argmin(e))
            if n - end < 3 * sr:  # never leave a tiny last chunk (sherpa crashes on it)
                end = n
        check_cancel(rid)
        words += _decode(r, a[pos:end], sr, t0 + pos / sr)
        pos = end
        if time.time() - last > 0.4:
            last = time.time()
            send({"id": rid, "type": "progress", "stage": "transcribing", "progress": pos / n})
    return words


ABBR = re.compile(r"^(mr|mrs|ms|dr|prof|st|vs|etc|e\.g|i\.e|inc|co|corp|ltd|jr|sr|no|approx|u\.s|u\.k|a\.m|p\.m)\.$", re.I)
SENT_END = re.compile(r"[.?!…][\"'”’)\]]*$")


def _tokens(units):
    """Units (words or caption cues) -> words with a start time each. Cue times are
    spread evenly over the cue's words."""
    toks = []
    for i, u in enumerate(units):
        words = [w for w in re.sub(r"\s+", " ", u["text"]).strip().split(" ") if w]
        if not words:
            continue
        e = u.get("e")
        if e is None or e <= u["t"]:
            nxt = units[i + 1]["t"] if i + 1 < len(units) else None
            e = min(nxt, u["t"] + 0.4 * len(words)) if nxt and nxt > u["t"] else u["t"] + 0.35 * len(words)
        step = (e - u["t"]) / len(words)
        toks += [{"t": u["t"] + k * step, "w": w} for k, w in enumerate(words)]
    return toks


def paragraphs(units, start=None, end=None):
    """units: [{t, text, e?}] in time order -> one entry per sentence: [{t, text}].
    Auto-captions without punctuation are split on pauses instead (max ~25 words)."""
    if start is not None and end is not None:
        units = [u for u in units if start - 0.3 <= u["t"] < end]
    toks = _tokens(units)
    if not toks:
        return []
    ends = [bool(SENT_END.search(t["w"])) and not ABBR.match(t["w"]) and not re.fullmatch(r"(?:[A-Za-z]\.){2,}", t["w"]) for t in toks]
    punctuated = sum(ends) >= max(1, len(toks) // 60)
    out, cur = [], []
    for i, tk in enumerate(toks):
        cur.append(tk)
        gap = toks[i + 1]["t"] - tk["t"] if i + 1 < len(toks) else 99
        if punctuated:
            brk = ends[i] or (len(cur) >= 60 and gap > 0.8) or len(cur) >= 90
        else:
            brk = (gap > 0.8 and len(cur) >= 8) or len(cur) >= 25
        if brk or i == len(toks) - 1:
            out.append({"t": round(max(0.0, cur[0]["t"]), 2), "text": " ".join(t["w"] for t in cur)})
            cur = []
    return out


def _ts(s):
    s = s.strip().replace(",", ".")
    parts = s.split(":")
    sec = 0.0
    for p in parts:
        sec = sec * 60 + float(p)
    return sec


def parse_vtt(text):
    """WebVTT/SRT -> units. Drops tags, styles, and lines repeated from the previous cue
    (rolling captions show each line twice)."""
    units, prev_lines = [], []
    blocks = re.split(r"\r?\n\s*\r?\n", text.replace("﻿", ""))
    for b in blocks:
        lines = [l for l in b.splitlines() if l.strip()]
        idx = next((i for i, l in enumerate(lines) if "-->" in l), None)
        if idx is None:
            continue
        m = re.match(r"\s*([\d:.,]+)\s*-->\s*([\d:.,]+)", lines[idx])
        if not m:
            continue
        t, e = _ts(m.group(1)), _ts(m.group(2))
        body = []
        for l in lines[idx + 1:]:
            l = re.sub(r"<[^>]+>", "", l)
            l = l.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&nbsp;", " ").replace("&#39;", "'").replace("&quot;", '"').strip()
            if l and l not in prev_lines:
                body.append(l)
        if body:
            units.append({"t": t, "e": e, "text": " ".join(body)})
            prev_lines = body
        elif lines[idx + 1:]:
            prev_lines = [re.sub(r"<[^>]+>", "", l).strip() for l in lines[idx + 1:]]
    units.sort(key=lambda u: u["t"])
    return units


def parse_json3(data):
    """YouTube json3 captions -> units (per word for auto captions, per line for uploaded ones)."""
    j = json.loads(data) if isinstance(data, str) else data
    units = []
    for ev in j.get("events", []):
        segs = ev.get("segs")
        if not segs:
            continue
        t0 = ev.get("tStartMs", 0) / 1000
        for s in segs:
            txt = (s.get("utf8") or "").replace("\n", " ")
            if txt.strip():
                units.append({"t": t0 + s.get("tOffsetMs", 0) / 1000, "text": txt.strip()})
        if units and ev.get("dDurationMs"):
            units[-1]["e"] = t0 + ev["dDurationMs"] / 1000
    units.sort(key=lambda u: u["t"])
    return units


def _pick_sub(info):
    lang = (info.get("language") or "").split("-")[0].lower()
    manual = {k: v for k, v in (info.get("subtitles") or {}).items() if k != "live_chat"}
    auto = info.get("automatic_captions") or {}
    def find(d, test):
        return next((k for k in d if test(k.lower())), None)
    for d, test, is_auto in [
        (manual, lambda k: k == "en" or k.startswith("en-"), False),
        (manual, lambda k: bool(lang) and k.split("-")[0] == lang, False),
        (auto, lambda k: bool(lang) and k == lang + "-orig", True),
        (auto, lambda k: bool(lang) and k == lang, True),
        (auto, lambda k: k == "en-orig", True),
        (auto, lambda k: k.endswith("-orig"), True),
        (auto, lambda k: k == "en", True),
        (manual, lambda k: True, False),
    ]:
        k = find(d, test)
        if k:
            return k, is_auto
    return None, None


def _yt_captions(url, start, end, tmp, rid):
    send({"id": rid, "type": "progress", "stage": "captions", "progress": 0.1})
    r = subprocess.run([YTDLP, "--no-playlist", "--skip-download", "-J", url],
                       capture_output=True, text=True, env=ENV, timeout=120)
    if r.returncode != 0:
        raise RuntimeError("yt-dlp failed: " + (r.stderr.strip().splitlines() or ["?"])[-1][-400:])
    info = json.loads(r.stdout)
    key, is_auto = _pick_sub(info)
    if not key:
        return None, info
    info_path = os.path.join(tmp, "info.json")
    with open(info_path, "w") as f:
        f.write(r.stdout)
    send({"id": rid, "type": "progress", "stage": "captions", "progress": 0.5})
    cmd = [YTDLP, "--load-info-json", info_path, "--skip-download", "--sub-langs", key,
           "--sub-format", "json3/vtt/best", "-o", os.path.join(tmp, "sub.%(ext)s")]
    cmd.insert(1, "--write-auto-subs" if is_auto else "--write-subs")
    subprocess.run(cmd, capture_output=True, text=True, env=ENV, timeout=120)
    files = [f for f in os.listdir(tmp) if f.startswith("sub.")]
    if not files:
        return None, info
    path = os.path.join(tmp, files[0])
    data = open(path, encoding="utf-8", errors="replace").read()
    units = parse_json3(data) if path.endswith(".json3") else parse_vtt(data)
    paras = paragraphs(units, start, end)
    return ({"paragraphs": paras, "source": "captions", "auto": is_auto, "lang": key} if paras else None), info


def _to_wav(src, wav, offset=None, duration=None):
    args = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y"]
    if offset:
        args += ["-ss", f"{float(offset):.3f}"]
    args += ["-i", src]
    if duration:
        args += ["-t", f"{float(duration):.3f}"]
    args += ["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav]
    r = subprocess.run(args, capture_output=True, text=True, env=ENV)
    if r.returncode != 0:
        raise RuntimeError("Couldn't read the audio: " + r.stderr.strip()[-400:])


def _speech_result(words, start, end):
    paras = paragraphs(words, start, end)
    if not paras:
        raise RuntimeError("No speech found in that part of the video.")
    return {"paragraphs": paras, "source": "speech"}


def _file_result(f, start, end, rid):
    """Transcribe a video AliClip already saved. f = {path, start: where the file begins
    on the video's timeline}. Returns None if the file is gone."""
    if not f or not os.path.exists(f.get("path") or ""):
        return None
    section = start is not None and end is not None
    t0 = float(start) if section else 0.0
    offset = t0 - float(f.get("start") or 0)
    tmp = os.path.join(WORK_DIR, f"file{rid}_{int(time.time())}")
    os.makedirs(tmp, exist_ok=True)
    try:
        wav = os.path.join(tmp, "audio.wav")
        send({"id": rid, "type": "progress", "stage": "transcribing", "progress": 0})
        _to_wav(f["path"], wav, offset if offset > 0.01 else None, float(end) - float(start) if section else None)
        res = _speech_result(transcribe_wav(wav, t0, rid), start, end)
        res["reused"] = True
        return res
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def cmd_file_transcribe(msg):
    res = _file_result(msg.get("file"), msg.get("start"), msg.get("end"), msg["id"])
    if not res:
        raise RuntimeError("FILE_GONE")
    return res


def cmd_yt_transcript(msg):
    """YouTube: captions if the video has them; else the file AliClip already saved
    (if any); else audio-only download + Parakeet."""
    rid = msg["id"]
    url, start, end = msg["url"], msg.get("start"), msg.get("end")
    tmp = os.path.join(WORK_DIR, f"yt{rid}_{int(time.time())}")
    os.makedirs(tmp, exist_ok=True)
    try:
        if not msg.get("force_audio"):
            res, _ = _yt_captions(url, start, end, tmp, rid)
            if res:
                return res
        res = _file_result(msg.get("file"), start, end, rid)
        if res:
            return res
        send({"id": rid, "type": "progress", "stage": "audio", "progress": 0})
        cmd = [YTDLP, "--no-playlist", "--newline", "--no-part", "--progress", "-f", "ba[acodec^=mp4a]/ba/b",
               "--progress-template", "download:ALIPROG %(progress._percent_str)s",
               "--print", "after_move:ALIPATH %(filepath)s", "-o", os.path.join(tmp, "audio.%(ext)s")]
        # Whole audio track, cut locally: YouTube audio is ~1 MB a minute and a full
        # download is far faster than yt-dlp's section mode (measured 6.7 s for 15 min
        # vs ~150 s for a 5 min section).
        cmd.append(url)
        p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=ENV)
        final, tail = None, []
        for line in p.stdout:
            line = line.rstrip()
            tail = (tail + [line])[-20:]
            m = re.search(r"ALIPROG\s+([\d.]+)%", line)
            if m:
                send({"id": rid, "type": "progress", "stage": "audio", "progress": float(m.group(1)) / 100})
            elif line.startswith("ALIPATH "):
                final = line[8:].strip()
        p.wait()
        if p.returncode != 0 or not final or not os.path.exists(final):
            errs = [l for l in tail if "ERROR" in l] or tail[-3:]
            raise RuntimeError("yt-dlp failed: " + " | ".join(errs)[-500:])
        wav = os.path.join(tmp, "audio.wav")
        section = start is not None and end is not None
        send({"id": rid, "type": "progress", "stage": "transcribing", "progress": 0})
        _to_wav(final, wav, float(start) if section else None, float(end) - float(start) if section else None)
        t0 = float(start) if section else 0.0
        return _speech_result(transcribe_wav(wav, t0, rid), start, end)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def cmd_captions_transcript(msg):
    """Captions the extension found on the page: {format: 'vtt'|'json3', texts: [str], start?, end?}."""
    units = []
    for t in msg.get("texts") or []:
        units += parse_json3(t) if msg.get("format") == "json3" else parse_vtt(t)
    # Cues that span two HLS caption pieces appear in both files.
    seen, uniq = set(), []
    for u in sorted(units, key=lambda u: u["t"]):
        k = (round(u["t"], 1), u["text"])
        if k not in seen:
            seen.add(k)
            uniq.append(u)
    units = uniq
    paras = paragraphs(units, msg.get("start"), msg.get("end"))
    return {"paragraphs": paras, "source": "captions"} if paras else {"paragraphs": [], "source": "none"}


def cmd_job_transcribe(msg):
    """Audio the extension fetched (job_start/job_chunk) -> 16 kHz WAV -> Parakeet."""
    rid = msg["id"]
    job = _jobs.pop(str(msg["job"]))
    _close(job)
    try:
        files = {t: f.name for t, f in job["files"].items() if os.path.getsize(f.name) > 0}
        src = files.get("a") or files.get("v")
        if not src:
            raise RuntimeError("No audio was received.")
        track = "a" if "a" in files else "v"
        start, end = msg.get("start"), msg.get("end")
        offsets = msg.get("offsets") or {}
        dur = msg.get("duration")
        wav = os.path.join(job["dir"], "audio.wav")
        send({"id": rid, "type": "progress", "stage": "transcribing", "progress": 0})
        _to_wav(src, wav, offsets.get(track) if dur else None, dur)
        t0 = float(start) if start is not None and end is not None else 0.0
        return _speech_result(transcribe_wav(wav, t0, rid), start, end)
    finally:
        shutil.rmtree(job["dir"], ignore_errors=True)


def cmd_save_text(msg):
    path = out_path(msg.get("title"), msg.get("start"), msg.get("end"), suffix="_transcript", ext=".txt")
    with open(path, "w", encoding="utf-8") as f:
        f.write(msg.get("text", "").rstrip() + "\n")
    return {"path": path}


def cmd_reveal(msg):
    path = msg.get("path")
    if path and os.path.exists(path):
        subprocess.run(["open", "-R", path])
    else:
        os.makedirs(OUT_DIR, exist_ok=True)
        subprocess.run(["open", OUT_DIR])
    return {"ok": True}


# ---------- social edit (phase 3) ----------
#
# A section of <= 3 min becomes a 1080x1920 vertical video: the picture in the
# middle on black, the title bubble above it, captions below it. The title is a
# TikTok/Instagram-style white bubble; captions are 2-3 word chunks in white
# Open Sans Bold, placed inside the apps' safe zones.
#
# social_prep   {prep, url? | job+offsets+duration, start?, end?, context}
#               -> clip in the cache, words (Parakeet; YouTube uploaded captions
#                  re-timed to it), the video's own title as the default.
# social_title  {prep} -> "{who} on {topic}" from the Claude API (on request). Kept on disk, so the helper can
#                  quit between prep and render.
# social_render {prep, title, captions} -> ~/Downloads/{title}_{in}-{out}_social.mp4

SOCIAL_DIR = os.path.join(WORK_DIR, "social")
FONT_DIRS = [os.path.join(os.path.dirname(os.path.abspath(__file__)), "fonts"),
             os.path.join(SUPPORT_DIR, "fonts")]
SW, SH = 1080, 1920
MAX_SOCIAL = 180.5  # seconds
KEY_SERVICE = "AliClip Anthropic API key"  # macOS Keychain item holding the Claude API key (never in the repo)
TITLE_MODEL = "claude-opus-5-5"

# Layout (video px of the 1080x1920 frame). Safe zones: the app header covers y 0-235 (title bubble top >= 240);
# captions <= 760 wide (x 160-920, clear of the action rail below y 1040) with
# their block bottom <= 1580 (IG's translate pill; TikTok's text starts ~1536);
# Instagram crops 55 px off each side on tall phones.
VID_TOP_MIN, VID_BOT_MAX = 420, 1420   # the picture lives inside this band
SQUARE = 1000                          # vertical sources: centre-cropped square, 1000 px
TITLE_GAP, CAP_GAP = 30, 60            # bubble bottom -> picture top; picture bottom -> caption centre
CAP_Y_MAX = 1495                       # caption centre (block ~1445-1545)
T_SIZE, T_LH, T_PX, T_R, T_MAXW = 52, 70, 20, 13, 900  # title bubble
C_SIZE, C_MAXW = 44, 760               # captions: Open Sans Bold 44 (2 steps under the title's 52), white, soft shadow


def _font(size):
    from PIL import ImageFont
    for d in FONT_DIRS:
        p = os.path.join(d, "OpenSans-Bold.ttf")
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    raise RuntimeError("Font missing. Run install.sh again.")


def video_dims(path):
    """Displayed width/height (rotation and pixel aspect applied) and duration."""
    r = subprocess.run([FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries",
                        "stream=width,height,sample_aspect_ratio:stream_side_data=rotation:stream_tags=rotate:format=duration",
                        "-of", "json", path], capture_output=True, text=True, env=ENV, timeout=60)
    j = json.loads(r.stdout or "{}")
    s = (j.get("streams") or [{}])[0]
    w, h = int(s.get("width") or 0), int(s.get("height") or 0)
    if not w or not h:
        raise RuntimeError("The clip has no video in it.")
    sar = s.get("sample_aspect_ratio") or "1:1"
    try:
        a, b = (int(x) for x in sar.split(":"))
        if a and b and a != b:
            w = round(w * a / b)
    except ValueError:
        pass
    rot = 0
    for sd in s.get("side_data_list") or []:
        if "rotation" in sd:
            rot = int(sd["rotation"])
    rot = rot or int((s.get("tags") or {}).get("rotate") or 0)
    if abs(rot) % 180 == 90:
        w, h = h, w
    dur = float((j.get("format") or {}).get("duration") or 0)
    return w, h, dur


def layout(w, h):
    """Where the picture goes. Wide (>= 1.08:1): full width, centred (clamped into the
    band). Taller (square, 4:5, 9:16): centre-cropped to a square, 1000 px."""
    if w / h >= 1.08:
        vw, vh = SW, int(round(SW * h / w / 2) * 2)
        vh = min(vh, VID_BOT_MAX - VID_TOP_MIN)
        crop = False
    else:
        vw = vh = SQUARE
        crop = True
    top = int(max(VID_TOP_MIN, min(SH / 2 - vh / 2, VID_BOT_MAX - vh)))
    top -= top % 2
    return {"crop": crop, "vw": vw, "vh": vh, "x": (SW - vw) // 2, "y": top,
            "cap_y": int(min(CAP_Y_MAX, top + vh + CAP_GAP))}


# ---- title bubble ----

def _isemo(c):
    return ord(c) >= 0x2190 and not c.isalnum()


def _runs(l):
    out = []
    for c in l:
        e = _isemo(c) or c == "️"
        if out and out[-1][0] == e:
            out[-1][1] += c
        else:
            out.append([e, c])
    return out


def _emo(ch, h):
    from PIL import Image, ImageDraw, ImageFont
    ef = ImageFont.truetype("/System/Library/Fonts/Apple Color Emoji.ttc", 160)
    im = Image.new("RGBA", (200, 200), (0, 0, 0, 0))
    ImageDraw.Draw(im).text((0, 0), ch, font=ef, embedded_color=True)
    im = im.crop(im.getbbox())
    return im.resize((round(im.width * h / im.height), h), Image.LANCZOS)


def _tw(d, l, f, size):
    return sum(d.textlength(t, font=f) if not e else sum(_emo(c, round(size * 1.05)).width + 4 for c in t if c != "️")
               for e, t in _runs(l))


def title_lines(text):
    """The box's text -> 1-3 lines. One long line is broken by meaning: before 'on'
    (the "{who} on {topic}" format), else at the most even space."""
    from PIL import Image, ImageDraw
    lines = [re.sub(r"\s+", " ", l).strip() for l in (text or "").split("\n")]
    lines = [l for l in lines if l]
    if len(lines) > 3:
        lines = lines[:2] + [" ".join(lines[2:])]
    if len(lines) == 1:
        d, f = ImageDraw.Draw(Image.new("L", (1, 1))), _font(T_SIZE)
        l = lines[0]
        if _tw(d, l, f, T_SIZE) > 520:  # ~20 characters: never one long line
            ws = l.split(" ")
            on = [i for i, w in enumerate(ws) if w.lower() == "on" and 0 < i < len(ws) - 1]
            if on:
                i = min(on, key=lambda i: abs(i - len(ws) / 2))
            else:
                # most even split, never leaving a weak word (to, the, of...) at the end of line 1
                score = lambda i: abs(len(" ".join(ws[:i])) - len(" ".join(ws[i:]))) + (40 if re.sub(r"[^a-z']", "", ws[i - 1].lower()) in C_WEAK else 0)
                i = min(range(1, len(ws)), key=score) if len(ws) > 1 else 1
            lines = [x for x in (" ".join(ws[:i]), " ".join(ws[i:])) if x]
    return lines


def title_image(lines, bottom, top_min=245):
    """White bubble, black Open Sans Bold, one smooth shape, bubble
    bottom at `bottom` (top never above `top_min`). Returns (RGBA image, x, y)."""
    from PIL import Image, ImageDraw, ImageFilter
    if not lines:
        return None
    size, lh = T_SIZE, T_LH
    d0 = ImageDraw.Draw(Image.new("L", (1, 1)))
    while size > 34 and max(_tw(d0, l, _font(size), size) for l in lines) + 2 * T_PX > T_MAXW:
        size -= 2
        lh = round(T_LH * size / T_SIZE)
    f = _font(size)
    n = len(lines)
    cy = bottom - lh * n / 2
    cy = max(cy, top_min + lh * n / 2)
    S = 4
    m = Image.new("L", (SW * S, SH * S), 0)
    d = ImageDraw.Draw(m)
    top = cy - lh * n / 2
    rows = []
    for i, l in enumerate(lines):
        w = _tw(d, l, f, size)
        x0, x1 = (SW - w) / 2 - T_PX, (SW + w) / 2 + T_PX
        y0, y1 = top + i * lh, top + (i + 1) * lh
        d.rectangle([x0 * S, y0 * S, x1 * S, y1 * S], fill=255)
        rows.append(((y0 + y1) / 2, l))
    m = m.filter(ImageFilter.GaussianBlur(T_R * S * 0.6)).point(lambda v: 255 if v >= 128 else 0)
    m = m.resize((SW, SH), Image.LANCZOS)
    fr = Image.new("RGBA", (SW, SH), (0, 0, 0, 0))
    fr.paste(Image.new("RGBA", (SW, SH), (255, 255, 255, 255)), (0, 0), m)
    td = ImageDraw.Draw(fr)
    for y, l in rows:
        if not any(e for e, _ in _runs(l)):
            td.text((SW / 2, y + 1), l, font=f, fill="black", anchor="mm")
            continue
        x = SW / 2 - _tw(td, l, f, size) / 2
        for e, t in _runs(l):
            if e:
                for c in t:
                    if c == "️":
                        continue
                    im = _emo(c, round(size * 1.05))
                    fr.alpha_composite(im, (round(x + 2), round(y - im.height / 2)))
                    x += im.width + 4
            else:
                td.text((x, y + 1), t, font=f, fill="black", anchor="lm")
                x += td.textlength(t, font=f)
    bb = fr.getbbox()
    return fr.crop(bb), bb[0], bb[1]


# ---- captions: chunking and text rules ----

C_WEAK = set("a an the to of my your in for and i i've i'm that this from with like so but can at on how as our is it's "
             "you'll you're we we're they their his her its be was are while when if because or about into than just very "
             "really per by".split())
C_CENSOR = {"fuck": "f*ck", "fucking": "f*cking", "fucked": "f*cked", "shit": "sh*t", "bitch": "b*tch"}
C_UNITS = set("thousand million billion trillion percent dollars bucks shares times x".split())
C_NUM = re.compile(r"^\$?[\d,.]+(%|k|m|bn)?[,.?!]?$", re.I)
C_ABBR = re.compile(r"^([A-Za-z]\.){2,}$")
_cnorm = lambda s: re.sub(r"[^a-z0-9%$&']", "", s.lower())


def _tidy(w):
    m = re.match(r"^(.*?)([,.?!]*)$", w)
    core, p = m.group(1), m.group(2)
    lo = core.lower()
    if lo in C_CENSOR:
        core = C_CENSOR[lo] if core.islower() else C_CENSOR[lo].capitalize()
    k = re.match(r"^(\$?)(\d+(?:\.\d+)?)k$", core, re.I)
    if k:
        core = k.group(1) + f"{round(float(k.group(2)) * 1000):,}"
    return core + p


def caption_words(words):
    """[[t, word]] -> same, with the caption text rules: swears starred, $100k -> $100,000,
    '75 percent' -> '75%', '24,000 dollars' -> '$24,000', '3.9 million dollars' -> '$3.9 million'."""
    M = [[float(t), _tidy(w)] for t, w in words if w]
    num = re.compile(r"^[\d,.]*\d%?$")
    out, i = [], 0
    while i < len(M):
        t, w = M[i]
        core = w.rstrip(",.?!")
        n1 = _cnorm(M[i + 1][1]) if i + 1 < len(M) else ""
        n2 = _cnorm(M[i + 2][1]) if i + 2 < len(M) else ""
        punct = lambda j: re.search(r"[,.?!]*$", M[j][1]).group(0)
        if num.match(core) and not core.startswith("$") and n1 == "percent":
            out.append([t, core.rstrip("%") + "%" + punct(i + 1)]); i += 2; continue
        if num.match(core) and n1 in ("dollars", "bucks"):
            out.append([t, "$" + core + punct(i + 1)]); i += 2; continue
        if num.match(core) and n1 in ("thousand", "million", "billion", "trillion") and n2 in ("dollars", "bucks"):
            unit = M[i + 1][1].rstrip(",.?!")
            if n1 == "thousand":
                try:
                    out.append([t, "$" + f"{round(float(core.replace(',', '')) * 1000):,}" + punct(i + 2)]); i += 3; continue
                except ValueError:
                    pass
            out.append([t, "$" + core, ]); out.append([M[i + 1][0], unit + punct(i + 2)]); i += 3; continue
        out.append([t, w])
        i += 1
    return out


def caption_cues(words, total):
    """[[t, word]] (clip times) -> [[start, end, text]]: 2-3 words, <= 18 characters, break at
    punctuation and pauses, a cue never ends on a weak word, a number stays with its unit;
    shown 0.12 s early."""
    M = caption_words(words)
    cues, cur = [], []
    st = {"sent": True}

    def flush(end):
        if not cur:
            return
        txt = " ".join(w for _, w in cur)
        endp = txt[-1] in ".?!" and not C_ABBR.match(cur[-1][1])
        txt = re.sub(r"(?<!\d)[.,]|[.,](?!\d)", "", txt)
        if st["sent"] and txt:
            txt = txt[0].upper() + txt[1:]
        # A caption stays up through a pause, but not for ages over silence or music.
        end = min(end, cur[-1][0] + 2.0)
        if txt:
            cues.append([cur[0][0], end, txt])
        st["sent"] = endp
        cur.clear()

    fits = lambda ws: len(" ".join(ws)) <= 18
    for j, (t0, w) in enumerate(M):
        nxt = M[j + 1] if j + 1 < len(M) else None
        words_ = [x[1] for x in cur]
        if cur and t0 - cur[-1][0] > 0.6:
            flush(t0)
        elif cur and (len(cur) >= 3 or not fits(words_ + [w])):
            tail = cur[-1][1]
            unit = C_NUM.match(tail) and _cnorm(w) in C_UNITS
            if (len(cur) >= 3 or unit) and (_cnorm(tail) in C_WEAK or C_NUM.match(tail)) and not re.search(r"[,.?!]$", tail) and fits([tail, w]):
                last = cur.pop()
                flush(last[0])
                cur.append(last)
            else:
                flush(t0)
        cur.append([t0, w])
        if w[-1] in ".,?!":
            flush(nxt[0] if nxt else total)
    flush(total)
    return [[max(0.0, a - 0.12), max(0.0, b - 0.12), x] for a, b, x in cues if b - a > 0.05]


def caption_image(text, width=SW, height=120):
    """One cue: Open Sans Bold 86, white, a soft dark shadow (offset 4,5, ~34% black,
    blur 5), shrunk only if wider than 760 px."""
    from PIL import Image, ImageDraw, ImageFilter
    size = C_SIZE
    d0 = ImageDraw.Draw(Image.new("L", (1, 1)))
    while size > 30 and d0.textlength(text, font=_font(size)) > C_MAXW:
        size -= 2
    f = _font(size)
    im = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    sh = Image.new("L", (width, height), 0)
    ImageDraw.Draw(sh).text((width / 2 + 2, height / 2 + 3), text, font=f, fill=87, anchor="mm")
    sh = sh.filter(ImageFilter.GaussianBlur(3))
    im.paste(Image.new("RGBA", (width, height), (0, 0, 0, 255)), (0, 0), sh)
    ImageDraw.Draw(im).text((width / 2, height / 2), text, font=f, fill="white", anchor="mm")
    return im


# ---- title text ----

def _clean_page_title(t):
    t = re.sub(r"\s*[|–—-]\s*(YouTube|Instagram|TikTok|X|LinkedIn|Vimeo)\s*$", "", t or "", flags=re.I)
    t = re.sub(r"^\(\d+\)\s*", "", t)  # "(3) Some title" unread-count prefix
    t = re.sub(r"#\w+", "", t)
    return re.sub(r"\s+", " ", t).strip(" |-–—:")


def title_style(s):
    """Title rules that can be applied mechanically: no quotes or full stop,
    numbers as digits, % for percent."""
    s = re.sub(r"[\"“”]", "", s or "").strip()
    s = re.sub(r"\s+", " ", s).rstrip(".")
    s = re.sub(r"(\d)\s*(percent|per cent)\b", r"\1%", s, flags=re.I)
    nums = {"two": "2", "three": "3", "four": "4", "five": "5", "six": "6", "seven": "7", "eight": "8", "nine": "9", "ten": "10"}
    s = re.sub(r"\b(" + "|".join(nums) + r")\b", lambda m: nums[m.group(1).lower()], s, flags=re.I)
    return s


def default_title(ctx, info):
    """The video's own title (YouTube title, Instagram/TikTok caption, page title), at most
    ~10 words, broken into 2 lines. The user edits it or asks Claude for one."""
    t = _clean_page_title((info or {}).get("title") or ctx.get("title") or ctx.get("pageTitle") or "")
    if not t:
        return ["your title here"]
    m = re.match(r"^(.{2,40}?) on (?:Instagram|TikTok|X|Facebook|LinkedIn|Threads)\s*:\s*(.+)$", t)
    if m:  # "CNBC on Instagram: "caption..."" -> who / caption
        return [title_style(m.group(1)), title_style(_trim_words(re.sub(r"[\"“”]", "", m.group(2)), 6))]
    segs = [x.strip() for x in re.split(r"\s+[|–—]\s+|\s+-\s+", t) if x.strip()]
    t = max(segs[:2], key=lambda x: len(x.split())) if segs else t
    m = re.match(r"^([^:]{2,40}):\s*(.+)$", t)
    if m and len(m.group(1).split()) <= 4:          # "Nas Daily: the one-man ..." -> who / what
        return [title_style(m.group(1)), title_style(_trim_words(m.group(2), 6))]
    m = re.match(r"^(.{12,}?):\s*(.+)$", t)
    if m:                                            # "Big news: here's what to know" -> the news part
        t = m.group(1)
    return title_lines(title_style(_trim_words(t, 10)))


def _trim_words(t, n):
    ws = t.split()
    if len(ws) <= n:
        return t
    ws = ws[:n]
    while len(ws) > 3 and re.sub(r"[^a-z']", "", ws[-1].lower()) in C_WEAK:
        ws.pop()
    return " ".join(ws).rstrip(",;:")


TITLE_PROMPT = """You write the on-screen title for a short vertical social video clipped from a longer video.

The images are stills from this section. When the material names more than one person, use them (who is on screen, on-screen name captions) to tell who is speaking in this section.

Format: "{who} on {topic}"
- who: what makes the speaker worth listening to, mostly taken from the video title, channel and description: company + role + name ("Nvidia CEO Jensen Huang"), or a famous name alone ("Elon Musk"). If the speaker is the channel's host, use the channel or host name. Never guess a name you can't see in the material.
- topic: what THIS section is about, from its transcript (not the whole video): the specific claim or subject in 2-6 plain words ("China export rules", "why he sold his Tesla shares"), not the mood.

Style (TikTok/Instagram-native title bubble):
- lowercase except names, companies, places and acronyms (CEO, AI, US); tickers as $TSLA
- numbers as digits ("3 reasons", "$2 billion", "40%")
- plain words a casual viewer reads instantly; no quotes, emoji, hashtags or full stop
- who: at most 28 characters (e.g. "CNBC's Bob Pisani", "Nvidia CEO Jensen Huang"); never include "on" or the topic in it
- topic: at most 26 characters, without the leading "on" (it is added for you), e.g. "why bond yields matter"

Reply with only JSON: {"who": "...", "topic": "..."}

Video title: {vtitle}
Channel / uploader: {channel}
Site: {site}
Page title: {ptitle}
Description (start): {desc}

Transcript of the section:
{transcript}
"""


def api_key():
    r = subprocess.run(["/usr/bin/security", "find-generic-password", "-s", KEY_SERVICE, "-w"],
                       capture_output=True, text=True, timeout=20)
    return r.stdout.strip() if r.returncode == 0 and r.stdout.strip() else None


def _fill(template, ctx, info, words):
    info = info or {}
    vals = {
        "vtitle": info.get("title") or ctx.get("title") or "",
        "channel": info.get("channel") or info.get("uploader") or ctx.get("channel") or "",
        "site": ctx.get("site") or "",
        "ptitle": ctx.get("pageTitle") or "",
        "desc": (info.get("description") or ctx.get("description") or "")[:1200],
        "transcript": " ".join(w for _, w in words)[:3000] or "(no speech)",
    }
    for k, v in vals.items():
        template = template.replace("{" + k + "}", str(v))
    return template


def clip_frames(meta, n=2, width=768):
    """A few JPEG stills from the prepared clip (base64), so Claude can see who is on screen
    and read on-screen name captions: a transcript alone can't tell two guests apart."""
    import base64 as b64
    out, dur = [], float(meta.get("duration") or 0)
    for k in range(n):
        t = dur * (0.3 + 0.4 * k / max(1, n - 1)) if dur else 0
        r = subprocess.run([FFMPEG, "-v", "error", "-ss", f"{t:.2f}", "-i", meta["clip"], "-frames:v", "1",
                            "-vf", f"scale={width}:-2", "-q:v", "4", "-f", "image2", "-c:v", "mjpeg", "pipe:1"],
                           capture_output=True, env=ENV, timeout=60)
        if r.returncode == 0 and r.stdout:
            out.append(b64.b64encode(r.stdout).decode("ascii"))
    return out


def claude_json(prompt, props, what, frames=()):
    """One Claude API call (key in the Keychain) returning a JSON object with string fields
    `props`. Raises with a short, plain message the popup shows ("NO_KEY" when there's no key)."""
    key = api_key()
    if not key:
        raise RuntimeError("NO_KEY")
    import anthropic
    client = anthropic.Anthropic(api_key=key, timeout=60.0, max_retries=2)
    try:
        # Server-side fallback: if Opus declines (a safety false positive), the API retries on
        # another model inside the same call.
        resp = client.beta.messages.create(
            model=TITLE_MODEL, max_tokens=16000,
            betas=["server-side-fallback-2026-07-01"], fallbacks="default",
            messages=[{"role": "user", "content": [
                *({"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": f}} for f in frames),
                {"type": "text", "text": prompt}]}],
            output_config={"effort": "medium", "format": {"type": "json_schema", "schema": {
                "type": "object",
                "properties": {k: {"type": "string"} for k in props},
                "required": list(props), "additionalProperties": False}}},
        )
    except anthropic.AuthenticationError:
        raise RuntimeError("The Claude API key was refused. Check it, then add it again.")
    except anthropic.PermissionDeniedError:
        raise RuntimeError("The Claude API key isn't allowed to do this (check the key's workspace).")
    except anthropic.RateLimitError:
        raise RuntimeError("Claude is busy or the key's limit is reached. Try again in a minute.")
    except anthropic.APIStatusError as e:
        raise RuntimeError(f"Claude API error {e.status_code}. Try again.")
    except anthropic.APIConnectionError:
        raise RuntimeError("Couldn't reach Claude. Check the internet connection.")
    if resp.stop_reason == "refusal":
        raise RuntimeError(f"Claude declined to write a {what} for this one.")
    text = next((b.text for b in resp.content if b.type == "text"), "")
    return json.loads(text)


def claude_title(ctx, info, words, frames=()):
    """"{who} on {topic}", as 2 lines."""
    j = claude_json(_fill(TITLE_PROMPT, ctx, info, words), ("who", "topic"), "title", frames)
    # Built here, so the format never drifts: line 1 = who, line 2 = "on {topic}".
    who = title_style(re.sub(r"\s+on\s*$", "", j.get("who", "").strip()))
    topic = title_style(re.sub(r"^\s*on\s+", "", j.get("topic", "").strip(), flags=re.I))
    lines = [l for l in (who, "on " + topic if topic else "") if l]
    if not lines:
        raise RuntimeError("Claude returned an empty title. Try again.")
    return lines


TWEET_PROMPT = """You draft a short tweet to post with a vertical video clipped from a longer video.
The images are stills from this section. When the material names more than one person, use them (who is on screen, on-screen name captions) to tell who is speaking in this section.

Give two parts:
- intro: "{who} on {topic}". who = what makes the speaker worth listening to, from the video title, channel and description: role + name ("CEO Arkady Volozh", "Elon Musk"). When the company is listed on a US stock exchange, put its cashtag in front instead of its name ("$NBIS CEO Arkady Volozh", "$NVDA CEO Jensen Huang"); otherwise the company name ("OpenAI CEO Sam Altman"). Never guess a name you can't see in the material. topic = what this section is about, 2-6 plain words, lowercase except names. No colon at the end (it is added for you).
- quote: the single most striking, specific line the speaker says in this section, copied word for word from the transcript. You may drop filler ("um", "you know", "like") and a false start, nothing else: no rewording, no added words, no quotation marks. One sentence, under 200 characters. Prefer a concrete claim, number or prediction over a general statement.

Video title: {vtitle}
Channel / uploader: {channel}
Site: {site}
Page title: {ptitle}
Description (start): {desc}

Transcript of the section:
{transcript}
"""

_norm_words = lambda t: re.findall(r"[a-z0-9$%']+", t.lower().replace("’", "'"))


def _in_transcript(quote, words):
    """True when every word of the quote appears in the transcript, in order (filler may be skipped)."""
    q, src = _norm_words(quote), _norm_words(" ".join(w for _, w in words))
    i = 0
    for w in src:
        if i < len(q) and w == q[i]:
            i += 1
    return bool(q) and i == len(q)


def claude_tweet(ctx, info, words, frames=()):
    """'{intro}:\n\n"{quote}"' with the quote checked against the transcript (one retry)."""
    prompt = _fill(TWEET_PROMPT, ctx, info, words)
    for attempt in range(2):
        j = claude_json(prompt, ("intro", "quote"), "tweet", frames)
        intro = re.sub(r"[\s:]+$", "", j.get("intro", "").strip())
        quote = j.get("quote", "").strip().strip("\"“”").strip()
        if intro and quote and _in_transcript(quote, words):
            break
        prompt += "\nYour last quote wasn't word for word from the transcript. Copy the sentence exactly.\n"
    if not intro or not quote:
        raise RuntimeError("Claude returned an empty tweet. Try again.")
    return f'{intro}:\n\n"{quote}"'


def _prep_meta(prep):
    try:
        return json.load(open(os.path.join(_prep_dir(prep), "prep.json")))
    except (OSError, ValueError):
        raise RuntimeError("The prepared clip is gone. Click Social clip again.")


def cmd_social_title(msg):
    meta = _prep_meta(msg["prep"])
    lines = claude_title(meta.get("context") or {}, meta.get("info") or {}, meta.get("words") or [], clip_frames(meta))
    return {"title": "\n".join(lines)}


def cmd_social_tweet(msg):
    meta = _prep_meta(msg["prep"])
    return {"tweet": claude_tweet(meta.get("context") or {}, meta.get("info") or {}, meta.get("words") or [], clip_frames(meta))}


# ---- YouTube: video info + uploaded captions (auto-captions have no punctuation, so
# Parakeet's punctuated words are used instead) ----

def _yt_info_words(url, start, end, tmp):
    out = {"info": {}, "words": None}
    try:
        r = subprocess.run([YTDLP, "--no-playlist", "--skip-download", "-J", url],
                           capture_output=True, text=True, env=ENV, timeout=120)
        if r.returncode != 0:
            return out
        info = json.loads(r.stdout)
        out["info"] = {k: info.get(k) for k in ("title", "channel", "uploader", "description")}
        key, is_auto = _pick_sub(info)
        if not key or is_auto:
            return out
        info_path = os.path.join(tmp, "info.json")
        with open(info_path, "w") as f:
            f.write(r.stdout)
        subprocess.run([YTDLP, "--write-subs", "--load-info-json", info_path, "--skip-download", "--sub-langs", key,
                        "--sub-format", "json3/vtt/best", "-o", os.path.join(tmp, "sub.%(ext)s")],
                       capture_output=True, text=True, env=ENV, timeout=120)
        files = [f for f in os.listdir(tmp) if f.startswith("sub.")]
        if not files:
            return out
        path = os.path.join(tmp, files[0])
        data = open(path, encoding="utf-8", errors="replace").read()
        units = parse_json3(data) if path.endswith(".json3") else parse_vtt(data)
        if start is not None and end is not None:
            units = [u for u in units if u.get("e", u["t"] + 0.5) > start and u["t"] < end]
        toks = _tokens(units)  # cue times spread evenly over the cue's words
        if start is not None and end is not None:
            toks = [t for t in toks if start - 0.05 <= t["t"] < end]
        if len(toks) >= 3:
            out["words"] = [[t["t"], t["w"]] for t in toks]
    except Exception:
        pass
    return out


def retime(cap, heard):
    """Uploaded-caption words (right text, cue-level times) get the time Parakeet heard
    each word at; words it didn't match are spaced between their matched neighbours.
    Returns None when too few words match (captions for another language or edit)."""
    import difflib
    norm = lambda w: re.sub(r"[^a-z0-9]", "", w.lower())
    a, b = [norm(w) for _, w in cap], [norm(w) for _, w in heard]
    times = [None] * len(cap)
    for blk in difflib.SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks():
        for k in range(blk.size):
            times[blk.a + k] = heard[blk.b + k][0]
    hits = sum(t is not None for t in times)
    if hits < max(3, 0.5 * len(cap)):
        return None
    known = [i for i, t in enumerate(times) if t is not None]
    for i in range(len(cap)):
        if times[i] is not None:
            continue
        lo = max((k for k in known if k < i), default=None)
        hi = min((k for k in known if k > i), default=None)
        if lo is not None and hi is not None:
            times[i] = times[lo] + (times[hi] - times[lo]) * (i - lo) / (hi - lo)
        elif lo is not None:
            times[i] = max(times[lo], cap[i][0] - cap[lo][0] + times[lo])
        else:
            times[i] = min(times[hi], cap[i][0] - cap[hi][0] + times[hi])
    for i in range(1, len(times)):  # keep order
        times[i] = max(times[i], times[i - 1])
    return [[t, w] for t, (_, w) in zip(times, cap)]


def _cleanup_social():
    try:
        for n in os.listdir(SOCIAL_DIR):
            p = os.path.join(SOCIAL_DIR, n)
            if time.time() - os.path.getmtime(p) > 2 * 86400:
                shutil.rmtree(p, ignore_errors=True)
    except OSError:
        pass


def _prep_dir(prep):
    return os.path.join(SOCIAL_DIR, re.sub(r"[^\w-]", "_", str(prep)))


def cmd_social_prep(msg):
    rid = msg["id"]
    os.makedirs(SOCIAL_DIR, exist_ok=True)
    _cleanup_social()
    d = _prep_dir(msg["prep"])
    shutil.rmtree(d, ignore_errors=True)
    os.makedirs(d)
    start, end = msg.get("start"), msg.get("end")
    section = start is not None and end is not None
    if section and float(end) - float(start) > MAX_SOCIAL:
        raise RuntimeError("Pick a section of 3 minutes or less.")
    ctx = msg.get("context") or {}
    clip_dest = os.path.join(d, "clip.mp4")
    yt = {"info": {}, "words": None}
    if msg.get("url"):
        th = threading.Thread(target=lambda: yt.update(_yt_info_words(msg["url"], start, end, d)), daemon=True)
        th.start()
        clip = ytdlp_download(rid, msg["url"], start, end, None, False, clip_dest)
        th.join(timeout=150)
    else:
        clip = finish_job(msg, dest=clip_dest)
    w, h, dur = video_dims(clip)
    if not section and dur > MAX_SOCIAL:
        raise RuntimeError("Pick a section of 3 minutes or less.")
    t0 = float(start) if section else 0.0
    # Words with exact times: Parakeet on the clip (a few seconds). Uploaded YouTube
    # captions, when there are any, give the text (names spelled right) and Parakeet the timing.
    wav = os.path.join(d, "audio.wav")
    send({"id": rid, "type": "progress", "stage": "transcribing", "progress": 0})
    try:
        _to_wav(clip, wav)
        heard = [[x["t"], x["text"]] for x in transcribe_wav(wav, t0, rid)]
    except RuntimeError as e:
        if "audio" not in str(e).lower():
            raise
        heard = []  # no sound track: no captions
    finally:
        if os.path.exists(wav):
            os.remove(wav)
    words, words_src = heard, "speech"
    if yt["words"]:
        timed = retime(yt["words"], heard)
        if timed:
            words, words_src = timed, "captions"
    lines = default_title(ctx, yt["info"])
    meta = {"clip": clip, "t0": t0, "start": start, "end": end, "duration": dur, "w": w, "h": h,
            "words": words, "wordsSource": words_src, "title": lines, "context": ctx, "info": yt["info"]}
    with open(os.path.join(d, "prep.json"), "w") as f:
        json.dump(meta, f)
    return {"prep": msg["prep"], "title": "\n".join(lines), "words": len(words), "wordsSource": words_src,
            "vertical": w / h < 1.08}


def social_render(meta, title_text, captions, dest, rid, work):
    lay = layout(meta["w"], meta["h"])
    total = float(meta["duration"])
    inputs = ["-i", meta["clip"]]
    fl = []
    if lay["crop"]:
        fl.append(f"[0:v]crop='min(iw,ih)':'min(iw,ih)',scale={lay['vw']}:{lay['vh']}:flags=lanczos,setsar=1,"
                  f"pad={SW}:{SH}:{lay['x']}:{lay['y']}:black[b0]")
    else:
        fl.append(f"[0:v]scale={lay['vw']}:{lay['vh']}:flags=lanczos,setsar=1,pad={SW}:{SH}:{lay['x']}:{lay['y']}:black[b0]")
    cur, n = "b0", 1
    send({"id": rid, "type": "progress", "stage": "title", "progress": 0})
    lines = title_lines(title_text)
    if lines:
        im, tx, ty = title_image(lines, bottom=lay["y"] - TITLE_GAP)
        p = os.path.join(work, "title.png")
        im.save(p)
        inputs += ["-i", p]
        fl.append(f"[{cur}][{n}:v]overlay={tx}:{ty}:eof_action=repeat[b{n}]")
        cur, n = f"b{n}", n + 1
    cues = []
    check_cancel(rid)
    if captions and meta.get("words"):
        send({"id": rid, "type": "progress", "stage": "captions", "progress": 0})
        rel = [[t - meta["t0"], w] for t, w in meta["words"] if -0.2 <= t - meta["t0"] < total]
        cues = caption_cues(rel, total)
    if cues:
        ch = 120
        blank = os.path.join(work, "c_blank.png")
        caption_image("", height=ch).save(blank)
        lst, t = ["ffconcat version 1.0"], 0.0
        for k, (a, b, txt) in enumerate(cues):
            a, b = max(a, t), min(b, total)
            if b <= a:
                continue
            if a - t > 0.001:
                lst += [f"file '{blank}'", f"duration {a - t:.3f}"]
            p = os.path.join(work, f"c{k:04d}.png")
            caption_image(txt, height=ch).save(p)
            lst += [f"file '{p}'", f"duration {b - a:.3f}"]
            t = b
        if total - t > 0.001:
            lst += [f"file '{blank}'", f"duration {total - t:.3f}"]
        lst += [f"file '{blank}'"]  # the concat demuxer ignores the last entry's duration
        cl = os.path.join(work, "captions.ffconcat")
        with open(cl, "w") as f:
            f.write("\n".join(lst) + "\n")
        inputs += ["-f", "concat", "-safe", "0", "-i", cl]
        fl.append(f"[{cur}][{n}:v]overlay=0:{lay['cap_y'] - ch // 2}:eof_action=repeat[b{n}]")
        cur, n = f"b{n}", n + 1
    fl.append(f"[{cur}]format=yuv420p[vout]")
    has_audio = any(s.get("codec_type") == "audio" for s in probe(meta["clip"]).get("streams", []))
    args = inputs + ["-filter_complex", ";".join(fl), "-map", "[vout]"]
    if has_audio:
        # Loudness to -14 LUFS (the usual social target) so a quiet interview isn't quiet on the phone.
        args += ["-map", "0:a:0", "-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-c:a", "aac", "-b:a", "192k", "-ar", "48000"]
    args += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-profile:v", "high", "-t", f"{total:.3f}",
             "-movflags", "+faststart", dest]
    send({"id": rid, "type": "progress", "stage": "rendering", "progress": 0})
    run_ffmpeg(args, total, rid)
    return {"layout": lay, "cues": len(cues), "lines": lines}


def cmd_social_render(msg):
    rid = msg["id"]
    d = _prep_dir(msg["prep"])
    try:
        meta = json.load(open(os.path.join(d, "prep.json")))
    except (OSError, ValueError):
        raise RuntimeError("The prepared clip is gone. Click Social clip again.")
    if not os.path.exists(meta["clip"]):
        raise RuntimeError("The prepared clip is gone. Click Social clip again.")
    title_text = msg.get("title")
    if title_text is None:
        title_text = "\n".join(meta["title"])
    start = meta["start"] if meta["start"] is not None else 0
    end = meta["end"] if meta["end"] is not None else meta["duration"]
    name = " ".join(title_lines(title_text)) or (meta.get("context") or {}).get("title") or "clip"
    dest = out_path(name, start, end, suffix="_social")
    work = os.path.join(d, f"r{rid}")
    os.makedirs(work, exist_ok=True)
    try:
        info = social_render(meta, title_text, msg.get("captions", True) is not False, dest, rid, work)
    except Exception:
        if os.path.exists(dest):
            os.remove(dest)
        raise
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return {"path": dest, **info}


# ---------- optional features ("layers") ----------
#
# core        helper + ffmpeg + yt-dlp (install.sh): video downloads and sections
# transcribe  "Transcripts": sherpa-onnx + NVIDIA Parakeet model, speech-to-text on this Mac
# social      "Social clips": needs transcribe, plus Pillow for the title and caption images.
#             "Write with Claude" titles also need an Anthropic API key in the Keychain.

MODEL_URL = ("https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
             + PARAKEET + ".tar.bz2")
MODEL_FILES = ("encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt")
# Sizes measured Dec 2026 (MB): what's downloaded, and what it takes on disk.
SIZES = {"model": (482, 633), "transcribe_py": (25, 80), "social_py": (12, 65)}
TRANSCRIBE_PKGS = ["sherpa-onnx", "numpy", "soundfile"]
SOCIAL_PKGS = ["pillow", "anthropic"]
_install_lock = threading.Lock()


def _has(mod):
    import importlib.util
    try:
        return importlib.util.find_spec(mod) is not None
    except (ImportError, ValueError):
        return False


def model_dir():
    return next((d for d in MODEL_DIRS if all(os.path.isfile(os.path.join(d, f)) for f in MODEL_FILES)), None)


def title_writer_state():
    """Social clip "Write with Claude": the anthropic package plus an API key in the Keychain.
    Only checks that the Keychain item exists; the key itself is never read here."""
    try:
        r = subprocess.run(["/usr/bin/security", "find-generic-password", "-s", KEY_SERVICE],
                           capture_output=True, text=True, timeout=10)
        key = r.returncode == 0
    except Exception:
        key = False
    return {"sdk": _has("anthropic"), "key": key}


def layers(check_claude=True):
    tools = {"ffmpeg": os.path.exists(FFMPEG), "ffprobe": os.path.exists(FFPROBE), "ytdlp": os.path.exists(YTDLP)}
    t_py = all(_has(m) for m in ("sherpa_onnx", "numpy", "soundfile"))
    t_model = bool(model_dir())
    t_dl = (0 if t_model else SIZES["model"][0]) + (0 if t_py else SIZES["transcribe_py"][0])
    t_disk = (0 if t_model else SIZES["model"][1]) + (0 if t_py else SIZES["transcribe_py"][1])
    s_py = _has("PIL") and _has("anthropic")
    fonts = any(os.path.exists(os.path.join(d, "OpenSans-Bold.ttf")) for d in FONT_DIRS)
    s_dl = t_dl + (0 if s_py else SIZES["social_py"][0])
    s_disk = t_disk + (0 if s_py else SIZES["social_py"][1])
    out = {
        "version": VERSION,
        "core": {"installed": all(tools.values()), **tools},
        "transcribe": {"installed": t_py and t_model, "python": t_py, "model": t_model,
                       "downloadMB": t_dl, "diskMB": t_disk},
        # Social clips include Transcripts (captions need the speech model).
        "social": {"installed": t_py and t_model and s_py and fonts, "python": s_py, "fonts": fonts,
                   "needsTranscribe": not (t_py and t_model), "downloadMB": s_dl, "diskMB": s_disk},
    }
    if check_claude:
        out["social"]["claude"] = title_writer_state()
    return out


def _pip(pkgs, report):
    """pip into AliClip's own folder (Homebrew's Python refuses system-wide installs)."""
    os.makedirs(PYLIB, exist_ok=True)
    cmd = [sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "--no-input",
           "--no-warn-script-location", "--upgrade", "--target", PYLIB] + pkgs
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=ENV)
    tail, n = [], 0
    for line in p.stdout:
        tail = (tail + [line.rstrip()])[-15:]
        if line.startswith(("Collecting", "Downloading", "Installing")):
            n += 1
            report(min(0.9, n / (len(pkgs) * 3 + 3)))
    p.wait()
    if p.returncode != 0:
        raise RuntimeError("Installing Python packages failed: " + " | ".join(tail[-4:])[-500:])
    if PYLIB not in sys.path:
        sys.path.insert(0, PYLIB)
    import importlib
    importlib.invalidate_caches()
    report(1.0)


class _Counting:
    def __init__(self, f, total, report):
        self.f, self.total, self.report, self.n, self.last = f, total, report, 0, 0

    def read(self, n=-1):
        b = self.f.read(n)
        self.n += len(b)
        if time.time() - self.last > 0.4:
            self.last = time.time()
            self.report(min(1.0, self.n / self.total) if self.total else 0)
        return b


def _install_model(report, model_from=None):
    """Parakeet into MODELS_DIR: an APFS clone of a copy already on this Mac (model_from),
    else downloaded from the sherpa-onnx release on GitHub and unpacked."""
    import tarfile, urllib.request
    os.makedirs(MODELS_DIR, exist_ok=True)
    dest = os.path.join(MODELS_DIR, PARAKEET)
    old = os.path.join(SUPPORT_DIR, PARAKEET)
    if os.path.isfile(os.path.join(old, "tokens.txt")) and not os.path.exists(dest):
        os.rename(old, dest)  # AliClip 1.5 kept it next to the helper
    if model_dir():
        return "present"
    tmp = os.path.join(MODELS_DIR, ".incoming")
    shutil.rmtree(tmp, ignore_errors=True)
    if model_from and all(os.path.isfile(os.path.join(model_from, f)) for f in MODEL_FILES):
        report("model", 0)
        r = subprocess.run(["cp", "-cR", model_from, tmp])  # clone: no extra disk space
        if r.returncode != 0:
            shutil.copytree(model_from, tmp)
        os.rename(tmp, dest)
        report("model", 1.0)
        return "copied"
    free = shutil.disk_usage(SUPPORT_DIR).free / 1e6
    need = SIZES["model"][0] + SIZES["model"][1] + 100
    if free < need:
        raise RuntimeError(f"Not enough disk space: Transcripts need about {need / 1000:.1f} GB free while installing.")
    os.makedirs(WORK_DIR, exist_ok=True)
    arc = os.path.join(WORK_DIR, PARAKEET + ".tar.bz2.part")
    req = urllib.request.Request(MODEL_URL, headers={"User-Agent": "AliClip/" + VERSION})
    with urllib.request.urlopen(req, timeout=60) as resp, open(arc, "wb") as f:
        total = int(resp.headers.get("Content-Length") or 0)
        src = _Counting(resp, total, lambda x: report("model", x))
        while True:
            b = src.read(1 << 20)
            if not b:
                break
            f.write(b)
    try:
        os.makedirs(tmp)
        with open(arc, "rb") as raw:
            src = _Counting(raw, os.path.getsize(arc), lambda x: report("unpacking", x))
            with tarfile.open(fileobj=src, mode="r|bz2") as tf:
                for m in tf:
                    if not (m.isfile() or m.isdir()):
                        continue
                    name = os.path.basename(m.name)
                    if m.isfile() and name in MODEL_FILES:  # only the files AliClip uses (skips test wavs)
                        m.name = name
                        tf.extract(m, tmp, filter="data")
        if not all(os.path.isfile(os.path.join(tmp, f)) for f in MODEL_FILES):
            raise RuntimeError("The downloaded speech model is incomplete. Try again.")
        shutil.rmtree(dest, ignore_errors=True)
        os.rename(tmp, dest)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
        if os.path.exists(arc):
            os.remove(arc)
    report("unpacking", 1.0)
    return "downloaded"


def install_layer(layer, report, model_from=None):
    """report(stage, fraction). stage: packages | model | unpacking."""
    if layer not in ("transcribe", "social"):
        raise RuntimeError("Unknown feature: " + str(layer))
    if not _install_lock.acquire(blocking=False):
        raise RuntimeError("An install is already running.")
    try:
        st = layers(check_claude=False)
        pkgs = []
        if not st["transcribe"]["python"]:
            pkgs += TRANSCRIBE_PKGS
        if layer == "social" and not st["social"]["python"]:
            pkgs += SOCIAL_PKGS
        if pkgs:
            report("packages", 0)
            _pip(pkgs, lambda x: report("packages", x))
        _install_model(report, model_from)
        st = layers(check_claude=False)
        if not st[layer]["installed"]:
            missing = [k for k in ("python", "model", "fonts") if st[layer].get(k) is False]
            raise RuntimeError("Setup finished but something is still missing: " + ", ".join(missing))
        return st
    finally:
        _install_lock.release()


def cmd_layers(msg):
    return layers()


def cmd_install_layer(msg):
    rid = msg["id"]
    last = [0.0]

    def report(stage, frac):
        if time.time() - last[0] > 0.3 or frac >= 1:
            last[0] = time.time()
            send({"id": rid, "type": "progress", "stage": stage, "progress": frac})
    return {"layers": install_layer(msg.get("layer"), report)}


def cli(argv):
    """Terminal use: --status, or --install transcribe|social [--model-from DIR]."""
    if "--status" in argv:
        print(json.dumps(layers(), indent=2))
        return 0
    layer = argv[argv.index("--install") + 1] if len(argv) > argv.index("--install") + 1 else ""
    model_from = argv[argv.index("--model-from") + 1] if "--model-from" in argv else None
    names = {"packages": "Python packages", "model": "Downloading the speech model", "unpacking": "Unpacking the speech model"}
    state = {"stage": None, "pct": -10}

    def report(stage, frac):
        pct = int(frac * 100)
        if stage != state["stage"]:
            if state["stage"]:
                sys.stdout.write("\n")
            state["stage"], state["pct"] = stage, -10
        if pct >= state["pct"] + 5 or pct == 100:
            state["pct"] = pct
            sys.stdout.write(f"\r  {names.get(stage, stage)}… {pct}%")
            sys.stdout.flush()
    try:
        install_layer(layer, report, model_from)
    except Exception as e:
        print(f"\n  Failed: {e}")
        return 1
    print()
    return 0


COMMANDS = {
    "ping": cmd_ping, "ytdlp": cmd_ytdlp, "yt_formats": cmd_yt_formats, "job_start": cmd_job_start, "job_chunk": cmd_job_chunk,
    "job_finish": cmd_job_finish, "job_abort": cmd_job_abort, "reveal": cmd_reveal,
    "yt_transcript": cmd_yt_transcript, "captions_transcript": cmd_captions_transcript,
    "job_transcribe": cmd_job_transcribe, "save_text": cmd_save_text, "file_transcribe": cmd_file_transcribe,
    "social_prep": cmd_social_prep, "social_render": cmd_social_render, "social_title": cmd_social_title,
    "social_tweet": cmd_social_tweet,
    "layers": cmd_layers, "install_layer": cmd_install_layer, "cancel": cmd_cancel,
}
SLOW = {"ytdlp", "yt_formats", "job_finish", "yt_transcript", "job_transcribe", "file_transcribe", "social_prep", "social_render",
        "social_title", "social_tweet", "layers", "install_layer"}


def handle(msg):
    rid = msg.get("id")
    _tl.rid = rid
    try:
        fn = COMMANDS.get(msg.get("type"))
        if not fn:
            raise RuntimeError(f"Unknown command {msg.get('type')}")
        result = fn(msg)
        send({"id": rid, "type": "result", "ok": True, **(result or {})})
    except Exception as e:
        if cancelled(rid) or isinstance(e, Cancelled):
            send({"id": rid, "type": "result", "ok": False, "error": "CANCELLED"})
        else:
            send({"id": rid, "type": "result", "ok": False, "error": str(e) or e.__class__.__name__,
                  "trace": traceback.format_exc()[-1500:]})
    finally:
        _tl.rid = None
        with _cancel_lock:
            _procs.pop(rid, None)
            _cancelled.discard(rid)


def main():
    while True:
        msg = read_message()
        if msg is None:
            break
        if msg.get("type") in SLOW:
            threading.Thread(target=handle, args=(msg,), daemon=True).start()
        else:
            handle(msg)
    # Chrome closed the port: let running jobs finish writing before exiting.
    for t in threading.enumerate():
        if t is not threading.current_thread() and t.daemon:
            t.join(timeout=600)


if __name__ == "__main__":
    if "--status" in sys.argv or "--install" in sys.argv:
        sys.exit(cli(sys.argv))
    main()
