// Runs the installed helper's yt-dlp path over native messaging.
// Usage: node test/youtube_test.mjs <youtube-url> [start end] [title]
import { spawn } from 'node:child_process';
import os from 'node:os';
const [url, s, e, title = 'AliClip YouTube test'] = process.argv.slice(2);
const host = `${os.homedir()}/Library/Application Support/AliClip/aliclip_host.py`;
const p = spawn(host, [], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = Buffer.alloc(0);
const t0 = Date.now();
p.stdout.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
    const n = buf.readUInt32LE(0);
    const m = JSON.parse(buf.subarray(4, 4 + n));
    buf = buf.subarray(4 + n);
    if (m.type === 'progress') process.stdout.write(`\r  ${m.stage} ${(m.progress * 100).toFixed(0)}%   `);
    else { console.log('\n', m.ok ? `saved: ${m.path} in ${((Date.now() - t0) / 1000).toFixed(1)} s` : `FAILED: ${m.error}`); p.stdin.end(); }
  }
});
const body = Buffer.from(JSON.stringify({ id: 1, type: 'ytdlp', url, title, start: s === undefined ? undefined : +s, end: e === undefined ? undefined : +e }));
const len = Buffer.alloc(4); len.writeUInt32LE(body.length);
p.stdin.write(Buffer.concat([len, body]));
