// Social edit end to end without Chrome, through the installed helper.
//   node test/social_test.mjs youtube <url> <start> <end>
//   node test/social_test.mjs <hls|dash|file> <url> [start end]
// TITLE="line one\nline two" overrides the default title; CAPS=0 renders without captions; AI=0 skips "Write with Claude".
import { spawn } from 'node:child_process';
import os from 'node:os';
import { plan } from '../extension/streams.js';
import { runDownload } from '../extension/download.js';

const [kind, url, s, e] = process.argv.slice(2);
const range = s !== undefined && e !== undefined ? { start: +s, end: +e } : null;
const host = `${os.homedir()}/Library/Application Support/AliClip/aliclip_host.py`;
const proc = spawn(host, [], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = Buffer.alloc(0);
const waiters = new Map();
let nextId = 1;
proc.stdout.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  while (buf.length >= 4) {
    const n = buf.readUInt32LE(0);
    if (buf.length < 4 + n) break;
    const msg = JSON.parse(buf.subarray(4, 4 + n).toString());
    buf = buf.subarray(4 + n);
    if (msg.type === 'progress') { process.stdout.write(`\r  ${msg.stage} ${(msg.progress * 100).toFixed(0)}%   `); continue; }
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

const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
console.log('ping:', JSON.stringify(await call('ping')));
const prep = 'test' + Date.now();
const context = { title: process.env.PAGE_TITLE || '', pageTitle: process.env.PAGE_TITLE || '', site: kind === 'youtube' ? 'YouTube' : 'Test' };
let p;
if (kind === 'youtube') {
  p = await call('social_prep', { prep, url, start: range?.start, end: range?.end, context });
} else {
  const fetchText = async (u) => (await fetch(u)).text();
  const pl = await plan({ kind, url }, range, fetchText, {});
  const job = 's' + prep;
  await runDownload(pl, {
    fetchFn: fetch,
    sink: {
      start: (tracks) => call('job_start', { job, tracks }),
      chunk: (track, bytes) => call('job_chunk', { job, track, data: Buffer.from(bytes).toString('base64') }),
    },
    onProgress: (f) => process.stdout.write(`\r  downloading ${(f * 100).toFixed(0)}%   `),
  });
  p = await call('social_prep', { prep, job, start: range?.start, end: range?.end, offsets: pl.offsets, duration: pl.duration, context });
}
console.log(`\nprep in ${secs()} s:`, JSON.stringify({ ...p, id: undefined, type: undefined }));
if (process.env.AI !== '0') {
  try { const t = await call('social_title', { prep }); console.log('Claude title:', JSON.stringify(t.title)); }
  catch (e) { console.log('Claude title failed:', e.message.split('\n')[0]); }
  try { const t = await call('social_tweet', { prep }); console.log('Tweet:\n' + t.tweet); }
  catch (e) { console.log('Tweet failed:', e.message.split('\n')[0]); }
}
const r = await call('social_render', { prep, title: process.env.TITLE ? process.env.TITLE.replace(/\\n/g, '\n') : p.title, captions: process.env.CAPS !== '0' });
console.log(`\nrendered in ${secs()} s total:`, JSON.stringify({ path: r.path, layout: r.layout, cues: r.cues, lines: r.lines }));
proc.stdin.end();
