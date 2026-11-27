// png-squeeze: squeeze 1280x720 screenshots into the smallest lossless PNG.
//
// Own implementation (Node 22, built-ins only, no dependencies):
//   1. A small PNG reader for the stored RGBA inputs (fast path: unfiltered rows).
//   2. An image analyser: opaque / grey / distinct colours (<=256) / one fully
//      transparent colour usable as a tRNS key.
//   3. Per-image forms: palette (by count and by luminance), grey, grey+alpha,
//      RGB, RGBA, and RGB/grey with a tRNS key.
//   4. Per-row filter choice: fixed filters, minimum-sum and fewest-pairs
//      heuristics, and a brute-force row choice weighed by real deflate cost.
//      Forms are screened with zlib and the best stream is kept.
//   5. A small deflate engine of my own (see part 2): lazy matching over hash
//      chains, cost-based match choice, a dynamic-programming optimal parse,
//      and per-block dynamic Huffman codes. The smallest of zlib level 9 and
//      my own encodings wins each instance.
//   6. A small PNG writer: only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8.
//
// Deterministic: every choice is made by comparing byte counts. No clock,
// no randomness, no environment value influences the output bytes. The amount
// of search work is fixed per image (it depends only on the image's size and
// form), never on elapsed time.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const W = 1280;
const H = 720;
const NPIX = W * H;
const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG out
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let k = 0; k < 4; k++) out[at + 4 + k] = type.charCodeAt(k);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, W);
  v.setUint32(4, H);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG in
// Reads the input PNG (a stored RGBA image) into RGBA bytes. The fast path
// copies unfiltered rows straight out of the inflated stream; any row that
// does carry a filter is undone generically so the reader stays correct.
function decodePng(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let at = 8;
  const idat = [];
  let width = 0;
  let height = 0;
  let colourType = -1;
  while (at + 12 <= buf.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = buf[at + 17];
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(at + 8, at + 8 + len));
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (width !== W || height !== H || colourType !== 6) throw new Error('unexpected input PNG');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = W * 4;
  const rgba = new Uint8Array(NPIX * 4);
  for (let y = 0; y < H; y++) {
    const src = y * (stride + 1);
    const ft = raw[src];
    const dst = y * stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src + 1, src + 1 + stride), dst);
    } else {
      // Generic unfilter for one row (never taken on the contest's inputs).
      const prev = y === 0 ? null : rgba.subarray(dst - stride, dst);
      for (let i = 0; i < stride; i++) {
        const left = i >= 4 ? rgba[dst + i - 4] : 0;
        const up = prev !== null ? prev[i] : 0;
        const upleft = prev !== null && i >= 4 ? prev[i - 4] : 0;
        let pred = 0;
        if (ft === 1) pred = left;
        else if (ft === 2) pred = up;
        else if (ft === 3) pred = (left + up) >> 1;
        else if (ft === 4) pred = paethPredict(left, up, upleft);
        rgba[dst + i] = raw[src + 1 + i] + pred;
      }
    }
  }
  return rgba;
}

function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ---------------------------------------------------------------- analyse
// One pass over the pixels: opaque? grey? distinct colours (up to 256)?
// A single fully transparent colour that no opaque pixel uses (tRNS key)?
function analyse(rgba) {
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, NPIX);
  let opaque = true;
  let grey = true;
  let partial = false;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < NPIX; i++) {
    const d = i * 4;
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    // A tRNS key can only stand in for an alpha channel when every
    // non-opaque pixel is fully transparent; soft shadows (partial alpha)
    // rule it out.
    if (a !== 0 && a !== 255) partial = true;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const w = u32[i];
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, 1);
      } else counts.set(w, k + 1);
    }
  }
  let key = -1;
  const seen = new Set();
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] === 0) seen.add((rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2]);
  }
  if (!partial && seen.size === 1) {
    const only = [...seen][0];
    let clash = false;
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] === 255 && ((rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2]) === only) {
        clash = true;
        break;
      }
    }
    if (!clash) key = only;
  }
  return { opaque, grey, colours: many ? null : counts, key };
}

// ---------------------------------------------------------------- forms
// The image's samples in a colour type: 0 grey, 2 RGB, 4 grey+alpha, 6 RGBA.
function samplesOf(rgba, ct) {
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(NPIX * ch);
  for (let i = 0, d = 0, s = 0; i < NPIX; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette form: entries ordered transparent-first, then by count or by
// luminance; the index image, the PLTE bytes and the tRNS bytes (if any).
function paletteForm(rgba, counts, order) {
  const cols = [...counts.entries()].map(([w, c]) => ({
    w,
    c,
    r: w & 255,
    g: (w >> 8) & 255,
    b: (w >> 16) & 255,
    a: (w >>> 24) & 255,
  }));
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  cols.sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'lum') return lum(x) - lum(y) || x.w - y.w;
    return y.c - x.c || x.w - y.w;
  });
  const index = new Map(cols.map((c, i) => [c.w, i]));
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, NPIX);
  const indices = new Uint8Array(NPIX);
  for (let i = 0; i < NPIX; i++) indices[i] = index.get(u32[i]);
  const plte = new Uint8Array(cols.length * 3);
  let trns = 0;
  for (let i = 0; i < cols.length; i++) {
    plte[i * 3] = cols[i].r;
    plte[i * 3 + 1] = cols[i].g;
    plte[i * 3 + 2] = cols[i].b;
    if (cols[i].a !== 255) trns = i + 1;
  }
  const trnsBytes = trns === 0 ? null : Uint8Array.from(cols.slice(0, trns), (c) => c.a);
  return { indices, plte, trns: trnsBytes };
}

// Every form worth trying for this image: {colourType, bpp, samples, plte,
// trns, chunkBytes}. A palette is only tried when the image has <=256 colours;
// a palette image that is also grey still gets its channel form as well.
function formsOf(rgba, info) {
  const forms = [];
  const chunkOf = (plte, trns) =>
    (plte === null ? 0 : 12 + plte.length) + (trns === null ? 0 : 12 + trns.length);
  if (info.colours !== null) {
    for (const order of ['count', 'lum']) {
      const p = paletteForm(rgba, info.colours, order);
      forms.push({
        name: 'pal-' + order,
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        chunk: chunkOf(p.plte, p.trns),
      });
    }
    if (!info.grey) return forms;
  }
  let ct;
  let trns = null;
  if (info.grey) {
    ct = info.opaque || info.key !== -1 ? 0 : 4;
    if (info.key !== -1) trns = Uint8Array.of(0, info.key);
  } else {
    ct = info.opaque || info.key !== -1 ? 2 : 6;
    if (info.key !== -1) trns = Uint8Array.of(0, info.key >>> 16, 0, (info.key >>> 8) & 0xff, 0, info.key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    name: 'ct' + ct + (info.key !== -1 ? '+trns' : ''),
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    chunk: chunkOf(null, trns),
  });
  return forms;
}

// ---------------------------------------------------------------- filters
// One row filtered by `type` (0 None, 1 Sub, 2 Up, 3 Average, 4 Paeth).
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  for (let i = 0; i < n; i++) {
    const v = cur[i];
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev !== null ? prev[i] : 0;
    const upleft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] =
      type === 0 ? v
      : type === 1 ? v - left
      : type === 2 ? v - up
      : type === 3 ? v - ((left + up) >> 1)
      : v - paethPredict(left, up, upleft);
  }
}

// A row's cost under a cheap model: 'minsum' sums |filtered byte| read signed;
// 'pairs' counts distinct adjacent byte pairs (a proxy for compressibility).
function rowCost(type, cur, prev, bpp, model, seen, stamp) {
  let s = 0;
  if (model === 'pairs') {
    let prevB = -1;
    for (let i = 0; i < cur.length; i++) {
      const v = cur[i];
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev !== null ? prev[i] : 0;
      const upleft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      const b =
        (type === 0 ? v
        : type === 1 ? v - left
        : type === 2 ? v - up
        : type === 3 ? v - ((left + up) >> 1)
        : v - paethPredict(left, up, upleft)) & 255;
      if (prevB >= 0) {
        const pair = (prevB << 8) | b;
        if (seen[pair] !== stamp) {
          seen[pair] = stamp;
          s++;
        }
      }
      prevB = b;
    }
    return s;
  }
  for (let i = 0; i < cur.length; i++) {
    const v = cur[i];
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev !== null ? prev[i] : 0;
    const upleft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    const b =
      (type === 0 ? v
      : type === 1 ? v - left
      : type === 2 ? v - up
      : type === 3 ? v - ((left + up) >> 1)
      : v - paethPredict(left, up, upleft)) & 255;
    s += b < 128 ? b : 256 - b;
  }
  return s;
}

// The whole image filtered: every row one fixed filter, or each row its own
// by a cheap model ('minsum' / 'pairs').
function filterImage(samples, bpp, choice) {
  const stride = W * bpp;
  const raw = new Uint8Array(H * (stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type = choice;
    if (typeof choice === 'string') {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const c = rowCost(t, cur, prev, bpp, choice, seen, ++stamp);
        if (c < best) {
          best = c;
          type = t;
        }
      }
    }
    raw[at] = type;
    filterRowInto(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// Brute-force row choice: each row's five filters are weighed by a real
// deflate of that one row, primed with the previous 32 KiB already chosen.
function filterBrute(samples, bpp) {
  const stride = W * bpp;
  const raw = new Uint8Array(H * (stride + 1));
  const trial = new Uint8Array(stride + 1);
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const dict = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[0] = t;
      filterRowInto(t, cur, prev, bpp, trial.subarray(1));
      const opts =
        dict.length > 0
          ? { level: 4, memLevel: 9, dictionary: dict }
          : { level: 4, memLevel: 9 };
      const c = deflateSync(trial, opts).length;
      if (c < best) {
        best = c;
        type = t;
      }
    }
    raw[at] = type;
    filterRowInto(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// ---------------------------------------------------------------- deflate
// My own deflate (RFC 1951) over one byte stream: a lazy LZ77 matcher over
// hash chains, an optional dynamic-programming optimal parse, and dynamic
// Huffman blocks. Two passes refine the Huffman costs: parse once, rebuild
// the costs from that parse, parse again.
//
// Length / distance tables (base values and extra bits), as the format fixes.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenCodeOf(len) {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function distCodeOf(dist) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Optimal code lengths for an alphabet, capped at maxBits. A heap Huffman
// gives the lengths; over-long codes are then fixed by repeatedly merging
// the two longest codes and splitting one short code (Kraft-preserving, so
// the result is still a complete prefix code); lengths are finally handed to
// symbols in frequency order, most frequent first.
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  const heap = [];
  const weight = [];
  const left = [];
  const right = [];
  const less = (a, b) => weight[a] < weight[b] || (weight[a] === weight[b] && a < b);
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (less(heap[p], heap[i])) break;
      const t = heap[p];
      heap[p] = heap[i];
      heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[m];
        heap[m] = heap[i];
        heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) {
    weight[s] = freq[s];
    left[s] = -1;
    right[s] = -1;
    push(s);
  }
  let nodes = n;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    const node = nodes++;
    weight[node] = weight[a] + weight[b];
    left[node] = a;
    right[node] = b;
    push(node);
  }
  const stack = [[heap[0], 0]];
  while (stack.length > 0) {
    const [node, d] = stack.pop();
    if (node < n) lengths[node] = d;
    else {
      stack.push([left[node], d + 1]);
      stack.push([right[node], d + 1]);
    }
  }
  // The heap tree can run deeper than maxBits on skewed data; size the count
  // table for any depth the tree can reach, never for maxBits alone.
  const bl = new Int32Array(512);
  let maxLen = 0;
  for (const s of syms) {
    bl[lengths[s]]++;
    if (lengths[s] > maxLen) maxLen = lengths[s];
  }
  while (maxLen > maxBits) {
    bl[maxLen] -= 2;
    bl[maxLen - 1] += 1;
    let m = maxBits - 1;
    while (m > 0 && bl[m] === 0) m--;
    bl[m] -= 1;
    bl[m + 1] += 2;
    while (maxLen > 0 && bl[maxLen] === 0) maxLen--;
  }
  const order = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let len = 1; len <= maxBits; len++) {
    for (let k = 0; k < bl[len]; k++) lengths[order[idx++]] = len;
  }
  return lengths;
}

// Canonical Huffman codes for given lengths, bit-reversed so a bit writer
// that emits low bits first sends each code most-significant bit first.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Int32Array(n);
  const bl = new Int32Array(16);
  for (let i = 0; i < n; i++) bl[lengths[i]]++;
  bl[0] = 0;
  const next = new Int32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) {
    code = (code + bl[b - 1]) << 1;
    next[b] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    let rev = 0;
    let c = next[len];
    for (let k = 0; k < len; k++) {
      rev = (rev << 1) | (c & 1);
      c >>= 1;
    }
    codes[i] = rev;
    next[len]++;
  }
  return codes;
}

// Bit writer, low bit first, in 64 KiB chunks.
class BitWriter {
  constructor() {
    this.chunks = [];
    this.buf = new Uint8Array(1 << 16);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  write(val, len) {
    this.bitbuf |= (val & ((1 << len) - 1)) << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      if (this.pos === this.buf.length) {
        this.chunks.push(this.buf);
        this.buf = new Uint8Array(1 << 16);
        this.pos = 0;
      }
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  align() {
    if (this.bitcnt > 0) {
      if (this.pos === this.buf.length) {
        this.chunks.push(this.buf);
        this.buf = new Uint8Array(1 << 16);
        this.pos = 0;
      }
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
  }
  finish() {
    this.align();
    let total = this.pos;
    for (const c of this.chunks) total += c.length;
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of this.chunks) {
      out.set(c, at);
      at += c.length;
    }
    out.set(this.buf.subarray(0, this.pos), at);
    return out;
  }
}

// A parsed stream: parallel arrays, one entry per symbol. s0 is a literal
// byte (0-255) or a length symbol (257-285); s1 is -1 for a literal, else a
// distance symbol (0-29); elen/edist hold the match's real length/distance.
function newSymbols(cap) {
  return {
    s0: new Int32Array(cap),
    s1: new Int32Array(cap),
    elen: new Int32Array(cap),
    edist: new Int32Array(cap),
    nsym: 0,
  };
}

// Lazy LZ77 parse. At each position the best match (by bit cost when cost
// tables are given, else the longest) is found over hash chains; a literal
// is emitted instead when the match one byte later is longer. Positions are
// inserted into the chains as the parse advances, so a match may reach back
// to the position just emitted.
function lazyParse(data, maxChain, lenCost, distCost, litAvg) {
  const n = data.length;
  const head = new Int32Array(1 << 15).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (i) => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
  const syms = newSymbols(n + 16);
  const costed = lenCost !== null;

  const findBest = (i) => {
    const maxLen = Math.min(258, n - i);
    if (maxLen < 3 || i + 2 >= n) return { len: 0, dist: 0, val: Infinity };
    const h = hashAt(i);
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let bestVal = Infinity;
    let tries = maxChain;
    const maxDist = Math.min(i, 32768);
    while (cand >= 0 && tries-- > 0) {
      const dist = i - cand;
      if (dist > maxDist) break;
      let len = 0;
      if (bestLen < maxLen && data[cand + bestLen] === data[i + bestLen]) {
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
      }
      if (len >= 3) {
        let val;
        if (costed) {
          const lc = lenCodeOf(len);
          const dc = distCodeOf(dist);
          val = lenCost[257 + lc] + LEN_EXTRA[lc] + distCost[dc] + DIST_EXTRA[dc] - len * litAvg;
        } else {
          val = -len;
        }
        if (val < bestVal || (val === bestVal && len > bestLen)) {
          bestVal = val;
          bestLen = len;
          bestDist = dist;
          // Stop the chain walk early only when the best match actually
          // improved: a shorter candidate is no reason to stop looking for
          // a longer one deeper in the chain.
          if (bestLen >= 258) break;
          if (bestLen >= 64 && tries < maxChain - 32) break;
        }
      }
      cand = prev[cand];
    }
    return { len: bestLen, dist: bestDist, val: bestVal };
  };
  const insertPos = (i) => {
    if (i + 2 >= n) return;
    const h = hashAt(i);
    prev[i] = head[h];
    head[h] = i;
  };

  let i = 0;
  while (i < n) {
    const m1 = findBest(i);
    insertPos(i);
    if (m1.len >= 3 && i + 1 < n) {
      const m2 = findBest(i + 1);
      // Length-only lazy rule: defer to the later match only when it is
      // longer. (A bit-cost comparison here cascades into a literal at
      // every position of a run, because the deferred option always covers
      // one byte more.)
      if (m2.len > m1.len) {
        const k = syms.nsym++;
        syms.s0[k] = data[i];
        syms.s1[k] = -1;
        i++;
        continue;
      }
    }
    if (m1.len >= 3) {
      const k = syms.nsym++;
      syms.s0[k] = 257 + lenCodeOf(m1.len);
      syms.s1[k] = distCodeOf(m1.dist);
      syms.elen[k] = m1.len;
      syms.edist[k] = m1.dist;
      for (let p = i + 1; p < i + m1.len; p++) insertPos(p);
      i += m1.len;
    } else {
      const k = syms.nsym++;
      syms.s0[k] = data[i];
      syms.s1[k] = -1;
      i++;
    }
  }
  syms.s0 = syms.s0.subarray(0, syms.nsym);
  syms.s1 = syms.s1.subarray(0, syms.nsym);
  syms.elen = syms.elen.subarray(0, syms.nsym);
  syms.edist = syms.edist.subarray(0, syms.nsym);
  return syms;
}

// The best match at EVERY position (same chain search as the lazy parse, but
// no skipping), for the optimal-parse pass.
function bestMatchesAtAll(data, maxChain, lenCost, distCost, litAvg) {
  const n = data.length;
  const head = new Int32Array(1 << 15).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const lenAt = new Uint16Array(n);
  const distAt = new Uint16Array(n);
  const hashAt = (i) => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
  for (let i = 0; i + 2 < n; i++) {
    const maxLen = Math.min(258, n - i);
    const h = hashAt(i);
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let bestVal = Infinity;
    let tries = maxChain;
    const maxDist = Math.min(i, 32768);
    while (cand >= 0 && tries-- > 0) {
      const dist = i - cand;
      if (dist > maxDist) break;
      let len = 0;
      if (bestLen < maxLen && data[cand + bestLen] === data[i + bestLen]) {
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
      }
      if (len >= 3) {
        const lc = lenCodeOf(len);
        const dc = distCodeOf(dist);
        const val = lenCost[257 + lc] + LEN_EXTRA[lc] + distCost[dc] + DIST_EXTRA[dc] - len * litAvg;
        if (val < bestVal || (val === bestVal && len > bestLen)) {
          bestVal = val;
          bestLen = len;
          bestDist = dist;
          // Stop the chain walk early only when the best match actually
          // improved: a shorter candidate is no reason to stop looking for
          // a longer one deeper in the chain.
          if (bestLen >= 258) break;
          if (bestLen >= 64 && tries < maxChain - 32) break;
        }
      }
      cand = prev[cand];
    }
    lenAt[i] = bestLen;
    distAt[i] = bestDist;
    prev[i] = head[h];
    head[h] = i;
  }
  return { lenAt, distAt };
}

// Optimal parse by dynamic programming: the cheapest path through the
// stream, where each position offers its literal or its one best match.
function dpParse(data, lenAt, distAt, litCost, lenCost, distCost) {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const take = new Uint16Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const lit = ci + (litCost[data[i]] || 12);
    if (lit < cost[i + 1]) {
      cost[i + 1] = lit;
      take[i + 1] = 1;
    }
    const L = lenAt[i];
    if (L >= 3) {
      const lc = lenCodeOf(L);
      const dc = distCodeOf(distAt[i]);
      const mc =
        ci +
        (lenCost[257 + lc] || 8) +
        LEN_EXTRA[lc] +
        (distCost[dc] || 5) +
        DIST_EXTRA[dc];
      if (mc < cost[i + L]) {
        cost[i + L] = mc;
        take[i + L] = L;
      }
    }
  }
  const syms = newSymbols(n + 16);
  let j = n;
  const rev = [];
  while (j > 0) {
    const L = take[j] || 1;
    rev.push(j - L, L);
    j -= L;
  }
  for (let k = rev.length - 2; k >= 0; k -= 2) {
    const start = rev[k];
    const L = rev[k + 1];
    const s = syms.nsym++;
    if (L === 1) {
      syms.s0[s] = data[start];
      syms.s1[s] = -1;
    } else {
      syms.s0[s] = 257 + lenCodeOf(L);
      syms.s1[s] = distCodeOf(distAt[start]);
      syms.elen[s] = L;
      syms.edist[s] = distAt[start];
    }
  }
  syms.s0 = syms.s0.subarray(0, syms.nsym);
  syms.s1 = syms.s1.subarray(0, syms.nsym);
  syms.elen = syms.elen.subarray(0, syms.nsym);
  syms.edist = syms.edist.subarray(0, syms.nsym);
  return syms;
}

// Cost tables from a parse: Huffman lengths for literals/lengths and for
// distances, plus the frequency-weighted mean literal cost.
function costTablesOf(syms) {
  const lf = new Int32Array(288);
  const df = new Int32Array(30);
  for (let s = 0; s < syms.nsym; s++) {
    lf[syms.s0[s]]++;
    if (syms.s1[s] !== -1) df[syms.s1[s]]++;
  }
  lf[256]++;
  const ll = huffmanLengths(lf, 15);
  const dl = huffmanLengths(df, 15);
  const lenCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) lenCost[i] = ll[i] || 8;
  const distCost = new Float64Array(30);
  for (let i = 0; i < 30; i++) distCost[i] = dl[i] || 5;
  let tot = 0;
  let cnt = 0;
  for (let i = 0; i < 256; i++) {
    tot += lf[i] * (ll[i] || 8);
    cnt += lf[i];
  }
  const litAvg = cnt > 0 ? tot / cnt : 8;
  return { lenCost, distCost, litAvg };
}

// Encode one parsed stream as dynamic-Huffman blocks split every
// blockBytes of input. Returns the raw deflate body (no zlib wrapper).
function encodeBlocks(syms, blockBytes, w) {
  const { s0, s1, elen, edist, nsym } = syms;
  const bounds = [0];
  let pos = 0;
  for (let s = 0; s < nsym; s++) {
    pos += s1[s] === -1 ? 1 : elen[s];
    if (pos >= blockBytes * bounds.length) bounds.push(s + 1);
  }
  if (bounds[bounds.length - 1] !== nsym) bounds.push(nsym);
  for (let b = 0; b < bounds.length - 1; b++) {
    const from = bounds[b];
    const to = bounds[b + 1];
    const last = b === bounds.length - 2;
    const lf = new Int32Array(288);
    const df = new Int32Array(30);
    for (let s = from; s < to; s++) {
      lf[s0[s]]++;
      if (s1[s] !== -1) df[s1[s]]++;
    }
    lf[256]++;
    const ll = huffmanLengths(lf, 15);
    const dl = huffmanLengths(df, 15);
    const lc = canonicalCodes(ll);
    const dc = canonicalCodes(dl);
    let hlit = 288;
    while (hlit > 257 && ll[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && dl[hdist - 1] === 0) hdist--;
    // Run-length encode the two code-length sequences into the CL alphabet.
    const combined = new Int32Array(hlit + hdist);
    for (let i = 0; i < hlit; i++) combined[i] = ll[i];
    for (let i = 0; i < hdist; i++) combined[hlit + i] = dl[i];
    const clFreq = new Int32Array(19);
    const rle = [];
    let p = 0;
    while (p < combined.length) {
      const v = combined[p];
      let run = 1;
      while (p + run < combined.length && combined[p + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) {
          const take = Math.min(r, 138);
          rle.push([18, take]);
          clFreq[18]++;
          r -= take;
        }
        if (r >= 3) {
          rle.push([17, r]);
          clFreq[17]++;
          r = 0;
        }
        while (r > 0) {
          rle.push([0, 0]);
          clFreq[0]++;
          r--;
        }
      } else {
        rle.push([v, 0]);
        clFreq[v]++;
        let r = run - 1;
        while (r >= 3) {
          const take = Math.min(r, 6);
          rle.push([16, take]);
          clFreq[16]++;
          r -= take;
        }
        while (r > 0) {
          rle.push([v, 0]);
          clFreq[v]++;
          r--;
        }
      }
      p += run;
    }
    const clLen = huffmanLengths(clFreq, 7);
    const clCode = canonicalCodes(clLen);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    w.write(last ? 1 : 0, 1);
    w.write(2, 2);
    w.write(hlit - 257, 5);
    w.write(hdist - 1, 5);
    w.write(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
    for (const [sym, extra] of rle) {
      w.write(clCode[sym], clLen[sym]);
      if (sym === 16) w.write(extra - 3, 2);
      else if (sym === 17) w.write(extra - 3, 3);
      else if (sym === 18) w.write(extra - 11, 7);
    }
    for (let s = from; s < to; s++) {
      const sym = s0[s];
      w.write(lc[sym], ll[sym]);
      if (s1[s] !== -1) {
        const len = elen[s];
        const dist = edist[s];
        const lci = sym - 257;
        if (LEN_EXTRA[lci] > 0) w.write(len - LEN_BASE[lci], LEN_EXTRA[lci]);
        const dci = s1[s];
        w.write(dc[dci], dl[dci]);
        if (DIST_EXTRA[dci] > 0) w.write(dist - DIST_BASE[dci], DIST_EXTRA[dci]);
      }
    }
    w.write(lc[256], ll[256]);
  }
}

// A zlib stream for `data` from a parsed symbol list, trying each block size
// and keeping the smallest encoding.
function zlibOfSyms(data, syms, blockSizes) {
  let best = null;
  for (const bs of blockSizes) {
    const w = new BitWriter();
    w.write(0x78, 8);
    w.write(0xda, 8);
    encodeBlocks(syms, bs, w);
    const body = w.finish();
    const ad = adler32(data);
    const out = new Uint8Array(body.length + 4);
    out.set(body, 0);
    out[body.length] = (ad >>> 24) & 0xff;
    out[body.length + 1] = (ad >>> 16) & 0xff;
    out[body.length + 2] = (ad >>> 8) & 0xff;
    out[body.length + 3] = ad & 0xff;
    if (best === null || out.length < best.length) best = out;
  }
  return best;
}

// My deflate of `data`: a lazy parse (deep chains), then refined parses with
// Huffman costs rebuilt from the previous parse (lazy again, or a
// dynamic-programming parse when `dp` is set). Every parse is encoded and
// the smallest encoding wins: a refined parse is not always better than the
// first one. Returns the smallest zlib stream over the block sizes.
function deflateMine(data, { dp = false, dpChain = 128, iterations = 2 } = {}) {
  let syms = lazyParse(data, 2048, null, null, 8);
  let best = zlibOfSyms(data, syms, [50000, 100000, 250000]);
  for (let it = 1; it < iterations; it++) {
    const { lenCost, distCost, litAvg } = costTablesOf(syms);
    if (dp) {
      const { lenAt, distAt } = bestMatchesAtAll(data, dpChain, lenCost, distCost, litAvg);
      syms = dpParse(data, lenAt, distAt, lenCost, lenCost, distCost);
    } else {
      syms = lazyParse(data, 2048, lenCost, distCost, litAvg);
    }
    const enc = zlibOfSyms(data, syms, [50000, 100000, 250000]);
    if (enc.length < best.length) best = enc;
  }
  return best;
}

// ---------------------------------------------------------------- driver
// Compress one image: screen the forms and filters with zlib, then write the
// smallest of zlib level 9 and my own deflate over the winning stream.
function compressImage(rgba) {
  const info = analyse(rgba);
  const forms = formsOf(rgba, info);
  // Screen: fixed filters 0, 1, 2, 4 plus the two cheap adaptive choices,
  // weighed by zlib level 6. Brute force runs once, on the best form only.
  let best = null;
  const consider = (form, name, raw) => {
    const bytes = deflateSync(raw, { level: 6 }).length + form.chunk + 57;
    if (best === null || bytes < best.bytes) best = { form, name, raw, bytes };
  };
  for (const form of forms) {
    for (const t of [0, 1, 2, 4]) {
      consider(form, form.name + '/f' + t, filterImage(form.samples, form.bpp, t));
    }
    for (const model of ['minsum', 'pairs']) {
      consider(form, form.name + '/' + model, filterImage(form.samples, form.bpp, model));
    }
  }
  const bruteRaw = filterBrute(best.form.samples, best.form.bpp);
  consider(best.form, best.form.name + '/brute', bruteRaw);
  // Final deflate of the winning stream: zlib level 9 against my own engine
  // (lazy parses, plus the DP optimal parse when the stream is a filtered
  // channel stream, where the DP wins; never for unfiltered or palette
  // streams, where it loses to the lazy parse).
  const z9 = deflateSync(best.raw, { level: 9 }).length + best.form.chunk + 57;
  const useDp = best.name.indexOf('/f0') === -1 && best.form.colourType !== 3;
  const mine = deflateMine(best.raw, {
    dp: useDp,
    dpChain: 64,
    iterations: useDp ? 3 : 2,
  });
  const mineBytes = mine.length + best.form.chunk + 57;
  const idat = mineBytes < z9 ? mine : deflateSync(best.raw, { level: 9 });
  const form = best.form;
  const chunks = [['IHDR', ihdrOf(form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return { png: pngOf(chunks), bytes: Math.min(z9, mineBytes) };
}

for (const id of readdirSync(IN_DIR).sort()) {
  const rgba = decodePng(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
  const { png } = compressImage(rgba);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), png);
}
