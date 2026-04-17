// One-shot helper: render the download-video SVG into the square PNG icons
// the MV3 manifest needs (icon-128 for extension icon, icon-34 for toolbar).
// The source SVG is wide (≈1774×1024), so we embed it centered on a square
// white canvas with padding.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const sourceSvg = resolve(repoRoot, '..', 'download-video-icon.svg');

// Extract the <path …/> elements from the source; ignore wrapper attrs.
const raw = readFileSync(sourceSvg, 'utf8');
const paths = [...raw.matchAll(/<path\b[^/]*\/>/g)].map(m => m[0]).join('\n    ');
if (!paths) throw new Error('no <path> elements found in source SVG');

// Source viewBox is 0 0 1774 1024. Place it centered on a 1200×1200 canvas
// with roughly 12% padding, white background, red fill (already in paths).
const SRC_W = 1774;
const SRC_H = 1024;
const CANVAS = 1200;
const PAD = 0.12; // 12% of canvas as padding each side
const maxW = CANVAS * (1 - 2 * PAD);
const scale = maxW / SRC_W;
const drawW = SRC_W * scale;
const drawH = SRC_H * scale;
const tx = (CANVAS - drawW) / 2;
const ty = (CANVAS - drawH) / 2;

const squareSvg = `<?xml version="1.0" standalone="no"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${CANVAS} ${CANVAS}">
  <rect width="${CANVAS}" height="${CANVAS}" fill="#ffffff"/>
  <g transform="translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${scale.toFixed(6)})">
    ${paths}
  </g>
</svg>`;

// Also save the square SVG for reuse (e.g. as popup logo).
const outSvg = resolve(repoRoot, 'chrome-extension', 'public', 'icon.svg');
writeFileSync(outSvg, squareSvg);
console.log('wrote', outSvg);

for (const size of [128, 34]) {
  const png = new Resvg(squareSvg, { fitTo: { mode: 'width', value: size } }).render().asPng();
  const out = resolve(repoRoot, 'chrome-extension', 'public', `icon-${size}.png`);
  writeFileSync(out, png);
  console.log('wrote', out, `(${size}×${size}, ${png.length} bytes)`);
}
