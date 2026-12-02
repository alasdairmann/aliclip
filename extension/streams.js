// AliClip stream parsing and planning. No chrome.* APIs here, so the same code
// runs in the extension and in the Node test harness (test/hls_test.mjs).

// ---------- HLS ----------

function parseAttrs(s) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = m[2].startsWith('"') ? m[2].slice(1, -1) : m[2];
  return out;
}

const abs = (u, base) => new URL(u, base).href;

export function parseM3U8(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines[0] || !lines[0].startsWith('#EXTM3U')) throw new Error('Not an HLS playlist');
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variants = [];
    const media = [];
    const subs = [];
    let protectedStream = false;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith('#EXT-X-STREAM-INF:')) {
        const a = parseAttrs(l.slice(18));
        let j = i + 1;
        while (j < lines.length && lines[j].startsWith('#')) j++;
        if (j < lines.length) {
          variants.push({
            url: abs(lines[j], baseUrl),
            bandwidth: +(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH || 0),
            codecs: a.CODECS || '',
            height: a.RESOLUTION ? +a.RESOLUTION.split('x')[1] : 0,
            audio: a.AUDIO || null,
          });
        }
        i = j;
      } else if (l.startsWith('#EXT-X-MEDIA:')) {
        const a = parseAttrs(l.slice(13));
        if (a.TYPE === 'AUDIO') media.push({ group: a['GROUP-ID'], url: a.URI ? abs(a.URI, baseUrl) : null, def: a.DEFAULT === 'YES', lang: a.LANGUAGE || '' });
        else if (a.TYPE === 'SUBTITLES' && a.URI) subs.push({ group: a['GROUP-ID'], url: abs(a.URI, baseUrl), def: a.DEFAULT === 'YES', lang: a.LANGUAGE || '', name: a.NAME || '', forced: a.FORCED === 'YES' });
      } else if (l.startsWith('#EXT-X-SESSION-KEY:')) {
        const a = parseAttrs(l.slice(19));
        if (a.METHOD && a.METHOD !== 'NONE' && a.METHOD !== 'AES-128') protectedStream = true;
      }
    }
    return { type: 'master', variants, audio: media, subs, protected: protectedStream };
  }

  const segments = [];
  let seq = 0, dur = 0, t = 0, key = null, map = null, ended = false, protectedStream = false;
  let byterange = null, lastEnd = {}, pendingDur = null;
  for (const l of lines) {
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = +l.slice(22);
    else if (l.startsWith('#EXT-X-ENDLIST')) ended = true;
    else if (l.startsWith('#EXT-X-PLAYLIST-TYPE:VOD')) ended = true;
    else if (l.startsWith('#EXTINF:')) pendingDur = parseFloat(l.slice(8));
    else if (l.startsWith('#EXT-X-BYTERANGE:')) {
      const [len, off] = l.slice(17).split('@');
      byterange = { len: +len, off: off !== undefined ? +off : null };
    } else if (l.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(l.slice(11));
      if (a.METHOD === 'NONE') key = null;
      else if (a.METHOD === 'AES-128' && (!a.KEYFORMAT || a.KEYFORMAT === 'identity')) key = { uri: abs(a.URI, baseUrl), iv: a.IV || null };
      else { protectedStream = true; key = { unsupported: a.METHOD }; }
    } else if (l.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(l.slice(11));
      let br = null;
      if (a.BYTERANGE) { const [len, off] = a.BYTERANGE.split('@'); br = { start: +(off || 0), end: +(off || 0) + +len - 1 }; }
      map = { url: abs(a.URI, baseUrl), range: br };
    } else if (!l.startsWith('#')) {
      const url = abs(l, baseUrl);
      let range = null;
      if (byterange) {
        const off = byterange.off !== null ? byterange.off : (lastEnd[url] || 0);
        range = { start: off, end: off + byterange.len - 1 };
        lastEnd[url] = off + byterange.len;
        byterange = null;
      }
      const d = pendingDur || 0;
      segments.push({ url, range, duration: d, start: t, seq: seq + segments.length, key, map });
      t += d;
      dur += d;
      pendingDur = null;
    }
  }
  return { type: 'media', segments, duration: dur, live: !ended, protected: protectedStream };
}

// For transcripts only the sound matters: an audio-only variant if there is one,
// otherwise the smallest variant (audio is normally the same in every variant).
function pickAudioVariant(variants, good) {
  const audioOnly = variants.filter((v) => v.codecs && !/avc|hvc|hev|vp0?9|av01/.test(v.codecs) && !v.height);
  if (audioOnly.length) return audioOnly.sort((a, b) => b.bandwidth - a.bandwidth)[0];
  // MP3 downloads: the smallest rungs often carry thin audio, so take the
  // smallest variant that's at least 360p (its audio is usually the full-quality track).
  const pool = good ? variants.filter((v) => v.height >= 360) : [];
  return (pool.length ? pool : variants).slice().sort((a, b) => (a.bandwidth || 1e12) - (b.bandwidth || 1e12))[0];
}

// Prefer H.264 (opens in Final Cut); maxHeight = the quality picked in the popup.
function videoPool(variants) {
  const avc = variants.filter((v) => /avc1|avc3/.test(v.codecs));
  return avc.length ? avc : variants;
}

function pickVariant(variants, maxHeight) {
  let pool = videoPool(variants);
  if (maxHeight) {
    const fit = pool.filter((v) => v.height && v.height <= maxHeight);
    if (fit.length) pool = fit;
  }
  return pool.slice().sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth))[0];
}

// The qualities a stream offers, best first (what the popup's picker lists).
function heightsOf(variants) {
  return [...new Set(videoPool(variants).map((v) => v.height).filter(Boolean))].sort((a, b) => b - a);
}

// ---------- DASH (minimal XML parser) ----------

function parseXml(text) {
  const root = { name: '#root', attrs: {}, children: [] };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(text))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text = (top.text || '') + m[1];
    else if (m[3]) {
      const name = m[3].replace(/^.*:/, '');
      if (m[2]) { if (stack.length > 1) stack.pop(); continue; }
      const attrs = {};
      const ar = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let a;
      while ((a = ar.exec(m[4]))) attrs[a[1].replace(/^.*:/, '')] = (a[2] ?? a[3]).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
      const node = { name, attrs, children: [] };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6] && m[6].trim()) top.text = (top.text || '') + m[6].trim();
  }
  return root;
}

const kids = (n, name) => (n ? n.children.filter((c) => c.name === name) : []);
const kid = (n, name) => kids(n, name)[0];

function isoDur(s) {
  if (!s) return 0;
  const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?/.exec(s);
  return m ? (+(m[1] || 0)) * 86400 + (+(m[2] || 0)) * 3600 + (+(m[3] || 0)) * 60 + (+(m[4] || 0)) : 0;
}

function tmpl(t, vars) {
  return t.replace(/\$(RepresentationID|Number|Time|Bandwidth)(?:%0(\d+)d)?\$/g, (_, k, w) => {
    const v = String(vars[k]);
    return w ? v.padStart(+w, '0') : v;
  }).replace(/\$\$/g, '$');
}

function baseOf(node, base) {
  const b = kid(node, 'BaseURL');
  return b && b.text ? abs(b.text.trim(), base) : base;
}

function mergeTemplate(...nodes) {
  const out = {};
  let timeline = null;
  for (const n of nodes) {
    const st = kid(n, 'SegmentTemplate');
    if (st) {
      Object.assign(out, st.attrs);
      const tl = kid(st, 'SegmentTimeline');
      if (tl) timeline = tl;
    }
  }
  return Object.keys(out).length ? { ...out, timeline } : null;
}

function repSegments(rep, as, period, base, periodDur) {
  const repBase = baseOf(rep, baseOf(as, base));
  const vars = { RepresentationID: rep.attrs.id, Bandwidth: rep.attrs.bandwidth };
  const st = mergeTemplate(period, as, rep);
  if (st && st.media) {
    const ts = +(st.timescale || 1);
    const pto = +(st.presentationTimeOffset || 0);
    const init = st.initialization ? { url: abs(tmpl(st.initialization, vars), repBase), isInit: true } : null;
    const segs = [];
    let number = +(st.startNumber ?? 1);
    if (st.timeline) {
      let time = 0;
      for (const s of kids(st.timeline, 'S')) {
        if (s.attrs.t !== undefined) time = +s.attrs.t;
        const d = +s.attrs.d;
        let r = +(s.attrs.r || 0);
        if (r < 0) r = Math.max(0, Math.ceil((periodDur * ts - (time - pto)) / d) - 1);
        for (let i = 0; i <= r; i++) {
          segs.push({ url: abs(tmpl(st.media, { ...vars, Number: number, Time: time }), repBase), start: (time - pto) / ts, duration: d / ts });
          time += d;
          number++;
        }
      }
    } else if (st.duration) {
      const d = +st.duration / ts;
      const count = Math.ceil(periodDur / d);
      for (let i = 0; i < count; i++) {
        segs.push({ url: abs(tmpl(st.media, { ...vars, Number: number + i, Time: Math.round(i * d * ts) }), repBase), start: i * d, duration: d });
      }
    }
    return { init, segments: segs };
  }
  const sl = kid(rep, 'SegmentList') || kid(as, 'SegmentList');
  if (sl) {
    const ts = +(sl.attrs.timescale || 1);
    const d = +(sl.attrs.duration || 0) / ts;
    const ini = kid(sl, 'Initialization');
    const init = ini ? { url: abs(ini.attrs.sourceURL || repBase, repBase), range: rangeAttr(ini.attrs.range), isInit: true } : null;
    const segs = kids(sl, 'SegmentURL').map((s, i) => ({ url: abs(s.attrs.media || repBase, repBase), range: rangeAttr(s.attrs.mediaRange), start: i * d, duration: d }));
    return { init, segments: segs };
  }
  // SegmentBase / plain BaseURL: the whole representation is one file.
  return { init: null, segments: [{ url: repBase, start: 0, duration: periodDur, whole: true }] };
}

function rangeAttr(r) {
  if (!r) return null;
  const [a, b] = r.split('-').map(Number);
  return { start: a, end: b };
}

export function parseMPD(text, baseUrl) {
  const root = parseXml(text);
  const mpd = kid(root, 'MPD');
  if (!mpd) throw new Error('Not a DASH manifest');
  const live = mpd.attrs.type === 'dynamic';
  const duration = isoDur(mpd.attrs.mediaPresentationDuration);
  const base = baseOf(mpd, baseUrl);
  const periods = kids(mpd, 'Period');
  // Use the longest period (skips short ad/bumper periods).
  let period = periods[0];
  let pdur = duration;
  if (periods.length > 1) {
    const durs = periods.map((p) => isoDur(p.attrs.duration));
    const i = durs.indexOf(Math.max(...durs));
    period = periods[i];
    pdur = durs[i] || duration;
  }
  if (!period) throw new Error('Empty DASH manifest');
  pdur = isoDur(period.attrs.duration) || pdur;
  const pbase = baseOf(period, base);
  let prot = false;
  const video = [], audio = [], textTracks = [];
  for (const as of kids(period, 'AdaptationSet')) {
    if (kids(as, 'ContentProtection').length) prot = true;
    const asType = as.attrs.contentType || (as.attrs.mimeType || '').split('/')[0];
    for (const rep of kids(as, 'Representation')) {
      if (kids(rep, 'ContentProtection').length) prot = true;
      const type = asType || (rep.attrs.mimeType || '').split('/')[0];
      const codecs = rep.attrs.codecs || as.attrs.codecs || '';
      const item = { as, rep, codecs, bandwidth: +(rep.attrs.bandwidth || 0), height: +(rep.attrs.height || as.attrs.height || 0) };
      if (type === 'video') video.push(item);
      else if (type === 'audio') audio.push(item);
      else if (type === 'text' || /vtt|ttml|stpp|wvtt/.test((rep.attrs.mimeType || as.attrs.mimeType || '') + codecs)) {
        textTracks.push({ ...item, lang: as.attrs.lang || rep.attrs.lang || '', mime: rep.attrs.mimeType || as.attrs.mimeType || '' });
      }
    }
  }
  return { type: 'dash', live, duration: pdur, protected: prot, video, audio, text: textTracks, period, base: pbase };
}

// ---------- planning ----------

function selectRange(segments, range) {
  if (!range) return { picked: segments };
  const picked = segments.filter((s) => s.start < range.end && s.start + s.duration > range.start);
  if (!picked.length) throw new Error('That time range is outside the video.');
  return { picked };
}

// For a section, each track is cut at (range.start - where that track's first
// downloaded piece starts), so video and audio stay in sync even when their
// segments don't line up.
function finishPlan(tracks, range) {
  if (!range) return { tracks, offsets: null, duration: null };
  const offsets = {};
  for (const t of tracks) offsets[t.name] = Math.max(0, range.start - t.t0);
  return { tracks, offsets, duration: range.end - range.start };
}

function hlsItems(segments) {
  const items = [];
  let lastMap = null;
  for (const s of segments) {
    if (s.key && s.key.unsupported) throw new Error('PROTECTED');
    if (s.map && (!lastMap || s.map.url !== lastMap.url || JSON.stringify(s.map.range) !== JSON.stringify(lastMap.range))) {
      items.push({ url: s.map.url, range: s.map.range, isInit: true });
      lastMap = s.map;
    }
    items.push({ url: s.url, range: s.range, key: s.key, seq: s.seq });
  }
  return items;
}

/**
 * Inspect a manifest just enough to learn its duration (for matching it to the
 * playing <video>). Returns {kind, duration, live, protected}.
 */
export async function describe(kind, url, fetchText) {
  if (kind === 'hls') {
    let pl = parseM3U8(await fetchText(url), url);
    let prot = pl.protected;
    if (pl.type === 'master') {
      if (!pl.variants.length) throw new Error('Empty playlist');
      const v = pickVariant(pl.variants);
      const media = parseM3U8(await fetchText(v.url), v.url);
      return { kind, duration: media.duration, live: media.live, protected: prot || media.protected, height: v.height, heights: heightsOf(pl.variants), master: true, children: pl.variants.map((x) => x.url).concat(pl.audio.map((a) => a.url).filter(Boolean)) };
    }
    return { kind, duration: pl.duration, live: pl.live, protected: prot, master: false, children: [] };
  }
  if (kind === 'dash') {
    const d = parseMPD(await fetchText(url), url);
    const best = d.video.slice().sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)[0];
    return { kind, duration: d.duration, live: d.live, protected: d.protected, height: best ? best.height : 0, heights: heightsOf(d.video), master: true, children: [] };
  }
  throw new Error('Unknown manifest kind ' + kind);
}

/**
 * Build a download plan: which bytes to fetch for each track, and where to cut.
 * range = {start, end} in seconds of the video timeline, or null for the whole video.
 * Returns {tracks: [{name, t0, items:[{url, range?, key?, seq?, isInit?, whole?}]}], offsets, duration}
 */
export async function plan(source, range, fetchText, opts = {}) {
  const audioOnly = !!opts.audioOnly; // transcripts: fetch as little as possible, sound only
  if (source.kind === 'file') {
    if (audioOnly && source.audioUrl) return finishPlan([{ name: 'a', t0: 0, items: [{ url: source.audioUrl, whole: true }] }], range);
    const tracks = [{ name: 'v', t0: 0, items: [{ url: source.url, whole: true }] }];
    if (source.audioUrl && !audioOnly) tracks.push({ name: 'a', t0: 0, items: [{ url: source.audioUrl, whole: true }] });
    return finishPlan(tracks, range);
  }

  if (source.kind === 'hls') {
    let pl = parseM3U8(await fetchText(source.url), source.url);
    let audioPl = null;
    if (pl.type === 'master') {
      if (pl.protected) throw new Error('PROTECTED');
      const v = audioOnly ? pickAudioVariant(pl.variants, opts.goodAudio) : pickVariant(pl.variants, opts.maxHeight);
      if (v.audio) {
        const group = pl.audio.filter((a) => a.group === v.audio && a.url);
        const a = group.find((x) => x.def) || group.find((x) => /^en/i.test(x.lang)) || group[0];
        if (a) audioPl = parseM3U8(await fetchText(a.url), a.url);
      }
      pl = audioOnly && audioPl ? null : parseM3U8(await fetchText(v.url), v.url);
    }
    if (audioOnly && audioPl) {
      if (audioPl.protected) throw new Error('PROTECTED');
      const asel = selectRange(audioPl.segments, range);
      return { ...finishPlan([{ name: 'a', t0: asel.picked[0].start, items: hlsItems(asel.picked) }], range), live: audioPl.live };
    }
    if (pl.protected) throw new Error('PROTECTED');
    const sel = selectRange(pl.segments, range);
    const tracks = [{ name: audioOnly ? 'a' : 'v', t0: sel.picked[0].start, items: hlsItems(sel.picked) }];
    if (audioPl) {
      const asel = selectRange(audioPl.segments, range);
      tracks.push({ name: 'a', t0: asel.picked[0].start, items: hlsItems(asel.picked) });
    }
    return { ...finishPlan(tracks, range), live: pl.live };
  }

  if (source.kind === 'dash') {
    const d = parseMPD(await fetchText(source.url), source.url);
    if (d.protected) throw new Error('PROTECTED');
    const a = d.audio.slice().sort((x, y) => (/mp4a/.test(y.codecs) - /mp4a/.test(x.codecs)) || y.bandwidth - x.bandwidth)[0];
    if (audioOnly && a) {
      const as = repSegments(a.rep, a.as, d.period, d.base, d.duration);
      const awhole = as.segments.length === 1 && as.segments[0].whole;
      const apicked = awhole ? as.segments : selectRange(as.segments, range).picked;
      return { ...finishPlan([{ name: 'a', t0: awhole ? 0 : apicked[0].start, items: (as.init ? [as.init] : []).concat(apicked) }], range), live: d.live };
    }
    const fit = opts.maxHeight ? d.video.filter((x) => x.height && x.height <= opts.maxHeight) : [];
    const v = (fit.length ? fit : d.video).slice().sort((a, b) => {
      const av = /avc1/.test(b.codecs) - /avc1/.test(a.codecs);
      return av || b.height - a.height || b.bandwidth - a.bandwidth;
    })[0];
    if (!v) throw new Error('No video track in the DASH manifest');
    const vs = repSegments(v.rep, v.as, d.period, d.base, d.duration);
    const whole = vs.segments.length === 1 && vs.segments[0].whole;
    const picked = whole ? vs.segments : selectRange(vs.segments, range).picked;
    const tracks = [{ name: 'v', t0: whole ? 0 : picked[0].start, items: (vs.init ? [vs.init] : []).concat(picked) }];
    if (a) {
      const as = repSegments(a.rep, a.as, d.period, d.base, d.duration);
      const awhole = as.segments.length === 1 && as.segments[0].whole;
      const apicked = awhole ? as.segments : selectRange(as.segments, range).picked;
      tracks.push({ name: 'a', t0: awhole ? 0 : apicked[0].start, items: (as.init ? [as.init] : []).concat(apicked) });
    }
    return { ...finishPlan(tracks, range), live: d.live };
  }
  throw new Error('Unknown source kind ' + source.kind);
}

// ---------- captions ----------

const langScore = (lang, name) => (/^en/i.test(lang) || /english/i.test(name) ? 2 : 0);

/**
 * Captions the stream itself carries (HLS SUBTITLES group or a DASH WebVTT text
 * track). Returns {format: 'vtt', urls: [...]} (only the pieces covering the range)
 * or null. Plain-text WebVTT only; captions burned into the picture aren't readable.
 */
export async function captionPlan(source, range, fetchText) {
  if (source.kind === 'hls') {
    const pl = parseM3U8(await fetchText(source.url), source.url);
    if (pl.type !== 'master' || !pl.subs.length) return null;
    const subs = pl.subs.filter((s) => !s.forced);
    const pick = (subs.length ? subs : pl.subs).slice().sort((a, b) => (langScore(b.lang, b.name) - langScore(a.lang, a.name)) || (b.def - a.def))[0];
    const text = await fetchText(pick.url);
    if (/^\s*WEBVTT/.test(text)) return { format: 'vtt', urls: [pick.url], lang: pick.lang };
    const sp = parseM3U8(text, pick.url);
    // Only plain WebVTT pieces; MP4-wrapped captions (TTML/stpp, wvtt) need a box parser.
    if (!sp.segments.length || sp.segments.some((s) => s.map) || !sp.segments.every((s) => /\.(vtt|webvtt)(\?|$)/i.test(s.url) || !/\.(mp4|m4s|cmft|ts)(\?|$)/i.test(s.url))) return null;
    const segs = range ? sp.segments.filter((s) => s.start < range.end + 2 && s.start + s.duration > range.start - 2) : sp.segments;
    return segs.length ? { format: 'vtt', urls: segs.map((s) => s.url), lang: pick.lang } : null;
  }
  if (source.kind === 'dash') {
    const d = parseMPD(await fetchText(source.url), source.url);
    const vtt = d.text.filter((t) => /vtt/.test(t.mime + t.codecs) && !/mp4/.test(t.mime));
    if (!vtt.length) return null;
    const t = vtt.sort((a, b) => langScore(b.lang, '') - langScore(a.lang, ''))[0];
    const segs = repSegments(t.rep, t.as, d.period, d.base, d.duration);
    const picked = segs.segments.length === 1 || !range ? segs.segments : segs.segments.filter((s) => s.start < range.end + 2 && s.start + s.duration > range.start - 2);
    return picked.length ? { format: 'vtt', urls: picked.map((s) => s.url), lang: t.lang } : null;
  }
  return null;
}

// ---------- AES-128 ----------

export function ivFromSeq(seq) {
  const iv = new Uint8Array(16);
  let n = BigInt(seq);
  for (let i = 15; i >= 0 && n > 0n; i--) { iv[i] = Number(n & 0xffn); n >>= 8n; }
  return iv;
}

export function ivFromHex(hex) {
  const h = hex.replace(/^0x/i, '').padStart(32, '0');
  const iv = new Uint8Array(16);
  for (let i = 0; i < 16; i++) iv[i] = parseInt(h.substr(i * 2, 2), 16);
  return iv;
}

export async function decryptAes128(data, keyBytes, iv) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, data));
}

// ---------- base64 ----------

export function toBase64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ---------- MP4 duration (from the first bytes of a file) ----------

// Reads the duration of an MP4 from its opening bytes, so AliClip can tell which
// of several loaded files (e.g. Instagram reels preloaded while you scroll)
// belongs to the video that's playing. Uses sidx (fragmented/DASH files) or
// mvhd/mehd (normal files). Returns seconds, or null if it can't tell.
export function mp4Duration(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  let mvhd = null, mehd = null, sidx = 0, sidxSeen = false;

  const scan = (start, end, depth) => {
    let o = start;
    while (o + 8 <= end) {
      let size = dv.getUint32(o);
      const t = type(o + 4);
      let hdr = 8;
      if (size === 1) {
        if (o + 16 > end) return;
        size = Number(dv.getBigUint64(o + 8));
        hdr = 16;
      } else if (size === 0) size = end - o;
      if (size < hdr) return;
      const body = o + hdr;
      const boxEnd = Math.min(o + size, end);
      if ((t === 'moov' || t === 'mvex') && depth < 3) scan(body, boxEnd, depth + 1);
      else if (t === 'mvhd' && body + 32 <= end) {
        const v = bytes[body];
        const ts = v === 1 ? dv.getUint32(body + 20) : dv.getUint32(body + 12);
        const d = v === 1 ? Number(dv.getBigUint64(body + 24)) : dv.getUint32(body + 16);
        if (ts) mvhd = { ts, d };
      } else if (t === 'mehd' && body + 12 <= end) {
        mehd = bytes[body] === 1 ? Number(dv.getBigUint64(body + 4)) : dv.getUint32(body + 4);
      } else if (t === 'sidx' && depth === 0 && body + 32 <= end) {
        const v = bytes[body];
        const ts = dv.getUint32(body + 8);
        let p = body + 12 + (v === 1 ? 16 : 8) + 2;
        const count = dv.getUint16(p);
        p += 2;
        let sum = 0;
        for (let i = 0; i < count && p + 12 <= end; i++, p += 12) sum += dv.getUint32(p + 4);
        if (ts) { sidx = Math.max(sidx, sum / ts); sidxSeen = true; } // one sidx per track: take the longest
      }
      if (o + size > end && t !== 'mdat') return;
      o += size;
    }
  };
  scan(0, bytes.length, 0);
  if (sidxSeen && sidx > 0) return sidx;
  if (mvhd && mvhd.d && mvhd.d !== 0xffffffff) return mvhd.d / mvhd.ts;
  if (mvhd && mehd) return mehd / mvhd.ts;
  return null;
}
