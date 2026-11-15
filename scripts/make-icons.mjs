// The extension's icons from the site's gold maple leaf (assets/leaf-512.webp, from tncoin.xyz),
// resized in Chromium (no image library needed). Toolbar sizes fill the square; the 128 px store
// icon keeps Chrome's recommended 16 px transparent margin.
//   node scripts/make-icons.mjs
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';

const src = `data:image/webp;base64,${readFileSync('assets/leaf-512.webp').toString('base64')}`;
const b = await chromium.launch();
const p = await b.newPage();
mkdirSync('src/icons', { recursive: true });
for (const [size, art] of [[16, 16], [32, 32], [48, 46], [128, 96]]) {
  const png = await p.evaluate(async ({ src, size, art }) => {
    const img = new Image(); img.src = src; await img.decode();
    // halve step by step for a clean downscale
    let cur = img, w = img.width;
    while (w / 2 >= art) {
      const c = new OffscreenCanvas(w / 2, w / 2); const g = c.getContext('2d');
      g.imageSmoothingQuality = 'high'; g.drawImage(cur, 0, 0, w / 2, w / 2); cur = c; w /= 2;
    }
    const out = new OffscreenCanvas(size, size); const g = out.getContext('2d');
    g.imageSmoothingQuality = 'high';
    const off = (size - art) / 2;
    g.drawImage(cur, off, off, art, art);
    const blob = await out.convertToBlob({ type: 'image/png' });
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  }, { src, size, art });
  writeFileSync(`src/icons/${size}.png`, Buffer.from(png));
}
// the popup header uses the 32 px leaf too
await b.close();
console.log('icons written from assets/leaf-512.webp');
