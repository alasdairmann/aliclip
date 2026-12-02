// Transcript tests against the installed helper over native messaging, without Chrome.
// Usage:
//   node test/transcript_test.mjs youtube <url> [start end] [--audio]   (--audio forces Parakeet)
//   node test/transcript_test.mjs file <saved-mp4> <where-it-starts-in-video-s> [start end]
//        (reuses a video AliClip already downloaded, no fetching)
//   node test/transcript_test.mjs stream <manifest-url> <hls|dash|file> [start end]
//        (audio-only plan with the extension's own code, then Parakeet; captions first if the stream has them)
// Prints the transcript as the popup would (with timestamps) and the timing.
import { spawn } from 'node:child_process';
import os from 'node:os';
import { plan, captionPlan } from '../extension/streams.js';
import { runDownload } from '../extension/download.js';

const args = process.argv.slice(2);
const force = args.includes('--audio');
const [mode, url, a3, a4, a5] = args.filter((x) => x !== '--audio');
const host = `${os.homedir()}/Library/Application Support/AliClip/aliclip_host.py`;
const proc = spawn(host, [], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = Buffer.alloc(0);
const waiters = new Map();
let nextId = 1;
const stageT = {};
proc.stdout.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
    const n = buf.readUInt32LE(0);
    const msg = JSON.parse(buf.subarray(4, 4 + n).toString());
    buf = buf.subarray(4 + n);
    if (msg.type === 'progress') {
      stageT[msg.stage] ||= Date.now();
      process.stdout.write(`\r  ${msg.stage} ${(msg.progress * 100).toFixed(0)}%   `);
      continue;
    }
    const w = waiters.get(msg.id);
    waiters.delete(msg.id);
    msg.ok ? w.resolve(msg) : w.reject(new Error(msg.error + '\n' + (msg.trace || '')));
  }
});
function call(type, body = {}) {
  const id = nextId++;
  const data = Buffer.from(JSON.stringify({ id, type, ...body }));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(data.length);
  proc.stdin.write(Buffer.concat([len, data]));
  return new Promise((resolve, reject) => waiters.set(id, { resolve, reject }));
}

const fmt = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
};

const t0 = Date.now();
let res;
try {
  if (mode === 'file') {
    const range = a4 !== undefined && a5 !== undefined ? { start: +a4, end: +a5 } : {};
    res = await call('file_transcribe', { file: { path: url, start: +(a3 || 0) }, ...range });
  } else if (mode === 'youtube') {
    const range = a3 !== undefined && a4 !== undefined ? { start: +a3, end: +a4 } : {};
    res = await call('yt_transcript', { url, ...range, force_audio: force });
  } else {
    const kind = a3 || 'hls';
    const range = a4 !== undefined && a5 !== undefined ? { start: +a4, end: +a5 } : null;
    const fetchText = async (u) => (await fetch(u)).text();
    const src = { kind, url };
    const cp = force ? null : await captionPlan(src, range, fetchText);
    if (cp) {
      const texts = await Promise.all(cp.urls.map(fetchText));
      res = await call('captions_transcript', { format: cp.format, texts, start: range?.start, end: range?.end });
    }
    if (!res || !res.paragraphs.length) {
      const p = await plan(src, range, fetchText, { audioOnly: true });
      console.log('audio plan:', p.tracks.map((t) => `${t.name}: ${t.items.length} pieces from ${t.t0}s`).join(', '));
      const job = 'tr' + Date.now();
      let bytes = 0;
      await runDownload(p, {
        fetchFn: fetch,
        sink: {
          start: (tracks) => call('job_start', { job, tracks }),
          chunk: (track, b) => { bytes += b.length; return call('job_chunk', { job, track, data: Buffer.from(b).toString('base64') }); },
        },
        onProgress: (f) => process.stdout.write(`\r  audio ${(f * 100).toFixed(0)}%   `),
      });
      console.log(`\n  fetched ${(bytes / 1e6).toFixed(1)} MB`);
      res = await call('job_transcribe', { job, start: range?.start, end: range?.end, offsets: p.offsets, duration: p.duration });
    }
  }
} catch (e) {
  console.log('\nFAILED:', e.message);
  proc.stdin.end();
  process.exit(1);
}
const total = (Date.now() - t0) / 1000;
const tr = stageT.transcribing ? (Date.now() - stageT.transcribing) / 1000 : null;
console.log(`\nsource: ${res.source}${res.reused ? ' (reused download)' : ''}${res.auto ? ' (auto captions)' : ''}${res.lang ? ' ' + res.lang : ''} · ${res.paragraphs.length} paragraphs · total ${total.toFixed(1)} s${tr ? ` · transcribing ${tr.toFixed(1)} s` : ''}`);
console.log(res.paragraphs.map((p) => `[${fmt(p.t)}] ${p.text}`).join('\n\n').slice(0, 1500));
const saved = await call('save_text', { title: 'AliClip transcript test', start: mode === 'youtube' ? (a3 && +a3) : (a4 && +a4), end: mode === 'youtube' ? (a4 && +a4) : (a5 && +a5), text: res.paragraphs.map((p) => `[${fmt(p.t)}] ${p.text}`).join('\n\n') });
console.log('saved:', saved.path);
proc.stdin.end();
