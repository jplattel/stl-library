/**
 * Apple-style squircle mask ported from orikome/squircle-image-converter.
 * @see https://github.com/orikome/squircle-image-converter
 */
import sharp from 'sharp';

/**
 * @param {number} width
 * @param {number} height
 * @param {number} intensity 0–100 (default in the web tool: 100)
 */
export function squirclePath(width, height, intensity = 100) {
  const normalizedRadius = Math.min(intensity / 100, 1) * (Math.min(width, height) / 2);
  const edgeCurveIntensity = intensity / 100;
  const basicRadiusEffect = normalizedRadius * (1 - edgeCurveIntensity);
  const squircleEnhancement = normalizedRadius * edgeCurveIntensity;
  const c = basicRadiusEffect + squircleEnhancement;

  return [
    `M ${c} 0`,
    `L ${width - c} 0`,
    `C ${width} 0 ${width} 0 ${width} ${c}`,
    `L ${width} ${height - c}`,
    `C ${width} ${height} ${width} ${height} ${width - c} ${height}`,
    `L ${c} ${height}`,
    `C 0 ${height} 0 ${height} 0 ${height - c}`,
    `L 0 ${c}`,
    `C 0 0 0 0 ${c} 0`,
    'Z',
  ].join(' ');
}

function squircleMaskSvg(size, intensity) {
  const path = squirclePath(size, size, intensity);
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
      <path d="${path}" fill="white"/>
    </svg>`,
  );
}

/**
 * Apple's macOS icon grid: 824×824 artwork centered on a 1024×1024 canvas.
 * A full-bleed squircle is masked by the system and looks oversized in the
 * Dock, Cmd-Tab, and window switchers.
 */
const MACOS_ICON_GRID = 824 / 1024;

/**
 * Clip an image buffer to a squircle and center it inside the macOS icon grid.
 * @param {Buffer} input
 * @param {number} size
 * @param {number} intensity
 */
export async function applySquircle(input, size, intensity = 100) {
  const art = Math.max(1, Math.round(size * MACOS_ICON_GRID));
  const resized = await sharp(input).resize(art, art, { fit: 'cover' }).ensureAlpha().png().toBuffer();
  const masked = await sharp(resized)
    .composite([{ input: squircleMaskSvg(art, intensity), blend: 'dest-in' }])
    .png()
    .toBuffer();

  const offset = Math.floor((size - art) / 2);
  return sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: masked, left: offset, top: offset }])
    .png()
    .toBuffer();
}
