// PNG reading and writing for png-squeeze: CRC-32, chunk assembly, and a decoder that expands any PNG the
// contest reads (bit depth 8, colour types 0, 2, 3, 4, 6, no interlace) to RGBA bytes. The entry's inputs are
// stored colour-type-6 PNGs, but the decoder is written against the full accepted format so the same code can
// verify the entry's own answers pixel by pixel.

import { inflateSync } from 'node:zlib';

export const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
export const CHANNELS = Object.freeze({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 });

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

/** CRC-32 (ISO 3309, PNG's) of bytes[start, end). */
export function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** A PNG file of `chunks`, each [type, data]: the signature, then each chunk with its length and CRC. */
export function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

/** IHDR's data: width, height, bit depth 8, the colour type, compression 0, filter 0, no interlace. */
export function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/** The Paeth predictor of PNG's filter 4. */
export function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Reverse the PNG filters of `raw` (height rows, each a filter byte over stride samples) in place into samples. */
function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    const type = raw[at];
    const row = out.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : out.subarray((y - 1) * stride, y * stride);
    for (let i = 0; i < stride; i++) {
      const v = raw[at + 1 + i];
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      let x;
      if (type === 0) x = v;
      else if (type === 1) x = v + a;
      else if (type === 2) x = v + b;
      else if (type === 3) x = v + ((a + b) >> 1);
      else if (type === 4) x = v + paeth(a, b, c);
      else throw new Error(`filter type ${type} on row ${y}`);
      row[i] = x & 0xff;
    }
  }
  return out;
}

/**
 * The image a PNG holds, expanded to RGBA: { ok, width, height, rgba } or { ok: false, why }.
 * Accepts exactly the contest's format: bit depth 8, colour types 0/2/3/4/6, chunks IHDR, PLTE, tRNS, IDAT, IEND.
 */
export function decodePng(bytes) {
  const fail = (why) => ({ ok: false, why });
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) return fail('bad signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('bytes after IEND');
    if (at + 12 > bytes.length) return fail('short chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) return fail('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(`CRC of ${type}`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) return fail('two IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9],
        compression: data[10], filter: data[11], interlace: data[12],
      };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else return fail(`chunk ${type} not read`);
  }
  if (header === null || !ended) return fail('no IHDR or IEND');
  const { width, height, depth, colourType } = header;
  if (depth !== 8 || header.interlace !== 0 || CHANNELS[colourType] === undefined) return fail('format not read');
  let zlen = 0;
  for (const d of idat) zlen += d.length;
  const zdata = new Uint8Array(zlen);
  let zp = 0;
  for (const d of idat) { zdata.set(d, zp); zp += d.length; }
  const raw = inflateSync(zdata);
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  if (raw.length !== height * (stride + 1)) return fail('inflated size mismatch');
  const samples = unfilter(raw, width, height, ch);
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns !== null && trns.length === 6
      ? [trns[1], trns[3], trns[5]] : null;
    for (let i = 0, s = 0; i < rgba.length; i += 4, s += 3) {
      rgba[i] = samples[s]; rgba[i + 1] = samples[s + 1]; rgba[i + 2] = samples[s + 2];
      rgba[i + 3] = key !== null && samples[s] === key[0] && samples[s + 1] === key[1] && samples[s + 2] === key[2] ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns !== null && trns.length === 2 ? trns[1] : -1;
    for (let i = 0, s = 0; i < rgba.length; i += 4, s++) {
      const g = samples[s];
      rgba[i] = g; rgba[i + 1] = g; rgba[i + 2] = g;
      rgba[i + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0; i < rgba.length; i += 4, s += 2) {
      const g = samples[s];
      rgba[i] = g; rgba[i + 1] = g; rgba[i + 2] = g; rgba[i + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) return fail('no PLTE');
    const entries = palette.length / 3;
    for (let i = 0, s = 0; i < rgba.length; i += 4, s++) {
      const idx = samples[s];
      if (idx >= entries) return fail('palette index out of range');
      rgba[i] = palette[idx * 3]; rgba[i + 1] = palette[idx * 3 + 1]; rgba[i + 2] = palette[idx * 3 + 2];
      rgba[i + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { ok: true, width, height, rgba };
}
