import { readFileSync, writeFileSync } from "node:fs";
import { decodeMonoPng, encodeMonoPng } from "../src/png.ts";
import { createBitmap, getPixel, setPixel } from "../src/bitmap.ts";
const [out, ...names] = process.argv.slice(2);
const ims = names.map((n) => decodeMonoPng(readFileSync(`golden/expected/${n}@203.png`)));
const cw = Math.max(...ims.map((i) => i.widthDots)) + 12, ch = Math.max(...ims.map((i) => i.heightDots)) + 12, cols = 4, rows = Math.ceil(ims.length / cols);
const s = createBitmap(cw * cols, ch * rows, 203);
ims.forEach((im, k) => {
  const ox = (k % cols) * cw + 6, oy = Math.floor(k / cols) * ch + 6;
  for (let x = -2; x < im.widthDots + 2; x++) { setPixel(s, ox + x, oy - 2); setPixel(s, ox + x, oy + im.heightDots + 1); }
  for (let y = -2; y < im.heightDots + 2; y++) { setPixel(s, ox - 2, oy + y); setPixel(s, ox + im.widthDots + 1, oy + y); }
  for (let y = 0; y < im.heightDots; y++) for (let x = 0; x < im.widthDots; x++) if (getPixel(im, x, y)) setPixel(s, ox + x, oy + y);
});
writeFileSync(out!, encodeMonoPng(s));
