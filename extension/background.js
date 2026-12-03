// AliClip service worker: watches each tab's video traffic, works out which
// stream is the video actually playing, and runs downloads through the Mac helper.
import { describe, plan, captionPlan, toBase64, mp4Duration } from './streams.js';
import { runDownload } from './download.js';

const HOST = 'com.aliclip.helper';
const MAX_ITEMS = 400; // Instagram /reels preloads ~6 files per upcoming reel; a paused reel must not be pushed out
const AD_RE = /(doubleclick\.net|googlesyndication|googleadservices|imasdk\.googleapis|\/pagead\/|adservice\.|amazon-adsystem|moatads|innovid|springserve|spotx|tremorhub|adnxs|teads\.|fwmrm\.net|freewheel|serving-sys|adsrvr|pubmatic|rubiconproject|criteo|taboola|outbrain|unrulymedia|smartadserver|videoplaza|adform|vidazoo|aniview|connatix|primis|jwpltx|ads\.linkedin|\/ads?\/|[?&]ad_?type=)/i;

// ---------------- per-tab media log ----------------

const media = {}; // tabId -> {items: {key: item}}
let restored = null;
function restore() {
  restored ||= chrome.storage.session.get('media').then((s) => Object.assign(media, s.media || {}));
  return restored;
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => chrome.storage.session.set({ media }).catch(() => {}), 400);
}

function classify(url, ct) {
  let p;
  try { p = new URL(url).pathname.toLowerCase(); } catch { return null; }
  ct = (ct || '').toLowerCase().split(';')[0].trim();
  if (/mpegurl/.test(ct) || p.endsWith('.m3u8')) return 'hls';
  if (ct === 'application/dash+xml' || p.endsWith('.mpd')) return 'dash';
  if (/\.(ts|m4s|aac|vtt|webvtt|srt)$/.test(p) || ct === 'video/mp2t' || ct === 'video/iso.segment' || ct.startsWith('text/')) return null;
  if (ct.startsWith('video/') || ct.startsWith('audio/') || /\.(mp4|m4v|webm|mov|m4a)$/.test(p)) return 'file';
  return null;
}

// Instagram/Facebook CDN files carry a base64 JSON "efg" param that says whether
// the file is audio or video, and often its duration and asset id.
function fileInfo(u, ct) {
  const info = { track: (ct || '').toLowerCase().startsWith('audio/') ? 'audio' : 'video' };
  const efg = u.searchParams.get('efg');
  if (efg) {
    try {
      const j = JSON.parse(atob(efg.replace(/-/g, '+').replace(/_/g, '/')));
      const tag = String(j.vencode_tag || '');
      info.track = /audio/i.test(tag) ? 'audio' : 'video-only';
      const q = tag.match(/(\d{3,4})p/);
      if (q) info.q = +q[1];
      if (j.duration_s) info.edur = +j.duration_s; // rounded; the exact length is read from the file itself
      if (j.xpv_asset_id || j.video_id) info.asset = String(j.xpv_asset_id || j.video_id);
    } catch { /* not JSON */ }
  }
  return info;
}

const reqHeaders = new Map(); // requestId -> {referer, origin}
chrome.webRequest.onSendHeaders.addListener((d) => {
  if (d.tabId < 0) return;
  const h = {};
  for (const x of d.requestHeaders || []) {
    const n = x.name.toLowerCase();
    if (n === 'referer' || n === 'origin') h[n] = x.value;
  }
  reqHeaders.set(d.requestId, h);
  if (reqHeaders.size > 500) reqHeaders.delete(reqHeaders.keys().next().value);
}, { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] }, ['requestHeaders', 'extraHeaders']);

chrome.webRequest.onHeadersReceived.addListener((d) => {
  const hdr = reqHeaders.get(d.requestId);
  reqHeaders.delete(d.requestId);
  if (d.tabId < 0 || d.statusCode >= 400) return;
  if (AD_RE.test(d.url) || /googlevideo\.com|youtube\.com\/api/.test(d.url)) return;
  const h = {};
  for (const x of d.responseHeaders || []) h[x.name.toLowerCase()] = x.value;
  const kind = classify(d.url, h['content-type']);
  if (!kind) return;
  restore().then(() => {
    const tab = (media[d.tabId] ||= { items: {} });
    let key = d.url;
    const extra = {};
    if (kind === 'file') {
      const u = new URL(d.url);
      if (u.searchParams.has('bytestart')) extra.rp = true; // CDN takes byte ranges as URL params
      u.searchParams.delete('bytestart');
      u.searchParams.delete('byteend');
      key = u.href;
      const cr = h['content-range'];
      // Instagram/Facebook answer byte-range-in-URL requests with 200 and only the
      // chunk's length, so a size is only trusted from Content-Range or a plain full response.
      const size = cr && cr.includes('/') ? +cr.split('/')[1] : (d.statusCode === 200 && !extra.rp ? +(h['content-length'] || 0) : 0);
      if (size) extra.size = size;
      Object.assign(extra, fileInfo(u, h['content-type']));
    }
    const it = (tab.items[key] ||= { url: key, kind, first: Date.now(), hits: 0 });
    Object.assign(it, extra, { last: Date.now(), hits: it.hits + 1, frameId: d.frameId });
    if (hdr && hdr.referer) it.referer = hdr.referer;
    if (hdr && hdr.origin) it.origin = hdr.origin;
    const keys = Object.keys(tab.items);
    if (keys.length > MAX_ITEMS) {
      keys.sort((a, b) => tab.items[a].last - tab.items[b].last).slice(0, keys.length - MAX_ITEMS).forEach((k) => delete tab.items[k]);
    }
    save();
  });
}, { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] }, ['responseHeaders']);

// New page in a tab: forget the old page's videos.
chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (d.tabId < 0) return;
  restore().then(() => { media[d.tabId] = { items: {} }; save(); });
}, { urls: ['<all_urls>'], types: ['main_frame'] });
chrome.tabs.onRemoved.addListener((tabId) => restore().then(() => { delete media[tabId]; delete jobs[tabId]; delete tjobs[tabId]; save(); }));

// ---------------- the Mac helper (native messaging) ----------------

let port = null;
let nextId = 1;
const pending = new Map();
let idleTimer = null;

function connect() {
  if (port) return port;
  port = chrome.runtime.connectNative(HOST);
  port.onMessage.addListener((m) => {
    const p = pending.get(m.id);
    if (!p) return;
    if (m.type === 'progress') { p.onProgress && p.onProgress(m); return; }
    pending.delete(m.id);
    m.ok ? p.resolve(m) : p.reject(new Error(m.error || 'Helper error'));
    armIdle();
  });
  port.onDisconnect.addListener(() => {
    const err = (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'The AliClip helper stopped.';
    port = null;
    for (const p of pending.values()) p.reject(new Error(err));
    pending.clear();
  });
  return port;
}

// Close the helper when nothing is running, so Chrome can put the worker to sleep.
function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (port && pending.size === 0 && ![...Object.values(jobs), ...Object.values(tjobs)].some((j) => j.state === 'running') && !Object.values(sjobs).some(sBusy) && !(ijob && ijob.state === 'running')) { port.disconnect(); port = null; }
  }, 30000);
}

// `ctl` (optional) records the request id, so the request can be cancelled.
function helper(type, body = {}, onProgress, ctl) {
  clearTimeout(idleTimer);
  return new Promise((resolve, reject) => {
    const id = nextId++;
    if (ctl) {
      if (ctl.cancelled) { reject(new Error('CANCELLED')); return; }
      ctl.rid = id;
    }
    pending.set(id, { resolve, reject, onProgress });
    try { connect().postMessage({ id, type, ...body }); } catch (e) { pending.delete(id); reject(e); }
  });
}

async function helperStatus() {
  try {
    const r = await helper('ping');
    return { ok: true, ytdlp: r.ytdlp };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------------- reading the page ----------------

// Runs inside every frame of the tab. Must be self-contained.
function probeFrame() {
  const found = [];
  const walk = (root) => {
    for (const v of root.querySelectorAll('video')) found.push(v);
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
  };
  walk(document);
  const vh = innerHeight, vw = innerWidth;
  // Instagram/TikTok keep one page open while you scroll or open videos, so the
  // page title goes stale. Read the account and post id next to each video instead.
  const social = /(^|\.)(instagram|tiktok)\.com$/.test(location.hostname);
  const socialContext = (v) => {
    let user = null, code = null;
    const grab = (h) => {
      let m;
      if (!code && (m = h.match(/\/(?:reels?|p|video)\/(?!audio\/)([\w-]{5,})/))) code = m[1];
      if (!user && (m = h.match(/(?:^|tiktok\.com)\/@([\w.-]{2,30})/))) user = m[1];
      if (!user && /instagram/.test(location.hostname) && (m = h.match(/^\/([A-Za-z0-9._]{2,30})\/(?:reels\/)?$/)) && !/^(explore|reels|direct|accounts|stories|p)$/.test(m[1])) user = m[1];
    };
    for (let el = v.parentElement, k = 0; el && k < 15 && !(user && code); el = el.parentElement, k++) {
      if (el.querySelectorAll('video').length > 1) break; // climbed past this video's own card
      for (const a of el.querySelectorAll('a[href]')) grab(a.getAttribute('href') || '');
    }
    const r = v.getBoundingClientRect();
    const onScreen = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)) > innerHeight * 0.4;
    if (!v.paused || onScreen) grab(location.pathname); // the address bar points at the open video
    return { user, code };
  };
  const videos = found.map((v, i) => {
    const r = v.getBoundingClientRect();
    const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
    const h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    const d = v.duration;
    return {
      index: i,
      duration: Number.isFinite(d) ? d : (d === Infinity ? -1 : 0),
      currentTime: v.currentTime || 0,
      paused: v.paused,
      area: Math.round(w * h),
      height: v.videoHeight || 0,
      src: v.currentSrc || '',
      drm: !!v.mediaKeys,
      ready: v.readyState,
      ctx: social ? socialContext(v) : null,
    };
  });
  let title = null;
  if (window === top) {
    const og = document.querySelector('meta[property="og:title"]');
    title = (og && og.content) || document.title || '';
  }
  return { href: location.href, top: window === top, title, videos };
}

function youtubeUrl(href) {
  try {
    const u = new URL(href);
    if (!/(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/.test(u.hostname)) return null;
    let id = u.searchParams.get('v');
    const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{6,})/);
    if (m) id = m[1];
    if (u.hostname === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
    return id ? `https://www.youtube.com/watch?v=${id}` : null;
  } catch { return null; }
}

const SITES = [
  [/youtube\.com|youtu\.be/, 'YouTube'], [/instagram\.com/, 'Instagram'], [/tiktok\.com/, 'TikTok'],
  [/(^|\.)x\.com|twitter\.com/, 'X'], [/linkedin\.com/, 'LinkedIn'], [/vimeo\.com/, 'Vimeo'],
];
function siteName(href) {
  try {
    const host = new URL(href).hostname.replace(/^www\./, '');
    for (const [re, name] of SITES) if (re.test(host)) return name;
    return host;
  } catch { return ''; }
}

function videoTitle(v, site) {
  const c = v && v.ctx;
  if (!c || !(c.user || c.code)) return null;
  return [c.user ? '@' + c.user : site, site === 'TikTok' ? 'video' : 'reel', c.code].filter(Boolean).join(' ');
}

function cleanTitle(t, site) {
  t = (t || '').replace(/^\(\d+\)\s*/, '').trim();
  if (site === 'YouTube') t = t.replace(/\s*-\s*YouTube$/, '');
  if (site === 'Instagram') t = t.replace(/\s*•\s*Instagram.*$/, '').replace(/ on Instagram:?/, ':');
  if (site === 'TikTok') t = t.replace(/\s*\|\s*TikTok$/, '');
  return t.slice(0, 140) || site || 'video';
}

async function readTab(tabId) {
  const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: probeFrame });
  const frames = results.filter((r) => r.result);
  const top = frames.find((f) => f.result.top) || frames[0];
  const videos = [];
  for (const f of frames) {
    for (const v of f.result.videos) {
      if (!(v.duration > 0 || v.duration === -1)) continue;
      if (v.area === 0 && v.paused) continue;
      videos.push({ ...v, frameId: f.frameId, href: f.result.href, key: `${f.frameId}:${v.index}` });
    }
  }
  videos.sort((a, b) => ((a.paused || a.currentTime === 0) - (b.paused || b.currentTime === 0)) || b.area - a.area);
  return { pageUrl: top ? top.result.href : '', pageTitle: top ? top.result.title : '', videos };
}

// ---------------- matching a stream to the playing video ----------------

const fetchText = async (url) => {
  const r = await fetch(url, { credentials: 'include' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
};

async function resolveSource(tabId, v, pageUrl) {
  const yt = youtubeUrl(v.href) || (v.frameId === 0 ? youtubeUrl(pageUrl) : null);
  if (yt) return { kind: 'youtube', url: yt };

  await restore();
  const items = Object.values((media[tabId] || { items: {} }).items).sort((a, b) => b.last - a.last);
  const live = v.duration === -1;

  if (/^https?:/.test(v.src)) {
    const k = classify(v.src, '') || 'file';
    const known = items.find((i) => i.url === v.src) || {};
    return { kind: k, url: v.src, referer: known.referer || pageUrl, origin: known.origin };
  }

  const manifests = items.filter((i) => i.kind !== 'file').slice(0, 12);
  await withHeaders(manifests.map((m) => m.url), pageUrl, manifests[0] && manifests[0].origin, () =>
    Promise.all(manifests.map(async (m) => {
      if (m.desc && !m.desc.error && !m.desc.live) return; // cached; live playlists and failures are re-read
      try { m.desc = await describe(m.kind, m.url, fetchText); } catch (e) { m.desc = { error: String(e.message || e) }; }
    })));
  save();
  const children = new Set(manifests.flatMap((m) => (m.desc && m.desc.children) || []));
  const cands = manifests.filter((m) => m.desc && !m.desc.error && !children.has(m.url));
  let best = null;
  if (live) best = cands.find((m) => m.desc.live);
  else {
    const tol = Math.max(2, v.duration * 0.03);
    best = cands.find((m) => !m.desc.live && Math.abs(m.desc.duration - v.duration) <= tol);
  }
  if (best) {
    return { kind: best.kind, url: best.url, referer: best.referer || pageUrl, origin: best.origin, protected: best.desc.protected, height: best.desc.height, heights: best.desc.heights || [], live: best.desc.live };
  }

  // Sites like Instagram and TikTok load several videos at once (preloading the
  // next reel, autoplaying a profile grid). Read each file's real length and pick
  // the one that matches the video playing now; never just "the latest file".
  // Use the duration the CDN already tells us (Instagram's efg) to narrow things
  // down first, so only plausible files get probed, however many reels are preloaded.
  const edurNear = (f) => !f.edur || (v.duration > 0 && Math.abs(f.edur - v.duration) <= 1.5);
  const files = items.filter((i) => i.kind === 'file' && (!i.size || i.size > 150000) && edurNear(i));
  await probeDurations(files.slice(0, 40), pageUrl);
  const vids = files.filter((f) => f.track !== 'audio');
  const auds = files.filter((f) => f.track === 'audio');
  const near = (f) => {
    if (!(v.duration > 0)) return false;
    if (f.dur) return Math.abs(f.dur - v.duration) <= Math.max(0.75, v.duration * 0.01);
    if (f.edur) return Math.abs(f.edur - v.duration) <= 1.5;
    return false;
  };
  const known = (f) => f.dur || f.edur;
  // Several qualities of the same reel get loaded; take the best one of the matching reel.
  const matches = vids.filter(near);
  const same = matches.length && matches[0].asset ? matches.filter((f) => f.asset === matches[0].asset) : matches;
  const fv = same.slice().sort((a, b) => (b.q || 0) - (a.q || 0))[0] || (vids.length === 1 && !known(vids[0]) ? vids[0] : null);
  if (!fv) return null;
  let fa = null;
  if (fv.track === 'video-only') fa = (fv.asset && auds.find((a) => a.asset === fv.asset && near(a))) || auds.find(near) || null;
  // Each quality of this reel is its own file; the popup's picker chooses between them.
  const variants = [];
  for (const f of same.slice().sort((a, b) => (b.q || 0) - (a.q || 0))) {
    if (f.q && !variants.some((x) => x.height === f.q)) variants.push({ height: f.q, url: f.url });
  }
  return { kind: 'file', url: fv.url, audioUrl: fa ? fa.url : null, referer: fv.referer || pageUrl, origin: fv.origin, variants, heights: variants.map((x) => x.height) };
}

// Read the first 256 KB of each candidate file once to learn its length.
async function probeDurations(files, pageUrl) {
  const todo = files.filter((f) => !f.dur && !f.probed).slice(0, 16);
  if (!todo.length) return;
  await withHeaders(todo.map((f) => f.url), todo[0].referer || pageUrl, todo[0].origin, () =>
    Promise.all(todo.map(async (f) => {
      f.probed = true;
      try {
        let url = f.url;
        const headers = {};
        if (f.rp) {
          const u = new URL(url);
          u.searchParams.set('bytestart', '0');
          u.searchParams.set('byteend', '262143');
          url = u.href;
        } else headers.Range = 'bytes=0-262143';
        const r = await fetch(url, { headers, credentials: 'include' });
        if (!r.ok) return;
        const reader = r.body.getReader();
        const parts = [];
        let n = 0;
        while (n < 262144) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value);
          n += value.length;
        }
        reader.cancel().catch(() => {});
        const buf = new Uint8Array(n);
        let o = 0;
        for (const p of parts) { buf.set(p, o); o += p.length; }
        const d = mp4Duration(buf);
        if (d) f.dur = d;
      } catch { /* leave unknown */ }
    })));
  save();
}

// Make Chrome's own requests for the video look like the player's (same
// Referer/Origin), so CDNs that check them still serve the file. Cookies come
// along automatically because the extension fetches with the browser's session.
let ruleSeq = 1000;
async function withHeaders(urls, referer, origin, fn) {
  const domains = [...new Set(urls.map((u) => { try { return new URL(u).hostname; } catch { return null; } }).filter(Boolean))];
  if (!domains.length || !referer) return fn();
  const id = ++ruleSeq;
  const requestHeaders = [{ header: 'referer', operation: 'set', value: referer }];
  requestHeaders.push(origin ? { header: 'origin', operation: 'set', value: origin } : { header: 'origin', operation: 'remove' });
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [{ id, priority: 1, action: { type: 'modifyHeaders', requestHeaders }, condition: { requestDomains: domains, tabIds: [chrome.tabs.TAB_ID_NONE] } }],
    });
  } catch { return fn(); }
  try { return await fn(); } finally { chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {}); }
}

// ---------------- status for the popup ----------------

const jobs = {}; // tabId -> job

// A finished or failed download is shown on the popup that's open, then hidden,
// so an old error doesn't greet you next time. The record itself is kept: a
// transcript can reuse a finished download (downloadedFile).
function jobFor(tabId) {
  const j = jobs[tabId];
  if (!j) return null;
  if (j.state !== 'running') {
    j.seen ||= Date.now();
    if (Date.now() - j.seen > 10000) return null;
  }
  return j;
}

async function status(tabId, videoKey) {
  const helperState = await helperStatus();
  let tab;
  try { tab = await readTab(tabId); } catch (e) {
    return { helper: helperState, page: 'unsupported', job: jobFor(tabId) };
  }
  const site = siteName(tab.pageUrl);
  const title = cleanTitle(tab.pageTitle, site);
  if (!tab.videos.length) return { helper: helperState, page: 'novideo', site, title, job: jobFor(tabId) };
  const v = tab.videos.find((x) => x.key === videoKey) || tab.videos[0];
  const shownTitle = videoTitle(v, site) || title;
  let source = null, err = null;
  try { source = await resolveSource(tabId, v, tab.pageUrl); } catch (e) { err = e.message; }
  const isProtected = !!(source && source.protected) || (v.drm && (!source || source.kind === 'youtube'));
  return {
    helper: helperState,
    page: 'ok',
    site,
    title: shownTitle,
    videos: tab.videos.map((x) => x.key),
    video: { key: v.key, duration: v.duration, currentTime: v.currentTime, height: v.height || (source && source.height) || 0, live: v.duration === -1 || !!(source && source.live), frameId: v.frameId, index: v.index },
    source: source ? { kind: source.kind, heights: source.heights || [], url: source.kind === 'youtube' ? source.url : undefined } : null,
    protected: isProtected,
    error: err,
    job: jobFor(tabId),
  };
}

async function currentTime(tabId, frameId, index) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func: probeFrame });
  const v = r && r.result && r.result.videos[index];
  return v ? { currentTime: v.currentTime, duration: v.duration } : null;
}

// ---------------- downloads ----------------

function push(tabId) {
  const job = jobs[tabId];
  chrome.runtime.sendMessage({ type: 'job', tabId, job }).catch(() => {});
}

let pushTimer = {};
function pushSoon(tabId) {
  if (pushTimer[tabId]) return;
  pushTimer[tabId] = setTimeout(() => { pushTimer[tabId] = null; push(tabId); }, 250);
}

// ---------------- cancelling ----------------
// One control per running download / social clip: Cancel aborts Chrome's own
// fetches and tells the helper to stop the request it's running (yt-dlp, ffmpeg).
const ctls = {}; // 'job:<tabId>' | 'social:<tabId>' -> {ac, rid, cancelled}

function newCtl(key) {
  const c = { ac: new AbortController(), rid: null, cancelled: false };
  ctls[key] = c;
  return c;
}

function cancel(tabId, what) {
  const c = ctls[`${what}:${tabId}`];
  if (!c || c.cancelled) return { ok: false };
  c.cancelled = true;
  c.ac.abort();
  if (c.rid != null && port) helper('cancel', { target: c.rid }).catch(() => {});
  return { ok: true };
}

const wasCancelled = (c, e) => c.cancelled || String((e && e.message) || e) === 'CANCELLED';
const checkCtl = (c) => { if (c.cancelled) throw new Error('CANCELLED'); };

function friendly(e, kind) {
  const m = String((e && e.message) || e);
  if (m === 'PROTECTED') return { error: "Protected video, can't be saved." };
  if (/native messaging host not found|forbidden/i.test(m)) return { error: 'The AliClip helper isn\'t installed yet.', setup: true };
  if (kind === 'youtube' && /yt-dlp failed/.test(m)) {
    return { error: m.replace(/^yt-dlp failed:\s*/, '').slice(0, 300), ytdlp: true };
  }
  return { error: m.slice(0, 300) };
}

// Qualities a YouTube video offers, asked of yt-dlp once per video.
const ytHeights = new Map();
function youtubeQualities(url) {
  if (!ytHeights.has(url)) {
    ytHeights.set(url, helper('yt_formats', { url }).then((r) => ({ heights: r.heights || [], avcMax: r.avcMax || null }), (e) => { ytHeights.delete(url); throw e; }));
  }
  return ytHeights.get(url);
}

async function startJob(tabId, { mode, start, end, videoKey, height, fmt }) {
  const mp3 = fmt === 'mp3';
  if (jobs[tabId] && jobs[tabId].state === 'running') return jobs[tabId];
  const job = (jobs[tabId] = { id: Date.now(), state: 'running', stage: 'starting', progress: 0, mode });
  push(tabId);
  let kind = null;
  const hostJob = 'j' + job.id;
  let hostStarted = false;
  const ctl = newCtl(`job:${tabId}`);
  try {
    const tab = await readTab(tabId);
    const v = tab.videos.find((x) => x.key === videoKey) || tab.videos[0];
    if (!v) throw new Error('Press play on the video first.');
    const site = siteName(tab.pageUrl);
    const title = videoTitle(v, site) || cleanTitle(tab.pageTitle, site);
    const src = await resolveSource(tabId, v, tab.pageUrl);
    checkCtl(ctl);
    if (!src) throw new Error('Couldn\'t find the video stream. Press play, or reload the page and play it again.');
    if (src.protected) throw new Error('PROTECTED');
    kind = src.kind;
    const range = mode === 'section' ? { start, end } : null;
    job.title = title;
    Object.assign(job, { srcUrl: src.url, range, videoKey: v.key }); // lets a transcript reuse this file
    let res;
    if (src.kind === 'youtube') {
      job.stage = 'downloading';
      push(tabId);
      res = await helper('ytdlp', { url: src.url, start: range && range.start, end: range && range.end, title, height: height || null, fmt: mp3 ? 'mp3' : 'mp4' }, (m) => {
        job.stage = m.stage;
        job.progress = m.progress;
        pushSoon(tabId);
      }, ctl);
    } else {
      const fetchFn = (url, init) => fetch(url, { ...init, credentials: 'include' });
      res = await withHeaders([src.url, src.audioUrl].filter(Boolean), src.referer, src.origin, async () => {
        const pick = height && src.variants ? src.variants.find((x) => x.height === height) : null;
        const p = mp3
          ? await plan(src, range, fetchText, { audioOnly: true, goodAudio: true })
          : await plan(pick ? { ...src, url: pick.url } : src, range, fetchText, { maxHeight: height || null });
        const urls = p.tracks.flatMap((t) => t.items.map((i) => i.url));
        return withHeaders(urls, src.referer, src.origin, async () => {
          job.stage = 'downloading';
          await runDownload(p, {
            fetchFn,
            signal: ctl.ac.signal,
            sink: {
              start: (tracks) => helper('job_start', { job: hostJob, tracks }).then(() => { hostStarted = true; }),
              chunk: (track, bytes) => { checkCtl(ctl); return helper('job_chunk', { job: hostJob, track, data: toBase64(bytes) }); },
            },
            onProgress: (f) => { job.progress = f * 0.85; pushSoon(tabId); },
          });
          checkCtl(ctl);
          job.stage = 'saving';
          push(tabId);
          hostStarted = false;
          return helper('job_finish', { job: hostJob, title, start: range && range.start, end: range && range.end, offsets: p.offsets, duration: p.duration, fmt: mp3 ? 'mp3' : 'mp4' }, (m) => {
            job.progress = 0.85 + 0.15 * m.progress;
            pushSoon(tabId);
          }, ctl);
        });
      });
    }
    Object.assign(job, { state: 'done', progress: 1, path: res.path });
  } catch (e) {
    if (wasCancelled(ctl, e)) delete jobs[tabId]; // back to the normal buttons
    else Object.assign(job, { state: 'error' }, friendly(e, kind));
    if (hostStarted) helper('job_abort', { job: hostJob }).catch(() => {});
  }
  if (ctls[`job:${tabId}`] === ctl) delete ctls[`job:${tabId}`];
  push(tabId);
  armIdle();
  return job;
}

// ---------------- transcripts ----------------
// Route 1: captions the site already has (YouTube via yt-dlp; TikTok page data;
// a <track> on the video; WebVTT inside the HLS/DASH stream). Route 2: only the
// audio is fetched (with the tab's own access) and transcribed on the Mac.

const tjobs = {}; // tabId -> transcript job

function pushT(tabId) {
  chrome.runtime.sendMessage({ type: 'tjob', tabId, tjob: tjobs[tabId] }).catch(() => {});
}
let pushTTimer = {};
function pushTSoon(tabId) {
  if (pushTTimer[tabId]) return;
  pushTTimer[tabId] = setTimeout(() => { pushTTimer[tabId] = null; pushT(tabId); }, 250);
}

// Runs in the video's frame. Must be self-contained.
function pageCaptionsProbe(index) {
  const out = { tracks: [], tiktok: null };
  const found = [];
  const walk = (root) => {
    for (const v of root.querySelectorAll('video')) found.push(v);
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
  };
  walk(document);
  const v = found[index];
  if (v) {
    for (const t of v.querySelectorAll('track')) {
      if (!t.src || !/^(captions|subtitles|)$/.test(t.kind || '')) continue;
      out.tracks.push({ url: t.src, lang: t.srclang || '', label: t.label || '', def: t.default });
    }
  }
  // TikTok video pages carry the caption links in their page data.
  if (/(^|\.)tiktok\.com$/.test(location.hostname)) {
    try {
      const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
      const scope = JSON.parse(el.textContent).__DEFAULT_SCOPE__ || {};
      const item = scope['webapp.video-detail'] && scope['webapp.video-detail'].itemInfo.itemStruct;
      const m = location.pathname.match(/\/video\/(\d+)/);
      if (item && m && item.id === m[1]) {
        const caps = [];
        for (const c of (item.video && item.video.subtitleInfos) || []) {
          if (c.Url) caps.push({ url: c.Url, lang: c.LanguageCodeName || '', translated: c.Source === 'MT', format: c.Format || 'webvtt' });
        }
        const cla = item.video && item.video.claInfo;
        for (const c of (cla && cla.captionInfos) || []) {
          const u = c.url || (c.urlList && c.urlList[0]);
          if (u) caps.push({ url: u, lang: c.language || '', translated: c.isOriginalCaption === false, format: 'webvtt' });
        }
        out.tiktok = caps;
      }
    } catch { /* not a TikTok video page */ }
  }
  return out;
}

async function pageCaptions(tabId, v) {
  let r;
  try {
    [r] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [v.frameId] }, func: pageCaptionsProbe, args: [v.index] });
  } catch { return null; }
  const res = r && r.result;
  if (!res) return null;
  const en = (l) => /^en/i.test(l || '');
  const tk = (res.tiktok || []).filter((c) => /vtt/i.test(c.format || 'webvtt'));
  if (tk.length) {
    const c = tk.find((x) => !x.translated && en(x.lang)) || tk.find((x) => !x.translated) || tk.find((x) => en(x.lang)) || tk[0];
    return { format: 'vtt', urls: [c.url] };
  }
  if (res.tracks.length) {
    const t = res.tracks.find((x) => en(x.lang) && x.def) || res.tracks.find((x) => en(x.lang)) || res.tracks.find((x) => x.def) || res.tracks[0];
    return { format: 'vtt', urls: [t.url] };
  }
  return null;
}

// A video this tab already downloaded (same stream, and its range covers the one
// asked for) is transcribed from the file instead of fetching the audio again.
function downloadedFile(tabId, src, range) {
  const j = jobs[tabId];
  if (!src || !j || j.state !== 'done' || !j.path || j.srcUrl !== src.url) return null;
  const covers = !j.range || (range && j.range.start <= range.start + 0.5 && j.range.end >= range.end - 0.5);
  return covers ? { path: j.path, start: j.range ? j.range.start : 0 } : null;
}

async function startTranscript(tabId, { start, end, videoKey }) {
  if (tjobs[tabId] && tjobs[tabId].state === 'running') return tjobs[tabId];
  const range = start != null && end != null ? { start, end } : null;
  const tj = (tjobs[tabId] = { id: Date.now(), state: 'running', stage: 'starting', progress: 0, range, videoKey });
  pushT(tabId);
  let kind = null;
  const hostJob = 't' + tj.id;
  let hostStarted = false;
  const prog = (stage, p) => { tj.stage = stage; tj.progress = p; pushTSoon(tabId); };
  try {
    const tab = await readTab(tabId);
    const v = tab.videos.find((x) => x.key === videoKey) || tab.videos[0];
    if (!v) throw new Error('Press play on the video first.');
    const site = siteName(tab.pageUrl);
    tj.title = videoTitle(v, site) || cleanTitle(tab.pageTitle, site);
    let src = null;
    try { src = await resolveSource(tabId, v, tab.pageUrl); } catch { /* captions may still work */ }
    if (src && src.protected) throw new Error('PROTECTED');
    kind = src && src.kind;
    let res = null;
    const reuse = downloadedFile(tabId, src, range);

    if (kind === 'youtube') {
      prog('captions', 0.05);
      res = await helper('yt_transcript', { url: src.url, start: range && range.start, end: range && range.end, file: reuse }, (m) => {
        if (m.stage === 'captions') prog('captions', 0.05 + 0.1 * m.progress);
        else if (m.stage === 'audio') prog('audio', 0.15 + 0.2 * m.progress);
        else prog('transcribing', 0.35 + 0.65 * m.progress);
      });
    } else {
      prog('captions', 0.05);
      let cap = await pageCaptions(tabId, v);
      const referer = (src && src.referer) || tab.pageUrl;
      const origin = src && src.origin;
      if (!cap && src && (src.kind === 'hls' || src.kind === 'dash')) {
        cap = await withHeaders([src.url], referer, origin, () => captionPlan(src, range, fetchText)).catch(() => null);
      }
      if (cap) {
        try {
          const texts = await withHeaders(cap.urls, referer, origin, () => Promise.all(cap.urls.map(fetchText)));
          const r = await helper('captions_transcript', { format: cap.format, texts, start: range && range.start, end: range && range.end });
          if (r.paragraphs && r.paragraphs.length) res = r;
        } catch { /* fall through to the audio */ }
      }
      if (!res && reuse) {
        prog('transcribing', 0.1);
        res = await helper('file_transcribe', { file: reuse, start: range && range.start, end: range && range.end },
          (m) => prog('transcribing', 0.1 + 0.9 * m.progress)).catch(() => null);
      }
      if (!res) {
        if (!src) throw new Error('Couldn\'t find the video stream. Press play, or reload the page and play it again.');
        const fetchFn = (url, init) => fetch(url, { ...init, credentials: 'include' });
        res = await withHeaders([src.url, src.audioUrl].filter(Boolean), referer, origin, async () => {
          const p = await plan(src, range, fetchText, { audioOnly: true });
          const urls = p.tracks.flatMap((t) => t.items.map((i) => i.url));
          return withHeaders(urls, referer, origin, async () => {
            prog('audio', 0.1);
            await runDownload(p, {
              fetchFn,
              sink: {
                start: (tracks) => helper('job_start', { job: hostJob, tracks }).then(() => { hostStarted = true; }),
                chunk: (track, bytes) => helper('job_chunk', { job: hostJob, track, data: toBase64(bytes) }),
              },
              onProgress: (f) => prog('audio', 0.1 + 0.3 * f),
            });
            hostStarted = false;
            prog('transcribing', 0.4);
            return helper('job_transcribe', { job: hostJob, start: range && range.start, end: range && range.end, offsets: p.offsets, duration: p.duration },
              (m) => prog('transcribing', 0.4 + 0.6 * m.progress));
          });
        });
      }
    }
    Object.assign(tj, { state: 'done', progress: 1, result: { paragraphs: res.paragraphs, source: res.source, auto: !!res.auto, reused: !!res.reused } });
  } catch (e) {
    Object.assign(tj, { state: 'error' }, friendly(e, kind));
    if (hostStarted) helper('job_abort', { job: hostJob }).catch(() => {});
  }
  pushT(tabId);
  armIdle();
  return tj;
}

async function saveTranscript(tabId, text) {
  const tj = tjobs[tabId];
  if (!tj || tj.state !== 'done') return { error: 'Nothing to save yet.' };
  return helper('save_text', { title: tj.title, start: tj.range && tj.range.start, end: tj.range && tj.range.end, text })
    .then((r) => ({ path: r.path }), (e) => ({ error: e.message }));
}


// ---------------- social edit ----------------
// Two steps, so the title can be edited before rendering: prep (the section's
// clip, its words and a generated title, kept in the helper's cache) and render
// (1080x1920 MP4 with the title above the picture and captions below it).

const sjobs = {}; // tabId -> social job
const SOCIAL_MAX = 180.5; // seconds

function pushS(tabId) {
  chrome.runtime.sendMessage({ type: 'sjob', tabId, sjob: sjobs[tabId] }).catch(() => {});
}
let pushSTimer = {};
function pushSSoon(tabId) {
  if (pushSTimer[tabId]) return;
  pushSTimer[tabId] = setTimeout(() => { pushSTimer[tabId] = null; pushS(tabId); }, 250);
}
const sBusy = (sj) => !!(sj && (sj.state === 'prep' || sj.state === 'render'));

async function startSocial(tabId, { start, end, videoKey }) {
  if (sBusy(sjobs[tabId])) return sjobs[tabId];
  const range = start != null && end != null ? { start, end } : null;
  const sj = (sjobs[tabId] = { id: Date.now(), state: 'prep', stage: 'starting', progress: 0, range, videoKey });
  pushS(tabId);
  let kind = null;
  const hostJob = 's' + sj.id;
  let hostStarted = false;
  const ctl = newCtl(`social:${tabId}`);
  const prog = (stage, p) => { sj.stage = stage; sj.progress = p; pushSSoon(tabId); };
  // Helper stages -> one bar: download 0-60%, join 60-70%, transcribe 70-100%.
  const onHelper = (m) => {
    if (m.stage === 'downloading') prog('downloading', 0.6 * m.progress);
    else if (m.stage === 'saving') prog('downloading', 0.6 + 0.1 * m.progress);
    else if (m.stage === 'transcribing') prog('transcribing', 0.7 + 0.3 * m.progress);
  };
  try {
    if (range && range.end - range.start > SOCIAL_MAX) throw new Error('Pick a section of 3 minutes or less.');
    const tab = await readTab(tabId);
    const v = tab.videos.find((x) => x.key === videoKey) || tab.videos[0];
    if (!v) throw new Error('Press play on the video first.');
    if (!range && !(v.duration > 0 && v.duration <= SOCIAL_MAX)) throw new Error('Pick a section of 3 minutes or less.');
    const site = siteName(tab.pageUrl);
    const title = videoTitle(v, site) || cleanTitle(tab.pageTitle, site);
    const src = await resolveSource(tabId, v, tab.pageUrl);
    if (!src) throw new Error('Couldn\'t find the video stream. Press play, or reload the page and play it again.');
    checkCtl(ctl);
    if (src.protected) throw new Error('PROTECTED');
    kind = src.kind;
    sj.title = title;
    const context = { title, pageTitle: tab.pageTitle, site, pageUrl: tab.pageUrl };
    const prep = 'p' + sj.id;
    const common = { prep, start: range && range.start, end: range && range.end, context };
    let res;
    if (src.kind === 'youtube') {
      prog('downloading', 0.02);
      res = await helper('social_prep', { ...common, url: src.url }, onHelper, ctl);
    } else {
      const fetchFn = (url, init) => fetch(url, { ...init, credentials: 'include' });
      res = await withHeaders([src.url, src.audioUrl].filter(Boolean), src.referer, src.origin, async () => {
        const p = await plan(src, range, fetchText, {});
        const urls = p.tracks.flatMap((t) => t.items.map((i) => i.url));
        return withHeaders(urls, src.referer, src.origin, async () => {
          prog('downloading', 0.02);
          await runDownload(p, {
            fetchFn,
            signal: ctl.ac.signal,
            sink: {
              start: (tracks) => helper('job_start', { job: hostJob, tracks }).then(() => { hostStarted = true; }),
              chunk: (track, bytes) => { checkCtl(ctl); return helper('job_chunk', { job: hostJob, track, data: toBase64(bytes) }); },
            },
            onProgress: (f) => prog('downloading', 0.6 * f),
          });
          checkCtl(ctl);
          hostStarted = false;
          return helper('social_prep', { ...common, job: hostJob, offsets: p.offsets, duration: p.duration }, onHelper, ctl);
        });
      });
    }
    Object.assign(sj, { state: 'ready', progress: 1, prep, title: res.title, titleRev: 0, wordsSource: res.wordsSource, words: res.words });
  } catch (e) {
    if (wasCancelled(ctl, e)) delete sjobs[tabId]; // closes the panel
    else Object.assign(sj, { state: 'error', failed: 'prep' }, friendly(e, kind));
    if (hostStarted) helper('job_abort', { job: hostJob }).catch(() => {});
  }
  if (ctls[`social:${tabId}`] === ctl) delete ctls[`social:${tabId}`];
  pushS(tabId);
  armIdle();
  return sj;
}

// "Write with Claude": a "{who} on {topic}" title from the section's transcript.
async function aiTitle(tabId) {
  const sj = sjobs[tabId];
  if (!sj || !sj.prep || sBusy(sj) || (sj.ai && sj.ai.state === 'running')) return;
  sj.ai = { state: 'running' };
  pushS(tabId);
  try {
    const r = await helper('social_title', { prep: sj.prep });
    Object.assign(sj, { title: r.title, titleRev: (sj.titleRev || 0) + 1, ai: { state: 'done' } });
  } catch (e) {
    const m = String((e && e.message) || e);
    sj.ai = m === 'NO_KEY' ? { state: 'error', noKey: true, error: 'No Claude API key yet.' } : { state: 'error', ...friendly(e, null) };
  }
  pushS(tabId);
  armIdle();
}

// "Generate tweet": '{who} on {topic}:' + a word-for-word quote from the section.
async function aiTweet(tabId) {
  const sj = sjobs[tabId];
  if (!sj || !sj.prep || (sj.tw && sj.tw.state === 'running')) return;
  sj.tw = { state: 'running' };
  pushS(tabId);
  try {
    const r = await helper('social_tweet', { prep: sj.prep });
    Object.assign(sj, { tweet: r.tweet, tweetRev: (sj.tweetRev || 0) + 1, tw: { state: 'done' } });
  } catch (e) {
    const m = String((e && e.message) || e);
    sj.tw = m === 'NO_KEY' ? { state: 'error', noKey: true, error: 'No Claude API key yet.' } : { state: 'error', ...friendly(e, null) };
  }
  pushS(tabId);
  armIdle();
}

async function renderSocial(tabId, { title, captions }) {
  const sj = sjobs[tabId];
  if (!sj || !sj.prep || sBusy(sj)) return sj;
  Object.assign(sj, { state: 'render', stage: 'title', progress: 0, title, captions, path: null, error: null });
  pushS(tabId);
  const ctl = newCtl(`social:${tabId}`);
  try {
    const r = await helper('social_render', { prep: sj.prep, title, captions }, (m) => {
      sj.stage = m.stage === 'saving' ? 'rendering' : m.stage; // title -> captions -> rendering
      sj.progress = m.stage === 'saving' ? m.progress : 0;
      pushSSoon(tabId);
    }, ctl);
    Object.assign(sj, { state: 'done', progress: 1, path: r.path });
  } catch (e) {
    if (wasCancelled(ctl, e)) Object.assign(sj, { state: 'ready', progress: 1 }); // keep the clip ready to render again
    else Object.assign(sj, { state: 'error', failed: 'render' }, friendly(e, null));
  }
  if (ctls[`social:${tabId}`] === ctl) delete ctls[`social:${tabId}`];
  pushS(tabId);
  armIdle();
  return sj;
}

// ---------------- optional features: Transcripts and Social clips ----------------
// The popup asks which are installed ('layers'); if one is missing it offers to
// install it, and when the install finishes the action the user clicked runs.

let ijob = null; // {layer, state: 'running'|'done'|'error', stage, progress, error}

function pushI() {
  chrome.runtime.sendMessage({ type: 'ijob', ijob }).catch(() => {});
}

async function layers() {
  try { return { ok: true, ...(await helper('layers')) }; } catch (e) { return { ok: false, error: e.message }; }
}

function installLayer(layer, then) {
  if (ijob && ijob.state === 'running') return ijob;
  ijob = { layer, state: 'running', stage: 'starting', progress: 0 };
  pushI();
  let last = 0;
  helper('install_layer', { layer }, (m) => {
    Object.assign(ijob, { stage: m.stage, progress: m.progress });
    if (Date.now() - last > 250) { last = Date.now(); pushI(); }
  }).then(() => {
    ijob = { layer, state: 'done', progress: 1 };
    pushI();
    if (then && then.cmd === 'transcript') startTranscript(then.tabId, then);
    if (then && then.cmd === 'social') startSocial(then.tabId, then);
  }, (e) => {
    ijob = { layer, state: 'error', error: friendly(e).error };
    pushI();
  }).finally(armIdle);
  return ijob;
}

// ---------------- popup messages ----------------

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    switch (msg.cmd) {
      case 'status': return status(msg.tabId, msg.videoKey).then((s) => ({ ...s, tjob: tjobs[msg.tabId] || null, sjob: sjobs[msg.tabId] || null, ijob }));
      case 'layers': return layers();
      case 'install': return installLayer(msg.layer, msg.then);
      case 'social': startSocial(msg.tabId, msg); return { ok: true };
      case 'socialRender': renderSocial(msg.tabId, msg); return { ok: true };
      case 'socialAI': aiTitle(msg.tabId); return { ok: true };
      case 'socialTweet': aiTweet(msg.tabId); return { ok: true };
      case 'socialTweetText': if (sjobs[msg.tabId]) sjobs[msg.tabId].tweet = msg.text; return { ok: true };
      case 'socialTitle': if (sjobs[msg.tabId] && !sBusy(sjobs[msg.tabId])) sjobs[msg.tabId].title = msg.title; return { ok: true };
      case 'socialClose': if (sjobs[msg.tabId] && !sBusy(sjobs[msg.tabId])) sjobs[msg.tabId].closed = true; return { ok: true };
      case 'transcript': startTranscript(msg.tabId, msg); return { ok: true };
      case 'saveTranscript': return saveTranscript(msg.tabId, msg.text);
      case 'now': return currentTime(msg.tabId, msg.frameId, msg.index);
      case 'start': startJob(msg.tabId, msg); return { ok: true };
      case 'cancel': return cancel(msg.tabId, msg.what);
      case 'ytQualities': return youtubeQualities(msg.url).then((r) => r, (e) => ({ heights: [], error: e.message }));
      case 'reveal': return helper('reveal', { path: msg.path }).catch((e) => ({ error: e.message }));
      case 'clearJob': if (jobs[msg.tabId] && jobs[msg.tabId].state !== 'running') delete jobs[msg.tabId]; return { ok: true };
      default: return { error: 'unknown command' };
    }
  })().then(reply, (e) => reply({ error: String(e.message || e) }));
  return true;
});
