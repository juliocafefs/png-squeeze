// png-squeeze: re-encode every screenshot in the set as the smallest lossless PNG we can produce.
// Answers /input/<id>/image.png at /output/<id>/image.png, losslessly — every pixel's red, green, blue
// and alpha (a fully transparent pixel's colour included) exactly as given. The work per image lives in
// src/squeeze.mjs: pick the smallest legal form (palette / grey / RGB / RGBA, tRNS keying when the alpha
// channel allows it), filter it adaptively, and deflate it with the strongest of zlib 9 and an
// optimal-parse deflater written for this entry. Local run on the practice set:
//   mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './src/pngio.mjs';
import { squeeze } from './src/squeeze.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
