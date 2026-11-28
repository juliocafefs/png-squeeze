// PNG row filtering: the five filters, and the strategies that choose among them per row — a fixed filter for
// every row, 'minsum' (the PNG spec's minimum sum of absolute signed residuals), 'pairs' (the fewest distinct
// neighbouring byte pairs, a proxy for matchability), 'entropy' (the least order-0 entropy of the row's
// bytes), and 'brute' (each filtering of the row actually deflated at level 4 after the up-to-32 KiB of
// filtered data already written, as a dictionary: the smallest result wins — the closest cheap proxy for
// the row's true cost in the file). Adaptive strategies pick the lower filter type on a tie, deterministically.

import { deflateSync } from 'node:zlib';
import { paeth } from './pngio.mjs';

/** Row `cur` (stride samples, bpp a pixel, `prev` the row above or null) filtered by `type` into out[0, stride). */
export function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** The sum of a filtered row's bytes read as signed (-128..127), absolute: the minsum heuristic's cost. */
export function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const LOG2 = new Float64Array(5130);
for (let i = 1; i < LOG2.length; i++) LOG2[i] = Math.log2(i);

/** The order-0 entropy of a row, in bits: the entropy strategy's cost (lower compresses better, roughly). */
function entropyOf(row, hist) {
  hist.fill(0);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  let sum = 0;
  for (let b = 0; b < 256; b++) {
    const c = hist[b];
    if (c > 0) sum += c * LOG2[c];
  }
  return row.length * LOG2[row.length] - sum;
}

/** The number of distinct neighbouring byte pairs in a row: the pairs heuristic's cost. */
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/** How many bytes written before a row the brute-force strategy compresses its trials after. */
const BRUTE_CONTEXT = 32768;

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples), each row behind its filter byte,
 * by `strategy`: a filter type 0..4 for every row, or 'minsum', 'pairs', 'entropy' or 'brute' per row.
 */
export function filteredData(samples, width, height, bpp, strategy) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (strategy === 'brute') {
    const trial = Array.from({ length: 5 }, (_, t) => {
      const row = new Uint8Array(stride + 1);
      row[0] = t;
      return row;
    });
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        const cost = deflateSync(trial[t], before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
        if (cost < best) { best = cost; type = t; }
      }
      raw.set(trial[type], at);
    }
    return raw;
  }
  if (typeof strategy === 'number') {
    for (let y = 0; y < height; y++) {
      const at = y * (stride + 1);
      raw[at] = strategy;
      filterRow(strategy, samples.subarray(y * stride, (y + 1) * stride),
        y === 0 ? null : samples.subarray((y - 1) * stride, y * stride), bpp,
        raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const hist = new Int32Array(256);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (strategy === 'minsum') cost = signedSum(trial[t]);
      else if (strategy === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else cost = entropyOf(trial[t], hist);
      if (cost < best) { best = cost; type = t; }
    }
    const at = y * (stride + 1);
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}
