#!/usr/bin/env node
/**
 * Validate squircle-clipped icon assets.
 */
import sharp from 'sharp';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

const targets = [
  { label: 'Source master', path: 'icons/icon.png', size: 1024, checkSquircle: false },
  { label: 'Tauri master', path: 'src-tauri/icons/icon.png', size: 1024, checkSquircle: true },
  { label: 'Dock (128@2x)', path: 'src-tauri/icons/128x128@2x.png', size: 256, checkSquircle: true },
  { label: 'Web touch icon', path: 'public/apple-touch-icon.png', size: 256, checkSquircle: true },
  { label: 'Favicon', path: 'public/favicon.png', size: 32, checkSquircle: true },
  { label: 'macOS bundle', path: 'src-tauri/icons/icon.icns' },
  { label: 'Windows bundle', path: 'src-tauri/icons/icon.ico' },
];

let failed = 0;

console.log('Icon asset check (squircle via orikome/squircle-image-converter):\n');

for (const target of targets) {
  const fullPath = join(root, target.path);
  if (!existsSync(fullPath)) {
    console.log(`✗ ${target.label}: missing ${target.path}`);
    failed++;
    continue;
  }

  if (!target.size) {
    console.log(`✓ ${target.label}: ${target.path}`);
    continue;
  }

  const meta = await sharp(fullPath).metadata();
  if (meta.width !== target.size || meta.height !== target.size) {
    console.log(
      `✗ ${target.label}: expected ${target.size}×${target.size}, got ${meta.width}×${meta.height}`,
    );
    failed++;
    continue;
  }

  const { data, info } = await sharp(fullPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let opaque = 0;
  for (let i = 3; i < data.length; i += info.channels) {
    if (data[i] > 16) opaque++;
  }

  if (opaque === 0) {
    console.log(`✗ ${target.label}: image is fully transparent`);
    failed++;
    continue;
  }

  if (target.checkSquircle) {
    const corners = [
      [0, 0],
      [target.size - 1, 0],
      [0, target.size - 1],
      [target.size - 1, target.size - 1],
    ];
    const cornerAlpha = corners.map(([x, y]) => data[(y * info.width + x) * info.channels + 3]);
    if (cornerAlpha.some((a) => a > 16)) {
      console.log(`✗ ${target.label}: corners not transparent (squircle clip missing?)`);
      failed++;
      continue;
    }
  }

  console.log(`✓ ${target.label}: ${target.size}×${target.size}`);
}

console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.');
process.exit(failed ? 1 : 0);
