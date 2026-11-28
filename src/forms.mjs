// The lossless forms an RGBA image can be written in: a palette (colour type 3) when it holds at most 256
// colours, grey (0) or grey+alpha (4) when every pixel is grey, RGB (2) or RGBA (6) otherwise, and the
// single-transparent-value tRNS keying that drops the alpha channel when the image allows it. Palette entries
// are tried in three orders: by count, by luminance, and by a similarity walk (each next entry the unused
// colour nearest the previous one), because the order decides how well the index rows filter.

/** The image's pixels as 32-bit words (a copy when its bytes do not start on a word boundary). */
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** What the image holds: whether every pixel is opaque, whether every pixel is grey, its colours when ≤ 256. */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS instead of an alpha channel: every
 * pixel opaque or that exact value at alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
export function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
export function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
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

const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];

/**
 * A palette's entries in the order a trial writes them: the non-opaque ones first (so tRNS stays short), then
 * by `order`: 'count' (most used first), 'luminance', or 'similarity' (a greedy nearest-neighbour walk in RGB
 * space seeded by the most used colour, which puts colours that sit side by side in the image at neighbouring
 * indices and so makes the Sub/Up/Paeth residuals of the index rows small).
 */
function paletteOrder(colours, order) {
  const head = colours.filter((c) => c.rgba[3] !== 255)
    .sort((x, y) => x.rgba[3] - y.rgba[3] || y.count - x.count || x.word - y.word);
  const rest = colours.filter((c) => c.rgba[3] === 255);
  if (order === 'count') rest.sort((x, y) => y.count - x.count || x.word - y.word);
  else if (order === 'luminance') rest.sort((x, y) => lum(x) - lum(y) || x.word - y.word);
  else {
    rest.sort((x, y) => y.count - x.count || x.word - y.word);
    const walk = [];
    const left = new Set(rest);
    let cur = rest[0];
    left.delete(cur);
    walk.push(cur);
    while (left.size > 0) {
      let bestC = null;
      let bestD = Infinity;
      for (const c of left) {
        const dr = c.rgba[0] - cur.rgba[0];
        const dg = c.rgba[1] - cur.rgba[1];
        const db = c.rgba[2] - cur.rgba[2];
        const d = dr * dr + dg * dg + db * db;
        if (d < bestD || (d === bestD && c.word < bestC.word)) { bestD = d; bestC = c; }
      }
      walk.push(bestC);
      left.delete(bestC);
      cur = bestC;
    }
    return [...head, ...walk];
  }
  return [...head, ...rest];
}

/** The palette form of an image: {plte, trns, indices}. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

/**
 * The candidate forms of an image: each {colourType, bpp, samples, plte, trns, tag}. Mirrors the scale
 * compressor's form set (a palette image that is not grey is not also tried as channels) and adds the
 * similarity palette order.
 */
export function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'similarity']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, tag: `palette-${order}` });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, tag: `ct${ct}` });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks take in its file. */
export const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
