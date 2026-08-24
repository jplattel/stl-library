#!/usr/bin/env node
/**
 * Sync icons using the orikome/squircle-image-converter squircle algorithm.
 *
 * Source: icons/icon.png (1024×1024). Originals in icons/ are not overwritten.
 * @see https://github.com/orikome/squircle-image-converter
 */
import png2icons from 'png2icons';
import sharp from 'sharp';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applySquircle } from './squircle.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const iconsDir = join(root, 'icons');
const tauriDir = join(root, 'src-tauri', 'icons');
const publicDir = join(root, 'public');

const PNG_SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const SQUIRCLE_INTENSITY = Number(process.env.ICON_SQUIRCLE_INTENSITY ?? 100);

const sourcePath = join(iconsDir, 'icon.png');
if (!existsSync(sourcePath)) {
  console.error('Missing icons/icon.png');
  process.exit(1);
}

const sourceBuffer = readFileSync(sourcePath);

mkdirSync(tauriDir, { recursive: true });
mkdirSync(publicDir, { recursive: true });

const master1024 = await applySquircle(sourceBuffer, 1024, SQUIRCLE_INTENSITY);

for (const size of PNG_SIZES) {
  const buf = size === 1024 ? master1024 : await sharpResize(master1024, size);
  const name = size === 1024 ? 'icon.png' : `${size}x${size}.png`;
  writeFileSync(join(tauriDir, name), buf);
}

writeFileSync(join(tauriDir, '128x128@2x.png'), await sharpResize(master1024, 256));

const icns = png2icons.createICNS(master1024, png2icons.BICUBIC, 0);
const ico = png2icons.createICO(master1024, png2icons.BICUBIC, 0, false, true);
if (!icns || !ico) {
  console.error('Failed to generate .icns or .ico');
  process.exit(1);
}
writeFileSync(join(tauriDir, 'icon.icns'), icns);
writeFileSync(join(tauriDir, 'icon.ico'), ico);

writeFileSync(join(publicDir, 'favicon.png'), await sharpResize(master1024, 32));
writeFileSync(join(publicDir, 'apple-touch-icon.png'), await sharpResize(master1024, 256));
writeFileSync(join(publicDir, 'favicon.ico'), png2icons.createICO(await sharpResize(master1024, 256), png2icons.BICUBIC, 0, false, true));

console.log(
  `Icons synced with squircle mask (orikome/squircle-image-converter, intensity ${SQUIRCLE_INTENSITY}).`,
);

async function sharpResize(buffer, size) {
  return sharp(buffer).resize(size, size, { fit: 'cover' }).png().toBuffer();
}
