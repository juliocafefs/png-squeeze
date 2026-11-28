// An optimal-parse DEFLATE compressor (in the manner of zopfli, written from the format's definition):
// LZ77 matches are found with hash chains, symbol costs come from Huffman code lengths computed by
// package-merge, and a shortest-path dynamic program chooses the cheapest token stream under those costs.
// The parse runs two refinement rounds (statistics from one parse price the next), the data may be split
// into row-aligned blocks whose statistics are priced separately, and the emitted block is whichever of
// dynamic or fixed Huffman is truly smaller. Output is a zlib stream. Everything is a pure function of the
// input bytes: no clock, no randomness, so two runs write the same bytes.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Length-code index (0..28) and extra bits for a match length 3..258. */
const LEN_CODE = new Int16Array(259);
const LEN_EBITS = new Int16Array(259);
for (let c = 0; c < 29; c++) {
  const hi = c === 28 ? 258 : LEN_BASE[c] + (1 << LEN_EXTRA[c]) - 1;
  for (let l = LEN_BASE[c]; l <= hi; l++) { LEN_CODE[l] = c; LEN_EBITS[l] = LEN_EXTRA[c]; }
}
/** Distance-code index (0..29) for a distance 1..32768. */
const DIST_CODE = new Int16Array(32769);
for (let c = 0; c < 30; c++) {
  const hi = c === 29 ? 32768 : DIST_BASE[c] + (1 << DIST_EXTRA[c]) - 1;
  for (let d = DIST_BASE[c]; d <= hi; d++) DIST_CODE[d] = c;
}
/** The candidate lengths worth pricing for a match of max length L: small lengths and bucket tops. */
function candidateLengths(L, out) {
  let n = 0;
  const small = Math.min(L, 10);
  for (let l = 3; l <= small; l++) out[n++] = l;
  for (let c = 1; c < 29; c++) {
    const top = c === 28 ? 258 : LEN_BASE[c] + (1 << LEN_EXTRA[c]) - 1;
    if (top > 10 && top < L) out[n++] = top;
  }
  if (L > 11) out[n++] = L - 1;
  if (L > 10) out[n++] = L;
  return n;
}

/**
 * Huffman code lengths for `counts` (an array of frequencies), limited to `maxBits`, by package-merge:
 * the lengths are optimal under the limit. Symbols with no count get length 0; a single used symbol gets 1.
 */
export function huffmanLengths(counts, maxBits) {
  const n = counts.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (counts[s] > 0) syms.push(s);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  syms.sort((a, b) => counts[a] - counts[b] || a - b);
  // A list item: [weight, symbol] for a leaf, [weight, -1, childListA, childListB] merged as a package node.
  // Items are kept as arrays [weight, leafSymbolOrMinus1, left, right].
  let list = syms.map((s) => [counts[s], s, null, null]);
  for (let round = 1; round < maxBits; round++) {
    const packages = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packages.push([list[i][0] + list[i + 1][0], -1, list[i], list[i + 1]]);
    }
    const merged = [];
    let a = 0;
    let b = 0;
    const leaves = syms.map((s) => [counts[s], s, null, null]);
    while (a < leaves.length || b < packages.length) {
      if (b >= packages.length || (a < leaves.length && leaves[a][0] <= packages[b][0])) merged.push(leaves[a++]);
      else merged.push(packages[b++]);
    }
    list = merged;
  }
  const take = 2 * syms.length - 2;
  const tally = new Map();
  const walk = (item) => {
    if (item[1] >= 0) tally.set(item[1], (tally.get(item[1]) ?? 0) + 1);
    else { walk(item[2]); walk(item[3]); }
  };
  for (let i = 0; i < Math.min(take, list.length); i++) walk(list[i]);
  for (const [s, c] of tally) lengths[s] = c;
  return lengths;
}

/** Canonical codes for a length table: {codes, maxLen} with codes as bit-reversed-ready integers. */
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Int32Array(maxLen + 2);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 2);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    if (lengths[s] > 0) codes[s] = nextCode[lengths[s]]++;
  }
  return { codes, maxLen };
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>= 1; }
  return r;
}

/** Adler-32 of bytes (zlib's trailer). */
export function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** A bit writer: deflate packs code bits least-significant first. */
class BitWriter {
  constructor(capacity) {
    this.bytes = new Uint8Array(Math.max(1024, capacity));
    this.len = 0;
    this.acc = 0;
    this.accBits = 0;
  }
  grow(need) {
    if (this.len + need <= this.bytes.length) return;
    const next = new Uint8Array(Math.max(this.bytes.length * 2, this.len + need));
    next.set(this.bytes.subarray(0, this.len));
    this.bytes = next;
  }
  /** Write `bits` bits of value (already in deflate's bit order for Huffman codes: pass reversed code). */
  write(value, bits) {
    this.acc |= value << this.accBits;
    this.accBits += bits;
    while (this.accBits >= 8) {
      this.grow(1);
      this.bytes[this.len++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.accBits -= 8;
    }
  }
  finish() {
    if (this.accBits > 0) {
      this.grow(1);
      this.bytes[this.len++] = this.acc & 0xff;
      this.acc = 0;
      this.accBits = 0;
    }
    return this.bytes.subarray(0, this.len);
  }
}

/** The match finder: hash chains over the data, with a longest-match cache for positions inside a found match. */
class Matcher {
  constructor(data, maxChain) {
    this.data = data;
    this.maxChain = maxChain;
    this.head = new Int32Array(1 << 15).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
    this.cacheLen = new Int32Array(data.length);
    this.cacheDist = new Int32Array(data.length);
    this.cacheExact = new Uint8Array(data.length); // 1 when the entry came from a search AT that position
    this.inserted = 0;
  }
  hash(pos) {
    const d = this.data;
    return ((d[pos] << 16) ^ (d[pos + 1] << 8) ^ d[pos + 2]) * 2654435761 >>> 17 & 0x7fff;
  }
  /** Insert positions up to `pos` (exclusive of pos) into the chains. */
  insertUpTo(pos) {
    const { data, head, prev } = this;
    while (this.inserted < pos) {
      const p = this.inserted++;
      if (p + 2 < data.length) {
        const h = this.hash(p);
        prev[p] = head[h];
        head[h] = p;
      }
    }
  }
  /** The length of the match of data[pos..] against data[cand..], capped at maxLen; 0 when under 3. */
  matchLen(pos, cand, maxLen) {
    const d = this.data;
    let l = 0;
    // Quick reject and advance in 4-byte steps where possible.
    while (l + 4 <= maxLen) {
      if (d[cand + l] !== d[pos + l] || d[cand + l + 1] !== d[pos + l + 1] ||
          d[cand + l + 2] !== d[pos + l + 2] || d[cand + l + 3] !== d[pos + l + 3]) break;
      l += 4;
    }
    while (l < maxLen && d[cand + l] === d[pos + l]) l++;
    // The 4-step may have stopped mid-run; recount the partial step exactly.
    return l;
  }
  /**
   * The best matches at `pos`: {len, dist} the longest (smallest distance on ties), and {len2, dist2} the
   * shortest-distance match of length ≥ 3 when different. Uses and fills the cache.
   */
  find(pos, limit) {
    const { data, head } = this;
    const n = data.length;
    const maxLen = Math.min(258, n - pos);
    if (maxLen < 3) return null;
    this.insertUpTo(pos);
    let bestLen = this.cacheLen[pos];
    let bestDist = this.cacheDist[pos];
    // Trust the cache outright when it holds a full search result for this very position, or when the
    // propagated match is already within a few bytes of the cap: a 257 where 258 is possible costs
    // the same symbols. Trusting a merely-long propagated entry is a trap in periodic data — its
    // length decays by one per position as it propagates, while the true period match stays at the
    // cap, and the cascade never re-searches. Anything else only seeds the search below.
    if (bestLen >= 3 && (this.cacheExact[pos] === 1 || bestLen >= maxLen - 8)) {
      return { len: bestLen, dist: bestDist, len2: 0, dist2: 0 };
    }
    let cand = head[this.hash(pos)];
    let chain = this.maxChain;
    let firstLen = 0;
    let firstDist = 0;
    let tried = 0;
    while (cand >= 0 && chain-- > 0) {
      const dist = pos - cand;
      if (dist < 1) { cand = this.prev[cand]; continue; } // never match self or a future position
      if (dist > 32768) break;
      tried++;
      // Only a candidate whose byte at bestLen matches can do better.
      if (bestLen === 0 || data[cand + bestLen] === data[pos + bestLen]) {
        const l = this.matchLen(pos, cand, Math.min(maxLen, bestLen + 258));
        if (l >= 3) {
          if (firstLen === 0) { firstLen = l; firstDist = dist; }
          if (l > bestLen) {
            bestLen = l;
            bestDist = dist;
            if (l >= maxLen) break;
            // A near-maximal match is nearly decisive, but in periodic data the maximal match sits
            // exactly one period deep in the chain, behind many merely-good ones: only stop early
            // for lengths close to the cap.
            if (l >= 224 && tried > 24) break;
            // Once a good match exists, bound the remaining search — but keep it deep enough to
            // reach a repeated pattern's period candidate, which can sit hundreds of chain steps
            // behind the nearest (shorter) match.
            if (bestLen >= limit.good && chain > 256) chain = 256;
          }
        }
      }
      cand = this.prev[cand];
    }
    if (bestLen >= 3) {
      // Fill the cache for the positions this match covers (bounded fill).
      const fill = Math.min(bestLen, 96);
      for (let k = 1; k < fill; k++) {
        const p = pos + k;
        if (bestLen - k > this.cacheLen[p]) {
          this.cacheLen[p] = bestLen - k;
          this.cacheDist[p] = bestDist;
          this.cacheExact[p] = 0;
        }
      }
      this.cacheLen[pos] = bestLen;
      this.cacheDist[pos] = bestDist;
      this.cacheExact[pos] = 1;
      return { len: bestLen, dist: bestDist, len2: firstLen, dist2: firstDist };
    }
    return null;
  }
}

/** Tokenize greedily with lazy evaluation: the initial statistics source. Tokens: [isMatch, a, b]. */
function greedyTokens(data, matcher, limit) {
  const tokens = [];
  const n = data.length;
  let i = 0;
  let pendingLit = -1;
  const flushLit = () => { if (pendingLit >= 0) { tokens.push([0, pendingLit, 0]); pendingLit = -1; } };
  while (i < n) {
    const m = i + 2 < n ? matcher.find(i, limit) : null;
    if (m !== null && m.len >= 3) {
      // Lazy: a longer match one byte later wins a literal first.
      const m2 = i + 3 < n ? matcher.find(i + 1, limit) : null;
      if (m2 !== null && m2.len > m.len + 1) {
        pendingLit = data[i];
        flushLit();
        i++;
        continue;
      }
      flushLit();
      tokens.push([1, m.len, m.dist]);
      i += m.len;
    } else {
      pendingLit = data[i];
      flushLit();
      i++;
    }
  }
  flushLit();
  return tokens;
}

/** Symbol counts of a token list: [litlen counts (288), dist counts (30)]. */
function tokenCounts(tokens) {
  const lit = new Uint32Array(288);
  const dst = new Uint32Array(30);
  for (const [isMatch, a, b] of tokens) {
    if (isMatch === 0) lit[a]++;
    else {
      lit[257 + LEN_CODE[a]]++;
      dst[DIST_CODE[b]]++;
    }
  }
  lit[256]++;
  return [lit, dst];
}

/**
 * Per-symbol bit costs from counts: package-merge code lengths, with unused symbols priced at a large
 * finite cost so the parse can still use them (their true price is set when the block is emitted).
 */
function costsFromCounts(litCounts, dstCounts) {
  const litLen = huffmanLengths(litCounts, 15);
  const dstLen = huffmanLengths(dstCounts, 15);
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLen[s] > 0 ? litLen[s] : 24;
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const c = DIST_CODE[d];
    distCost[d] = (dstLen[c] > 0 ? dstLen[c] : 24) + DIST_EXTRA[c];
  }
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const c = LEN_CODE[l];
    lenCost[l] = litCost[257 + c] + LEN_EBITS[l];
  }
  return { litCost, distCost, lenCost };
}

/**
 * The shortest-path parse of data[0, n) under per-segment costs. `segments` is a list of
 * {from, to, litCost, distCost, lenCost}; a token never crosses a segment boundary, and each segment's
 * token list ends with an implicit end-of-block. Returns the segments' token lists.
 */
function optimalParse(data, matcher, segments, limit) {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  const choiceFrom = new Int32Array(n + 1);
  const candBuf = new Int16Array(40);
  const out = [];
  for (const seg of segments) {
    cost[seg.from] = 0;
    for (let i = seg.from; i < seg.to; i++) {
      const ci = cost[i];
      if (ci === Infinity) continue;
      // Literal.
      const lc = ci + seg.litCost[data[i]];
      if (lc < cost[i + 1]) {
        cost[i + 1] = lc;
        choiceLen[i + 1] = 0;
        choiceDist[i + 1] = 0;
        choiceFrom[i + 1] = i;
      }
      // Matches.
      if (i + 2 < seg.to) {
        const m = matcher.find(i, limit);
        if (m !== null) {
          const room = seg.to - i;
          const pairs = [[m.len, m.dist]];
          if (m.len2 >= 3 && m.dist2 !== m.dist) pairs.push([m.len2, m.dist2]);
          for (const [mlen, mdist] of pairs) {
            const L = Math.min(mlen, room);
            if (L < 3) continue;
            const dc = seg.distCost[mdist];
            const cnt = candidateLengths(L, candBuf);
            for (let k = 0; k < cnt; k++) {
              const l = candBuf[k];
              const c = ci + seg.lenCost[l] + dc;
              if (c < cost[i + l]) {
                cost[i + l] = c;
                choiceLen[i + l] = l;
                choiceDist[i + l] = mdist;
                choiceFrom[i + l] = i;
              }
            }
          }
        }
      }
    }
    // Reconstruct this segment's tokens backwards.
    const tokens = [];
    let p = seg.to;
    while (p > seg.from) {
      const from = choiceFrom[p];
      if (choiceLen[p] === 0) tokens.push([0, data[from], 0]);
      else tokens.push([1, choiceLen[p], choiceDist[p]]);
      p = from;
    }
    tokens.reverse();
    out.push(tokens);
  }
  return out;
}

/** The RLE symbol stream of a code-length sequence (deflate's header encoding), with its symbol counts. */
function rleLengths(seq) {
  const syms = [];
  const counts = new Uint32Array(19);
  const emit = (s, extraVal, extraBits) => { syms.push([s, extraVal, extraBits]); counts[s]++; };
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    i += run;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        emit(18, take - 11, 7);
        run -= take;
      }
      if (run >= 3) { emit(17, run - 3, 3); run = 0; }
      while (run-- > 0) emit(0, 0, 0);
    } else {
      emit(v, 0, 0);
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        emit(16, take - 3, 2);
        run -= take;
      }
      while (run-- > 0) emit(v, 0, 0);
    }
  }
  return { syms, counts };
}

/** The exact bit size of the dynamic header for the given lit/dist length tables, and its emitter. */
function dynamicHeader(litLen, dstLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && dstLen[hdist - 1] === 0) hdist--;
  const seq = [...litLen.subarray(0, hlit), ...dstLen.subarray(0, hdist)];
  const { syms, counts } = rleLengths(seq);
  const clen = huffmanLengths(counts, 7);
  // At least two code-length symbols must have a length for a valid tree; pad if degenerate.
  let used = 0;
  for (let s = 0; s < 19; s++) if (clen[s] > 0) used++;
  if (used === 1) {
    for (let s = 0; s < 19; s++) if (clen[s] === 0) { clen[s] = 1; break; }
  }
  let hclen = 19;
  while (hclen > 4 && clen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 14 + 3 * hclen;
  for (const [s, , eb] of syms) bits += clen[s] + eb;
  const emit = (w) => {
    w.write(2, 2); // BTYPE dynamic (with BFINAL written by caller before)
    w.write(hlit - 257, 5);
    w.write(hdist - 1, 5);
    w.write(hclen - 4, 4);
    const { codes } = canonicalCodes(clen);
    for (let i = 0; i < hclen; i++) w.write(clen[CLEN_ORDER[i]], 3);
    for (const [s, ev, eb] of syms) {
      w.write(reverseBits(codes[s], clen[s]), clen[s]);
      if (eb > 0) w.write(ev, eb);
    }
  };
  return { bits, emit, hlit, hdist };
}

/** Fixed-Huffman lengths (RFC 1951). */
function fixedLengths() {
  const lit = new Uint8Array(288);
  for (let s = 0; s < 288; s++) lit[s] = s <= 143 ? 8 : s <= 255 ? 9 : s <= 279 ? 7 : 8;
  const dst = new Uint8Array(30).fill(5);
  return [lit, dst];
}

/** Emit one block (tokens under the given length tables) at the writer; returns its bit count estimate. */
function emitBlock(w, tokens, litLen, dstLen, final) {
  w.write(final ? 1 : 0, 1);
  const dyn = dynamicHeader(litLen, dstLen);
  // Price the token data under both tables and choose.
  const price = (L, D) => {
    let bits = 0;
    for (const [isMatch, a, b] of tokens) {
      if (isMatch === 0) bits += L[a];
      else bits += L[257 + LEN_CODE[a]] + LEN_EBITS[a] + D[DIST_CODE[b]] + DIST_EXTRA[DIST_CODE[b]];
    }
    return bits + L[256];
  };
  const [fLit, fDst] = fixedLengths();
  const dynTotal = 2 + dyn.bits + price(litLen, dstLen);
  const fixTotal = 2 + price(fLit, fDst);
  let useLit = litLen;
  let useDst = dstLen;
  if (fixTotal <= dynTotal) {
    w.write(1, 2); // BTYPE fixed
    useLit = fLit;
    useDst = fDst;
  } else {
    dyn.emit(w);
  }
  const { codes: litCodes } = canonicalCodes(useLit);
  const { codes: dstCodes } = canonicalCodes(useDst);
  for (const [isMatch, a, b] of tokens) {
    if (isMatch === 0) {
      w.write(reverseBits(litCodes[a], useLit[a]), useLit[a]);
    } else {
      const lc = LEN_CODE[a];
      const sym = 257 + lc;
      w.write(reverseBits(litCodes[sym], useLit[sym]), useLit[sym]);
      if (LEN_EBITS[a] > 0) w.write(a - LEN_BASE[lc], LEN_EBITS[a]);
      const dc = DIST_CODE[b];
      w.write(reverseBits(dstCodes[dc], useDst[dc]), useDst[dc]);
      if (DIST_EXTRA[dc] > 0) w.write(b - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.write(reverseBits(litCodes[256], useLit[256]), useLit[256]);
}

/**
 * Compress `data` to a zlib stream by the optimal parse. `splits` is a sorted list of byte offsets at which
 * blocks may be split (token boundaries are enforced there). Effort knobs: maxChain, good, nice.
 */
export function deflateOptimal(data, { splits = [], maxChain = 96, good = 24, nice = 128, rounds = 2 } = {}) {
  const n = data.length;
  if (n === 0) {
    // zlib stream of a single stored final empty block.
    return Uint8Array.of(0x78, 0x9c, 3, 0, 0, 0, 0, 1);
  }
  const limit = { good, nice };
  // Segment boundaries: 0, the splits inside (0, n), n.
  const bounds = [0, ...splits.filter((s) => s > 0 && s < n), n];
  // Round 0: greedy tokens over the whole data price the first parse. Each pass gets a FRESH matcher:
  // insertion state (head/prev chains) must never leak across passes, or a later pass would "find"
  // matches at positions ahead of the parse point.
  const greedy = greedyTokens(data, new Matcher(data, maxChain), limit);
  const segOf = (tokensList) => {
    // Split a whole-data token list at the boundaries for per-segment statistics.
    const per = bounds.slice(1).map(() => []);
    let at = 0;
    let seg = 0;
    for (const t of tokensList) {
      const len = t[0] === 0 ? 1 : t[1];
      while (seg < per.length - 1 && at + len > bounds[seg + 2]) seg++;
      per[seg].push(t);
      at += len;
    }
    return per;
  };
  let perSeg = segOf(greedy);
  let best = null;
  for (let round = 0; round < rounds; round++) {
    const segments = bounds.slice(1).map((to, i) => {
      const [lc, dc] = tokenCounts(perSeg[i]);
      const costs = costsFromCounts(lc, dc);
      return { from: bounds[i], to, ...costs };
    });
    perSeg = optimalParse(data, new Matcher(data, maxChain), segments, limit);
    // Emit this round's parse exactly and keep the smaller stream.
    const w = new BitWriter(Math.floor(n / 2) + 1024);
    perSeg.forEach((tokens, i) => {
      const [lc, dc] = tokenCounts(tokens);
      const litLen = huffmanLengths(lc, 15);
      const dstLen = huffmanLengths(dc, 15);
      // Degenerate distance tree: fewer than two used codes — pad to two 1-bit codes so the tree is
      // complete and every inflater accepts it (an unused code is never emitted in the data).
      let dstUsed = 0;
      for (let s = 0; s < 30; s++) if (dstLen[s] > 0) dstUsed++;
      if (dstUsed === 0) { dstLen[0] = 1; dstLen[1] = 1; }
      else if (dstUsed === 1) {
        for (let s = 0; s < 30; s++) if (dstLen[s] === 0) { dstLen[s] = 1; break; }
      }
      emitBlock(w, tokens, litLen, dstLen, i === perSeg.length - 1);
    });
    const body = w.finish();
    const stream = new Uint8Array(2 + body.length + 4);
    stream[0] = 0x78;
    stream[1] = 0x9c;
    stream.set(body, 2);
    new DataView(stream.buffer).setUint32(2 + body.length, adler32(data));
    if (best === null || stream.length < best.length) best = stream;
  }
  return best;
}
