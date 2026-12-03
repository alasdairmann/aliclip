const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);

let tabId = null;
let st = null; // last status from the background
let videoKey = null;
let pollTimer = null;

// ---------- time helpers ----------

export function parseTime(s) {
  s = String(s || '').trim();
  if (!s) return null;
  let m;
  if ((m = /^(\d+(?:\.\d+)?)$/.exec(s))) return +m[1];
  if ((m = /^(\d+):([0-5]?\d(?:\.\d+)?)$/.exec(s))) return +m[1] * 60 + +m[2];
  if ((m = /^(\d+):([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/.exec(s))) return +m[1] * 3600 + +m[2] * 60 + +m[3];
  return NaN;
}

export function fmt(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function fmtLen(sec) {
  sec = Math.round(sec);
  if (sec < 60) return `${sec} s`;
  const m = Math.floor(sec / 60), s = sec % 60;
  return s ? `${m} min ${s} s` : `${m} min`;
}

// ---------- rendering ----------

function show(which) {
  for (const id of ['loading', 'message', 'ready']) $(id).hidden = id !== which;
}

function render() {
  $('setup').hidden = !(st && st.helper && !st.helper.ok);
  if (!st) return;
  if (st.page === 'unsupported') {
    show('message');
    $('message').textContent = 'AliClip can\'t read this page. Open a page with a video on it.';
  } else if (st.page === 'novideo' || (st.page === 'ok' && !st.source && !st.protected)) {
    show('message');
    $('message').textContent = 'Press play on the video first. If it\'s already playing, reload the page and press play again.';
  } else {
    show('ready');
    const v = st.video;
    $('title').textContent = st.title;
    $('title').title = st.title;
    const bits = [st.site];
    if (v.live) bits.push('Live');
    else if (v.duration > 0) bits.push(fmt(v.duration));
    const showPicker = renderQuality();
    if (v.height && !showPicker) bits.push(`${v.height}p`);
    $('meta').textContent = bits.filter(Boolean).join(' · ');
    const n = st.videos.length;
    $('switcher').hidden = n < 2;
    $('which').textContent = `${st.videos.indexOf(v.key) + 1} of ${n}`;
    $('protected').hidden = !st.protected;
    $('controls').hidden = !!st.protected;
    validate();
  }
  renderJob();
  // Keep checking while we're waiting for the video to start.
  clearTimeout(pollTimer);
  if (st.page !== 'unsupported' && (!st.source && !st.protected)) pollTimer = setTimeout(refresh, 1500);
}

function running() {
  return !!(st && st.job && st.job.state === 'running');
}

// While a download or social clip is working, its button becomes Cancel.
const cancelling = { job: false, social: false };
function asCancel(btn, busy, what) {
  if (!busy) cancelling[what] = false;
  btn.classList.toggle('cancel', busy);
  if (!busy) return false;
  btn.textContent = cancelling[what] ? 'Cancelling…' : 'Cancel';
  btn.disabled = cancelling[what];
  return true;
}
async function cancelRun(what) {
  cancelling[what] = true;
  validate();
  const r = await send({ cmd: 'cancel', tabId, what });
  // Nothing to cancel (already finished, or Chrome restarted the background): just re-read the state.
  if (!r || !r.ok) { cancelling[what] = false; await refresh(); }
}

let range = null; // valid From/To as {start, end}, or null (whole video)

// ---------- quality / format (MP4 at a chosen quality, or MP3) ----------

const chosen = {}; // videoKey -> {fmt: 'mp4'|'mp3', height}
const yt = {}; // YouTube url -> {heights, avcMax} once yt-dlp has listed them

const qLabel = (h) => (h >= 4000 ? '8K' : h >= 2000 ? '4K' : `${h}p`);

function formatInfo() {
  const src = st && st.source;
  if (!src) return { heights: [], best: null, slowAbove: null };
  if (src.kind === 'youtube') {
    const y = yt[src.url];
    // Default = best H.264 quality (no conversion). Higher (4K) is offered but converts.
    return y && y.heights ? { heights: y.heights, best: y.avcMax || y.heights[0], slowAbove: y.avcMax } : { heights: [], best: null, slowAbove: null };
  }
  const hs = src.heights || [];
  return { heights: hs, best: hs[0] || null, slowAbove: null };
}

function currentFormat() {
  const f = formatInfo();
  const c = st && st.video && chosen[st.video.key];
  if (c && (c.fmt === 'mp3' || f.heights.includes(c.height))) return c;
  return { fmt: 'mp4', height: f.best };
}

function renderQuality() {
  const src = st.source;
  if (src && src.kind === 'youtube' && !yt[src.url]) {
    yt[src.url] = { loading: true };
    send({ cmd: 'ytQualities', url: src.url }).then((r) => {
      yt[src.url] = { heights: (r && r.heights) || [], avcMax: r && r.avcMax };
      if (st && st.source && st.source.url === src.url) render();
    });
  }
  const cur = currentFormat();
  $('fmt').hidden = !src;
  $('fmt-label').textContent = cur.fmt === 'mp3' ? 'MP3' : cur.height ? qLabel(cur.height) : 'Best';
  $('fmt-btn').disabled = running();
  buildMenu();
  return true;
}

function buildMenu() {
  const menu = $('fmt-menu');
  const f = formatInfo();
  const cur = currentFormat();
  menu.textContent = '';
  const head = (t) => { const d = document.createElement('div'); d.className = 'fmt-head'; d.textContent = t; menu.append(d); };
  const item = (label, note, selected, pick) => {
    const b = document.createElement('button');
    b.className = 'fmt-item' + (selected ? ' on' : '');
    b.setAttribute('role', 'option');
    b.setAttribute('aria-selected', selected ? 'true' : 'false');
    b.innerHTML = '<span class="tick">✓</span><span class="lbl"></span><span class="note"></span>';
    b.querySelector('.lbl').textContent = label;
    b.querySelector('.note').textContent = note || '';
    b.onclick = () => { chosen[st.video.key] = pick; closeMenu(); render(); };
    menu.append(b);
  };
  head('Video · MP4');
  if (f.heights.length) {
    for (const h of f.heights) {
      // YouTube above its H.264 maximum (e.g. 4K) gets converted, so it's slower.
      const note = f.slowAbove && h > f.slowAbove ? 'slower' : f.slowAbove && h === f.best ? 'default' : '';
      item(qLabel(h), note, cur.fmt === 'mp4' && cur.height === h, { fmt: 'mp4', height: h });
    }
  } else {
    item('Best quality', '', cur.fmt === 'mp4', { fmt: 'mp4', height: null });
  }
  const hr = document.createElement('div');
  hr.className = 'fmt-sep';
  menu.append(hr);
  head('Audio');
  item('MP3', 'audio only', cur.fmt === 'mp3', { fmt: 'mp3', height: null });
}

// Chrome sizes the popup to its content; grow it while the menu is open so the menu is never cut off.
function openMenu() {
  $('fmt-menu').hidden = false;
  $('fmt-btn').setAttribute('aria-expanded', 'true');
  document.body.style.minHeight = `${Math.ceil($('fmt-menu').getBoundingClientRect().bottom + 8)}px`;
}
function closeMenu() {
  $('fmt-menu').hidden = true;
  $('fmt-btn').setAttribute('aria-expanded', 'false');
  document.body.style.minHeight = '';
}
$('fmt-btn').onclick = (e) => { e.stopPropagation(); $('fmt-menu').hidden ? openMenu() : closeMenu(); };
document.addEventListener('click', (e) => { if (!$('fmt').contains(e.target)) closeMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });

// ---------- times + the one download button ----------

function validate() {
  const v = st && st.video;
  if (!v) return;
  const busy = running(); // without the helper, buttons stay clickable and show the setup command
  $('next-minute').disabled = busy || v.live;
  $('fmt-btn').disabled = busy;
  $('from').disabled = $('to').disabled = v.live;
  const fromTxt = $('from').value.trim(), toTxt = $('to').value.trim();
  const a = parseTime(fromTxt), b = parseTime(toTxt);
  let err = '';
  $('from').classList.toggle('bad', Number.isNaN(a));
  $('to').classList.toggle('bad', Number.isNaN(b));
  if (v.live) err = 'Live stream: sections work once the replay is up.';
  else if (Number.isNaN(a) || Number.isNaN(b)) err = 'Use 41:10, 1:02:30 or seconds.';
  else if ((a === null) !== (b === null)) err = 'Fill in both times, or clear them for the whole video.';
  else if (a !== null) {
    if (b <= a) err = 'To must be after From.';
    else if (v.duration > 0 && b > v.duration + 0.5) err = `The video is only ${fmt(v.duration)} long.`;
  }
  const typed = !!(fromTxt || toTxt);
  const ok = !v.live && a !== null && b !== null && !err;
  range = ok ? { start: a, end: b } : null;
  const btn = $('download');
  const mp3 = currentFormat().fmt === 'mp3';
  btn.textContent = range ? `Download section${mp3 ? ' as MP3' : ''} · ${fmtLen(b - a)}` : typed ? 'Download section' : mp3 ? 'Download MP3' : 'Download video';
  btn.disabled = busy || (typed && !range);
  asCancel(btn, busy, 'job');
  if (socialAsk && !err) err = socialAsk;
  $('time-error').textContent = err;
  $('clear-times').hidden = !typed;
  $('social').disabled = v.live || (typed && !range) || sBusy() || installing('social');
  markOptional('social', 's-off', 'social', 'Social clips');
  const sr = socialRange();
  $('s-what').textContent = sr.ok ? (sr.range ? `Section ${fmt(sr.range.start)}–${fmt(sr.range.end)}` : 'Whole video')
    : 'Vertical video for TikTok, Reels and Shorts (3 min or less)';
  renderT();
  renderS();
  renderI();
}

// ---------- transcript ----------

const sameRange = (x, y) => (!x && !y) || (x && y && x.start === y.start && x.end === y.end);

function transcriptText() {
  const tj = st && st.tjob;
  if (!tj || !tj.result) return '';
  const ts = $('tr-ts').checked;
  return tj.result.paragraphs.map((p) => (ts ? `[${fmt(p.t)}] ` : '') + p.text).join('\n\n');
}

function renderT() {
  const v = st && st.video;
  if (!v) return;
  const tj = st.tjob;
  const mine = tj && sameRange(tj.range, range) && (!tj.videoKey || tj.videoKey === v.key);
  const runningT = !!(tj && tj.state === 'running');
  const done = !!(mine && tj.state === 'done');
  $('tr-start').hidden = runningT || done;
  $('tr-run').hidden = !runningT;
  $('tr-done').hidden = !done;
  $('extract').disabled = installing('transcribe');
  markOptional('extract', 'tr-off', 'transcribe', 'Transcripts');
  $('tr-scope').textContent = range ? `Section ${fmt(range.start)}–${fmt(range.end)}` : 'Whole video';
  $('tr-err').textContent = mine && tj.state === 'error' ? (tj.error || 'Something went wrong.') : '';
  if (runningT) {
    $('tr-fill').style.width = `${Math.round((tj.progress || 0) * 100)}%`;
    const pct = Math.round((tj.progress || 0) * 100);
    $('tr-text').textContent = {
      starting: 'Starting…', captions: 'Looking for captions…', audio: `Getting the audio… ${pct}%`, transcribing: `Transcribing on your Mac… ${pct}%`,
    }[tj.stage] || `Working… ${pct}%`;
  }
  if (done) {
    const r = tj.result;
    const words = r.paragraphs.reduce((n, p) => n + p.text.split(/\s+/).length, 0);
    const from = r.source === 'captions' ? (r.auto ? "From the video's auto-captions" : "From the video's captions")
      : r.reused ? 'Transcribed on your Mac from your download' : 'Transcribed on your Mac';
    $('tr-info').textContent = `${from} · ${words.toLocaleString()} words`;
  }
}

$('extract').onclick = () => {
  const msg = { cmd: 'transcript', tabId, videoKey };
  if (range) Object.assign(msg, range);
  gate('transcribe', msg, () => runExtract(msg));
};

function runExtract(msg) {
  st.tjob = { state: 'running', stage: 'starting', progress: 0, range, videoKey };
  savedPath = null;
  $('tr-save').textContent = 'Download';
  $('tr-copy').textContent = 'Copy';
  renderT();
  send(msg);
}

$('tr-copy').onclick = async () => {
  await navigator.clipboard.writeText(transcriptText());
  $('tr-copy').textContent = 'Copied';
  setTimeout(() => { $('tr-copy').textContent = 'Copy'; }, 1500);
};

let savedPath = null;
$('tr-save').onclick = async () => {
  if (savedPath) { send({ cmd: 'reveal', path: savedPath }); return; }
  const r = await send({ cmd: 'saveTranscript', tabId, text: transcriptText() });
  if (r && r.path) {
    savedPath = r.path;
    $('tr-save').textContent = 'Show in Finder';
  } else {
    $('tr-err').textContent = (r && r.error) || 'Couldn\'t save the file.';
  }
};

$('tr-ts').checked = true; // timestamps are on every time the popup opens
$('tr-ts').onchange = () => {
  savedPath = null; // the saved file no longer matches what Copy gives you
  $('tr-save').textContent = 'Download';
};

// ---------- social edit ----------

const SOCIAL_MAX = 180.5;
let socialAsk = ''; // "pick a section" message after clicking Social edit without one
const sBusy = () => !!(st && st.sjob && (st.sjob.state === 'prep' || st.sjob.state === 'render'));
let titleFilledFor = null; // "prep:rev" whose title is in the box (so typing isn't overwritten; Claude's title bumps rev)
const titleKey = (sj) => `${sj.prep}:${sj.titleRev || 0}`;
let tweetFilledFor = null;
const tweetKey = (sj) => `${sj.prep}:${sj.tweetRev || 0}`;
// Write with Claude / Generate tweet are optional extras: titles and tweets can just be typed.
const KEY_HELP = '<b>Optional, you can skip this.</b> Type the title and tweet yourself, or let Claude write them using your own Anthropic API key (a cent or two each). '
  + 'To add a key, run this in Terminal. When it says <i>password data for new item</i>, paste the API key there, not your Mac password, and press Return (nothing shows while you paste):'
  + '<code>security add-generic-password -U -a "$USER" -s "AliClip Anthropic API key" -w</code>';
let keyHelp = null; // 'ai' or 'tw': which Claude button was clicked without a key

function socialRange() {
  const v = st.video;
  if (range) return range.end - range.start <= SOCIAL_MAX ? { ok: true, range } : { ok: false };
  const typed = !!($('from').value.trim() || $('to').value.trim());
  return !typed && v.duration > 0 && v.duration <= SOCIAL_MAX ? { ok: true, range: null } : { ok: false };
}

function renderS() {
  const sj = st && st.sjob;
  const v = st && st.video;
  const panel = $('social-panel');
  panel.hidden = !(sj && v && (!sj.videoKey || sj.videoKey === v.key) && !sj.closed);
  $('s-start').hidden = !panel.hidden;
  if (panel.hidden) return;
  const r = sj.range;
  $('s-scope').textContent = r ? `${fmt(r.start)}–${fmt(r.end)}` : 'Whole video';
  const prepping = sj.state === 'prep';
  const rendering = sj.state === 'render';
  const prepFailed = sj.state === 'error' && sj.failed === 'prep';
  const box = $('s-title');
  if (sj.prep && titleFilledFor !== titleKey(sj)) {
    box.value = sj.title || '';
    titleFilledFor = titleKey(sj);
  }
  if (prepping || prepFailed) box.value = '';
  box.disabled = prepping || rendering || prepFailed;
  box.placeholder = prepping ? 'Getting the clip…' : 'Title';
  const ai = sj.ai || {};
  $('s-ai').disabled = !sj.prep || prepping || rendering || ai.state === 'running';
  $('s-ai').textContent = ai.state === 'running' ? 'Writing…' : 'Write with Claude';
  $('s-caps').disabled = prepping || rendering || prepFailed;
  $('s-render').disabled = prepping || rendering || prepFailed || ai.state === 'running' || !box.value.trim();
  $('s-render').textContent = sj.state === 'done' ? 'Render again' : 'Render';
  $('s-render').classList.toggle('primary', !(prepping || rendering));
  asCancel($('s-render'), prepping || rendering, 'social');
  $('s-note').textContent = ai.state === 'error' ? ai.error : '';
  $('s-note').classList.remove('note');
  $('s-note').classList.toggle('err', ai.state === 'error');
  if (ai.state === 'error' && ai.noKey) {
    $('s-note').innerHTML = KEY_HELP;
    $('s-note').classList.remove('err');
  }
  const nk = noKey();
  for (const id of ['s-ai', 's-tw-gen']) {
    $(id).classList.toggle('off', nk);
    if (nk) $(id).title = 'Optional: needs your own Anthropic API key. Click for how, or just type it yourself.';
  }
  if (!nk) keyHelp = null;
  if (keyHelp === 'ai' && ai.state !== 'error') { $('s-note').innerHTML = KEY_HELP; $('s-note').className = 'hint note'; }
  // Tweet draft
  const tw = sj.tw || {};
  const tbox = $('s-tweet');
  if (sj.prep && tweetFilledFor !== tweetKey(sj)) {
    tbox.value = sj.tweet || '';
    tweetFilledFor = tweetKey(sj);
  }
  if (prepping || prepFailed) tbox.value = '';
  tbox.disabled = prepping || prepFailed || tw.state === 'running';
  $('s-tw-gen').disabled = !sj.prep || prepping || tw.state === 'running';
  $('s-tw-gen').textContent = tw.state === 'running' ? 'Writing…' : tbox.value.trim() ? 'Generate again' : 'Generate tweet';
  $('s-tw-copy').disabled = !tbox.value.trim();
  $('s-tw-note').textContent = tw.state === 'error' ? tw.error : '';
  $('s-tw-note').className = 'hint';
  if (keyHelp === 'tw' && tw.state !== 'error') { $('s-tw-note').innerHTML = KEY_HELP; $('s-tw-note').className = 'hint note'; }
  $('s-tw-note').classList.toggle('err', tw.state === 'error');
  if (tw.state === 'error' && tw.noKey) $('s-tw-note').innerHTML = KEY_HELP;
  $('s-run').hidden = !(prepping || rendering);
  renderSteps(sj, prepping, rendering);
  const pct = Math.round((sj.progress || 0) * 100);
  $('s-fill').style.width = `${pct}%`;
  $('s-text').textContent = rendering ? `Rendering… ${pct}%` : {
    starting: 'Starting…', downloading: `Getting the clip… ${pct}%`, transcribing: `Transcribing for captions… ${pct}%`,
  }[sj.stage] || `Working… ${pct}%`;
  $('s-done').hidden = sj.state !== 'done';
  $('s-err').textContent = sj.state === 'error' ? (sj.error || 'Something went wrong.') : '';
}

// Small grey checklist under the bar: ✓ done, • still to do, the current step brighter.
function renderSteps(sj, prepping, rendering) {
  const ul = $('s-steps');
  ul.textContent = '';
  if (!prepping && !rendering) return;
  const pct = Math.round((sj.progress || 0) * 100);
  const prepAt = { starting: 0, downloading: 0, transcribing: 1 }[sj.stage] ?? 2;
  const steps = [
    ['Download clip', prepping ? prepAt : 3, 0],
    ['Transcribe for captions', prepping ? prepAt : 3, 1],
    ['Write title', prepping ? prepAt : 3, 2],
  ];
  if (rendering) {
    const caps = $('s-caps').checked;
    const at = { rendering: 2, captions: 1, title: 0 }[sj.stage] ?? 0;
    steps.push(['Place title', at, 0]);
    if (caps) steps.push(['Add captions', at, 1]);
    steps.push(['Render video', at, 2, pct]);
  }
  for (const [label, at, i, p] of steps) {
    const li = document.createElement('li');
    const state = i < at ? 'done' : i === at ? 'active' : 'pending';
    li.className = state;
    const ic = document.createElement('span');
    ic.className = 'ic';
    ic.textContent = state === 'done' ? '✓' : '•';
    li.append(ic, state === 'active' ? `${label}…${p > 0 ? ` ${p}%` : ''}` : label);
    ul.append(li);
  }
}

$('social').onclick = () => {
  const sr = socialRange();
  if (!sr.ok) {
    socialAsk = range ? `That's ${fmtLen(range.end - range.start)}. Social clips take 3 min or less: shorten the section.`
      : 'Social clips take 3 min or less: pick a section above (Select next minute is the quick way).';
    validate();
    $(range ? 'to' : 'from').focus();
    return;
  }
  socialAsk = '';
  const msg = { cmd: 'social', tabId, videoKey };
  if (sr.range) Object.assign(msg, sr.range);
  gate('social', msg, () => {
    st.sjob = { state: 'prep', stage: 'starting', progress: 0, range: sr.range, videoKey };
    titleFilledFor = null;
    validate();
    send(msg);
  });
};

// ---------- optional features: install on first use ----------
// Transcripts and Social clips need extra downloads. If one isn't installed, a small
// panel says what it needs; Install has the helper set it up, then runs the click.

let layerInfo = null; // helper's 'layers' reply
const SLOT = { transcribe: 'transcript-slot', social: 'social-slot' };
const installing = (layer) => !!(st && st.ijob && st.ijob.state === 'running' && (!layer || st.ijob.layer === layer));
let pendingInstall = null; // {layer, msg}
// Known missing (only once the helper has answered; until then nothing is dimmed).
const missing = (layer) => !!(layerInfo && layerInfo.ok && layerInfo[layer] && !layerInfo[layer].installed);
const noKey = () => !!(layerInfo && layerInfo.ok && layerInfo.social && layerInfo.social.claude && !layerInfo.social.claude.key);
async function loadLayers() {
  if (!st || !st.helper || !st.helper.ok) return;
  const r = await send({ cmd: 'layers' });
  if (r && r.ok) layerInfo = r;
  if (st.video) validate();
}
function markOptional(btnId, tagId, layer, what) {
  const off = missing(layer) && !installing(layer);
  $(btnId).classList.toggle('off', off);
  $(tagId).hidden = !off;
  $(btnId).title = off ? `Optional: ${what} isn't installed yet. Click to see what it needs.` : '';
}

async function gate(layer, msg, go) {
  if (!layerInfo || !layerInfo.ok) layerInfo = await send({ cmd: 'layers' });
  // An older helper without 'layers': carry on as before.
  if (!layerInfo || !layerInfo.ok || !layerInfo[layer] || layerInfo[layer].installed) return go();
  pendingInstall = { layer, msg };
  $('i-err').textContent = '';
  renderI();
}

function installText(layer) {
  const L = (layerInfo && layerInfo[layer]) || {};
  const size = `About ${L.downloadMB || '?'} MB to download, ${L.diskMB || '?'} MB on your Mac.`;
  if (layer === 'transcribe') {
    return `Optional. Transcripts need a free, open-source speech-to-text model that runs entirely on your Mac. ${size}`;
  }
  return L.needsTranscribe
    ? `Optional. Social clips need a free, open-source speech-to-text model that runs entirely on your Mac (for the captions), plus a small image library. ${size}`
    : `Optional. Social clips need a small image library for the title and captions. ${size}`;
}

function renderI() {
  const ij = st && st.ijob;
  const run = ij && ij.state === 'running';
  const layer = run ? ij.layer : pendingInstall && pendingInstall.layer;
  const panel = $('install');
  if (!layer || !st.video) { panel.hidden = true; return; }
  const slot = $(SLOT[layer]);
  if (panel.parentNode !== slot) slot.append(panel);
  panel.hidden = false;
  $('i-text').textContent = run ? (layer === 'transcribe' ? 'Installing Transcripts…' : 'Installing Social clips…') : installText(layer);
  $('i-ask').hidden = run;
  $('i-run').hidden = !run;
  if (run) {
    const pct = Math.round((ij.progress || 0) * 100);
    $('i-fill').style.width = `${pct}%`;
    $('i-stage').textContent = {
      packages: `Installing Python packages… ${pct}%`, model: `Downloading the speech model… ${pct}%`, unpacking: `Unpacking the speech model… ${pct}%`,
    }[ij.stage] || 'Starting…';
  }
  if (ij && ij.state === 'error' && pendingInstall && ij.layer === pendingInstall.layer) $('i-err').textContent = ij.error || 'The install didn\'t finish.';
}

$('i-yes').onclick = () => {
  const { layer, msg } = pendingInstall;
  $('i-err').textContent = '';
  st.ijob = { layer, state: 'running', stage: 'starting', progress: 0 };
  validate();
  renderI();
  send({ cmd: 'install', layer, then: msg });
};
$('i-no').onclick = () => { pendingInstall = null; renderI(); };

$('s-render').onclick = () => {
  if (sBusy()) { cancelRun('social'); return; }
  const title = $('s-title').value;
  const captions = $('s-caps').checked;
  Object.assign(st.sjob, { state: 'render', stage: 'title', progress: 0, title });
  validate();
  send({ cmd: 'socialRender', tabId, title, captions });
};

let titleTimer = null;
$('s-title').oninput = () => {
  $('s-render').disabled = !$('s-title').value.trim();
  clearTimeout(titleTimer);
  const title = $('s-title').value;
  if (st.sjob) st.sjob.title = title;
  titleTimer = setTimeout(() => send({ cmd: 'socialTitle', tabId, title }), 300);
};
// Two lines at most: a third Enter is ignored.
$('s-title').onkeydown = (e) => {
  if (e.key === 'Enter' && $('s-title').value.split('\n').length >= 2) e.preventDefault();
};
// Without a key, the Claude buttons explain they're optional (re-checking first, in case the key was just added).
async function needKey(which) {
  if (!noKey()) return false;
  await loadLayers();
  if (!noKey()) return false;
  keyHelp = keyHelp === which ? null : which; // a second click hides it again
  renderS();
  return true;
}
$('s-ai').onclick = async () => {
  if (await needKey('ai')) return;
  st.sjob.ai = { state: 'running' };
  renderS();
  send({ cmd: 'socialAI', tabId });
};
$('s-tw-gen').onclick = async () => {
  if (await needKey('tw')) return;
  st.sjob.tw = { state: 'running' };
  renderS();
  send({ cmd: 'socialTweet', tabId });
};
let tweetTimer = null;
$('s-tweet').oninput = () => {
  const text = $('s-tweet').value;
  if (st.sjob) st.sjob.tweet = text;
  $('s-tw-copy').disabled = !text.trim();
  clearTimeout(tweetTimer);
  tweetTimer = setTimeout(() => send({ cmd: 'socialTweetText', tabId, text }), 300);
};
$('s-tw-copy').onclick = async () => {
  await navigator.clipboard.writeText($('s-tweet').value);
  $('s-tw-copy').textContent = 'Copied';
  setTimeout(() => { $('s-tw-copy').textContent = 'Copy'; }, 1500);
};
$('s-reveal').onclick = () => send({ cmd: 'reveal', path: st.sjob && st.sjob.path });
$('s-close').onclick = () => {
  if (st.sjob) st.sjob.closed = true;
  send({ cmd: 'socialClose', tabId });
  renderS();
};

function renderJob() {
  const job = st && st.job;
  const box = $('job');
  box.hidden = !job;
  if (!job) { validate(); return; } // e.g. cancelled: put the buttons back
  box.className = job.state;
  $('bar-fill').style.width = `${Math.round((job.progress || 0) * 100)}%`;
  const actions = $('job-actions');
  actions.textContent = '';
  if (job.state === 'running') {
    const pct = Math.round((job.progress || 0) * 100);
    $('job-text').textContent = job.stage === 'saving' ? `Saving… ${pct}%` : job.stage === 'starting' ? 'Starting…' : `Downloading… ${pct}%`;
  } else if (job.state === 'done') {
    $('job-text').textContent = 'Saved';
    const b = document.createElement('button');
    b.className = 'small';
    b.textContent = 'Show in Finder';
    b.onclick = () => send({ cmd: 'reveal', path: job.path });
    actions.append(b);
  } else {
    $('job-text').textContent = job.error || 'Something went wrong.';
    if (job.ytdlp) {
      const p = document.createElement('div');
      p.className = 'hint';
      p.innerHTML = 'If YouTube changed something, updating yt-dlp usually fixes it:<code>brew upgrade yt-dlp</code>';
      actions.append(p);
    }
  }
  validate();
}

// ---------- actions ----------

async function refresh() {
  const next = await send({ cmd: 'status', tabId, videoKey });
  if (!next || next.error) {
    st = { page: 'unsupported', helper: { ok: true } };
  } else {
    st = next;
    if (st.video) videoKey = st.video.key;
  }
  render();
}

function start() {
  const f = currentFormat();
  const best = formatInfo().best;
  // For streams, "best" is sent as no cap; YouTube always gets the exact height.
  const height = f.fmt === 'mp4' && f.height && (st.source.kind === 'youtube' || f.height !== best) ? f.height : null;
  const msg = { cmd: 'start', tabId, mode: range ? 'section' : 'full', videoKey, height, fmt: f.fmt };
  if (range) Object.assign(msg, range);
  st.job = { state: 'running', stage: 'starting', progress: 0 };
  renderJob();
  send(msg);
}

$('download').onclick = () => (running() ? cancelRun('job') : start());
// From/To survive closing the popup (e.g. clicking back on the video to find the end point):
// kept per tab in session storage, and only restored while the tab is still on the same page.
let pageKey = null;
const timesKey = () => `times:${tabId}`;
const samePage = (url) => {
  try {
    const u = new URL(url);
    u.hash = '';
    u.searchParams.delete('t'); // YouTube adds/changes &t= while you watch
    return u.toString();
  } catch { return url || ''; }
};
function saveTimes() {
  if (tabId == null) return;
  chrome.storage.session.set({ [timesKey()]: { page: pageKey, from: $('from').value, to: $('to').value } });
}
async function restoreTimes(tab) {
  pageKey = samePage(tab.url);
  const saved = (await chrome.storage.session.get(timesKey()))[timesKey()];
  if (saved && saved.page === pageKey) {
    $('from').value = saved.from || '';
    $('to').value = saved.to || '';
  } else if (saved) {
    chrome.storage.session.remove(timesKey());
  }
}

$('from').oninput = $('to').oninput = () => { socialAsk = ''; saveTimes(); validate(); };
$('clear-times').onclick = () => {
  socialAsk = '';
  $('from').value = '';
  $('to').value = '';
  saveTimes();
  validate();
};

$('next-minute').onclick = async () => {
  const v = st.video;
  const now = await send({ cmd: 'now', tabId, frameId: v.frameId, index: v.index });
  if (!now) return;
  const from = Math.floor(now.currentTime);
  const dur = now.duration > 0 ? Math.floor(now.duration) : from + 60;
  $('from').value = fmt(from);
  $('to').value = fmt(Math.min(from + 60, dur));
  socialAsk = '';
  saveTimes();
  validate();
};

const step = (d) => {
  const list = st.videos;
  videoKey = list[(list.indexOf(videoKey) + d + list.length) % list.length];
  refresh();
};
$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);

// No helper yet: any button shows the setup command instead of doing anything.
$('ready').addEventListener('click', (e) => {
  if (!st || !st.helper || st.helper.ok || !e.target.closest('button')) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  $('setup').classList.add('flash');
  $('setup').scrollIntoView({ block: 'nearest' });
  setTimeout(() => $('setup').classList.remove('flash'), 900);
}, true);

$('copy-setup').onclick = async () => {
  await navigator.clipboard.writeText($('setup-cmd').textContent);
  $('copy-setup').textContent = 'Copied';
};

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'job' && msg.tabId === tabId && st) {
    st.job = msg.job;
    renderJob();
  }
  if (msg.type === 'sjob' && msg.tabId === tabId && st) {
    // Keep what's being typed: the box is only refilled for a new prep.
    if (msg.sjob && st.sjob && msg.sjob.prep && titleKey(msg.sjob) === titleFilledFor) msg.sjob.title = $('s-title').value;
    if (msg.sjob && st.sjob && msg.sjob.prep && tweetKey(msg.sjob) === tweetFilledFor) msg.sjob.tweet = $('s-tweet').value;
    st.sjob = msg.sjob;
    if (st.video) validate();
  }
  if (msg.type === 'ijob' && st) {
    const was = st.ijob;
    st.ijob = msg.ijob;
    if (msg.ijob && msg.ijob.state === 'done') {
      layerInfo = null;
      loadLayers();
      if (pendingInstall && pendingInstall.layer === msg.ijob.layer) pendingInstall = null;
    }
    if (msg.ijob && msg.ijob.state === 'error' && was && !pendingInstall) pendingInstall = { layer: msg.ijob.layer, msg: null };
    if (st.video) validate();
    renderI();
  }
  if (msg.type === 'tjob' && msg.tabId === tabId && st) {
    if (msg.tjob && msg.tjob.state === 'done' && !(st.tjob && st.tjob.state === 'done')) savedPath = null;
    st.tjob = msg.tjob;
    renderT();
  }
});

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab.id;
  await restoreTimes(tab);
  await refresh();
  loadLayers(); // dims optional features that aren't set up
})();
