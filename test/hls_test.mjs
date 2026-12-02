// End-to-end test of the non-YouTube path without Chrome: plans a stream with
// the extension's own code, fetches it, and feeds the real helper over the
// native messaging protocol. Usage:
//   node test/hls_test.mjs <manifest-or-file-url> <kind: hls|dash|file> [start end] [title]
// Set FMT=mp3 for an MP3, HEIGHT=720 to cap the quality.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { plan, describe } from '../extension/streams.js';
import { runDownload } from '../extension/download.js';

const [url, kind = 'hls', s, e, title = 'AliClip test'] = process.argv.slice(2);
const range = s !== undefined && e !== undefined ? { start: +s, end: +e } : null;
const host = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'helper', 'aliclip_host.py');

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

const fetchText = async (u) => (await fetch(u)).text();
const t0 = Date.now();
console.log('ping:', JSON.stringify(await call('ping')));
if (kind !== 'file') console.log('describe:', JSON.stringify(await describe(kind, url, fetchText)));
const mp3 = process.env.FMT === 'mp3';
const p = await plan({ kind, url }, range, fetchText, mp3 ? { audioOnly: true, goodAudio: true } : { maxHeight: +process.env.HEIGHT || null });
console.log('plan:', p.tracks.map((t) => `${t.name}: ${t.items.length} pieces from ${t.t0}s`).join(', '), 'offsets', JSON.stringify(p.offsets), 'duration', p.duration);
const job = 'test' + Date.now();
await runDownload(p, {
  fetchFn: fetch,
  sink: {
    start: (tracks) => call('job_start', { job, tracks }),
    chunk: (track, bytes) => call('job_chunk', { job, track, data: Buffer.from(bytes).toString('base64') }),
  },
  onProgress: (f) => process.stdout.write(`\r  downloading ${(f * 100).toFixed(0)}%   `),
});
const res = await call('job_finish', { job, title, start: range?.start, end: range?.end, offsets: p.offsets, duration: p.duration, fmt: mp3 ? 'mp3' : 'mp4' });
console.log(`\nsaved: ${res.path} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
proc.stdin.end();
