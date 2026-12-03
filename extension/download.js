// AliClip download runner: fetches the planned pieces (in order, a few at a
// time), decrypts AES-128 HLS, and hands bytes to a sink in small pieces.
// No chrome.* APIs, so the Node test harness can run it too.
import { decryptAes128, ivFromHex, ivFromSeq } from './streams.js';

const PIECE = 4 * 1024 * 1024; // bytes per message to the helper
const PARALLEL = 6;

/**
 * sink: {start(trackNames), chunk(track, Uint8Array), finish()}
 * fetchFn: (url, init) => Response (the extension passes fetch with the tab's access)
 * onProgress(fraction 0..1)
 */
export async function runDownload(planned, { fetchFn, sink, onProgress = () => {}, signal }) {
  const keys = new Map();
  const getKey = (uri) => {
    if (!keys.has(uri)) {
      const p = fetchOk(fetchFn, uri, {}, signal).then((r) => r.arrayBuffer()).then((b) => new Uint8Array(b));
      p.catch(() => {}); // same: the awaiting caller still sees the error
      keys.set(uri, p);
    }
    return keys.get(uri);
  };

  const segTotal = planned.tracks.reduce((n, t) => n + t.items.filter((i) => !i.whole).length, 0);
  const wholeCount = planned.tracks.reduce((n, t) => n + t.items.filter((i) => i.whole).length, 0);
  const units = segTotal + wholeCount;
  let done = 0;

  await sink.start(planned.tracks.map((t) => t.name));

  for (const track of planned.tracks) {
    const items = track.items;
    const inflight = new Map();
    const launch = (i) => {
      if (i < items.length && !items[i].whole && !inflight.has(i)) {
        const p = fetchItem(items[i]);
        p.catch(() => {}); // fetched ahead: if we stop early (cancel/error) nobody awaits it, so don't log it as uncaught
        inflight.set(i, p);
      }
    };
    const fetchItem = async (item) => {
      const headers = {};
      if (item.range) headers.Range = `bytes=${item.range.start}-${item.range.end}`;
      let data = new Uint8Array(await (await fetchOk(fetchFn, item.url, { headers }, signal)).arrayBuffer());
      if (item.key && item.key.uri && !item.isInit) {
        const key = await getKey(item.key.uri);
        const iv = item.key.iv ? ivFromHex(item.key.iv) : ivFromSeq(item.seq);
        data = await decryptAes128(data, key, iv);
      }
      return data;
    };

    for (let i = 0; i < items.length; i++) {
      if (signal && signal.aborted) throw new Error('Cancelled');
      const item = items[i];
      if (item.whole) {
        await streamWhole(item.url, track.name, (frac) => onProgress((done + frac) / units));
        done++;
        onProgress(done / units);
        continue;
      }
      for (let j = i; j < i + PARALLEL; j++) launch(j);
      const data = await inflight.get(i);
      inflight.delete(i);
      await sendPieces(track.name, data);
      done++;
      onProgress(done / units);
    }
  }

  async function streamWhole(url, trackName, frac) {
    const res = await fetchOk(fetchFn, url, {}, signal);
    const total = +(res.headers.get('content-length') || 0);
    const reader = res.body.getReader();
    let buf = [], size = 0, got = 0;
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      buf.push(value);
      size += value.length;
      got += value.length;
      if (size >= PIECE) {
        await sink.chunk(trackName, concat(buf, size));
        buf = [];
        size = 0;
      }
      if (total) frac(Math.min(1, got / total));
    }
    if (size) await sink.chunk(trackName, concat(buf, size));
  }

  async function sendPieces(trackName, data) {
    for (let o = 0; o < data.length; o += PIECE) await sink.chunk(trackName, data.subarray(o, o + PIECE));
  }
}

async function fetchOk(fetchFn, url, init, signal) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchFn(url, { ...init, signal });
      if (res.ok) return res;
      lastErr = new Error(`The site refused the download (HTTP ${res.status}).`);
      if (res.status === 401 || res.status === 403 || res.status === 404) break;
    } catch (e) {
      if (signal && signal.aborted) throw new Error('Cancelled');
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
  }
  throw lastErr;
}

function concat(parts, size) {
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
