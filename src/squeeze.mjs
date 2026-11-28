// The squeeze itself: given an image as RGBA bytes, produce its smallest lossless PNG we can find.
//
// The search mirrors where the bytes actually are. First the FORM: a palette when the image holds at
// most 256 colours (three palette orders), grey / grey+alpha / RGB / RGBA channel forms otherwise, with
// single-value tRNS keying when the alpha channel is just "opaque or one transparent colour". Then the
// FILTERING: each form is filtered by the choices its kind is screened with — fixed filters, the
// minimum-sum and fewest-pairs heuristics, and brute force (every filtering of a row deflated after the
// context before it, the smallest kept) — and each choice is weighed by a fast zlib pass. The winning
// dataset is then re-deflated at full strength: zlib level 9 (plain and Z_FILTERED) and, when the
// dataset is small enough to afford it, the optimal-parse deflater in deflate.mjs, which prices every
// token by the block's real Huffman costs and usually shaves a further few percent. A close runner-up
// dataset gets the zlib 9 treatments too, in case the screen's ranking flips at full strength. The
// smallest complete file wins. Every choice is a function of the image bytes only — never of a clock —
// so two runs of the program on the same set produce byte-identical answers.

import { constants, deflateSync } from 'node:zlib';
import { formsOf, chunkBytes } from './forms.mjs';
import { filteredData } from './filtering.mjs';
import { deflateOptimal } from './deflate.mjs';
import { pngOf, ihdrOf } from './pngio.mjs';

/** The filter choices each form is screened with, by the form's tag (the reference screen's matrix). */
function screenChoices(form) {
  if (form.tag === 'palette-count') return [0];
  if (form.tag === 'palette-luminance') return [0, 'minsum', 'brute'];
  if (form.tag === 'palette-similarity') return ['minsum', 'brute'];
  return [0, 1, 2, 4, 'minsum', 'pairs', 'brute']; // the channel forms
}

// The optimal parse keeps per-position tables over the whole dataset; above this size its memory and
// time stop being a good trade against plain zlib 9 inside the set's shared budget (a run's peak
// footprint matters: the set runs in 512 MB, and an out-of-memory kill scores exactly as much as a
// timeout — nothing).
const OPTIMAL_MAX_BYTES = 1300000;

function pngFor(form, stream, width, height) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** Row-aligned split offsets for the optimal parse: a block boundary every 128 filtered rows. */
function rowSplits(data, stride) {
  const rowLen = stride + 1;
  const splits = [];
  for (let at = 128 * rowLen; at < data.length; at += 128 * rowLen) splits.push(at);
  return splits;
}

/** The smallest PNG of the image (RGBA bytes, width x height) this program can produce. */
export function squeeze(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen: filter every form by its choices, deflate each at level 6, rank by estimated file size.
  const screened = [];
  for (const form of forms) {
    for (const choice of screenChoices(form)) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const stream = deflateSync(data, { level: 6 });
      screened.push({ form, choice, data, stream, size: stream.length + chunkBytes(form) });
    }
  }
  screened.sort((a, b) => a.size - b.size);
  let best = null;
  const consider = (form, stream) => {
    const png = pngFor(form, stream, width, height);
    if (best === null || png.length < best.length) best = png;
  };
  const first = screened[0];
  // The winner's own screen stream is already a valid answer; keep it as the floor.
  consider(first.form, first.stream);
  // Refine the winning dataset at full strength.
  {
    const { form, data } = first;
    consider(form, deflateSync(data, { level: 9, memLevel: 9 }));
    consider(form, deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }));
    if (data.length <= OPTIMAL_MAX_BYTES) {
      consider(form, deflateOptimal(data, {
        splits: rowSplits(data, width * form.bpp), maxChain: 160, good: 32, nice: 258,
      }));
    }
  }
  // Refine a genuinely different runner-up dataset too when its screen size is close: the screen is
  // only a proxy for the full-strength ranking, and on rich data the runner-up's full-strength stream
  // has beaten the winner's — worth its passes.
  const second = screened.find((s) => s.data !== first.data && s.size <= first.size * 1.1 + 512);
  if (second !== undefined) {
    consider(second.form, deflateSync(second.data, { level: 9, memLevel: 9 }));
    consider(second.form, deflateSync(second.data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }));
  }
  return best;
}
