'use strict';

// Pure RGBA input at the final 60 × 60 size. The browser and API use the same
// function. Flat white is the reference surface, including behind transparent ink.
function measureAacThumbnail(rgba) {
  const size = 60;
  const count = size * size;
  if (rgba.length !== count * 4) throw new Error('Expected a 60x60 RGBA image');
  function linear(byte, alpha) {
    const c = 1 - alpha * (1 - byte / 255);
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }
  const mask = new Uint8Array(count);
  const ratios = [];
  let ink = 0, dark = 0, supported = 0;
  for (let i = 0; i < count; i++) {
    const p = i * 4, a = rgba[p + 3] / 255;
    const luma = 0.2126 * linear(rgba[p], a) + 0.7152 * linear(rgba[p + 1], a) +
      0.0722 * linear(rgba[p + 2], a);
    const ratio = 1.05 / (0.05 + luma);
    ratios.push(ratio);
    if (ratio >= 1.1) ink++;
    if (ratio >= 3) {
      mask[i] = 1;
      dark++;
    }
  }
  // A single antialiased hairline may have a high peak contrast. Require
  // sustained coverage in two dimensions, independent of SVG units or CSS.
  for (let y = 1; y < size; y++) {
    for (let x = 1; x < size; x++) {
      const i = y * size + x;
      if (mask[i] && mask[i - 1] && mask[i - size] && mask[i - size - 1]) supported++;
    }
  }
  ratios.sort((a, b) => a - b);
  const contrast = ratios[count - 36] / ratios[35];
  const blankFraction = 1 - ink / count;
  const issues = [];
  if (blankFraction > 0.97) issues.push('blank');
  if (contrast < 3) issues.push('low_contrast');
  if (ink && (supported < 6 || supported < dark * 0.05)) issues.push('thin_lines');
  return { size, contrast: +contrast.toFixed(3), blankFraction: +blankFraction.toFixed(4),
    darkPixels: dark, supportedBlocks: supported, issues };
}

module.exports = { measureAacThumbnail };
