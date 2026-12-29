// Detect the rendered emblem, including paths, groups, transforms and CSS fills.
// Sample four continuous red arms and the four light quadrants between them.
function hasRedCrossOnLightGround(data, width, height) {
  const scale = Math.max(1, Math.max(width, height) / 300);
  const w = Math.floor(width / scale);
  const h = Math.floor(height / scale);
  const pixels = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (Math.floor(y * scale) * width + Math.floor(x * scale)) * 4;
      if (data[i + 3] < 200) continue;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (r >= 140 && r - Math.max(g, b) >= 65 && g - b <= (r - b) * 0.35) {
        pixels[y * w + x] = 1;
      } else if (Math.min(r, g, b) >= 190) {
        pixels[y * w + x] = 2;
      }
    }
  }
  for (let y = 3; y < h - 3; y++) {
    for (let x = 3; x < w - 3; x++) {
      const center = y * w + x;
      if (pixels[center] !== 1) continue;
      const limit = Math.min(x, y, w - x - 1, h - y - 1);
      let radius = 0;
      while (radius < limit) {
        const d = radius + 1, v = d * w;
        if (pixels[center - d] !== 1 || pixels[center + d] !== 1 ||
            pixels[center - v] !== 1 || pixels[center + v] !== 1) break;
        radius++;
      }
      if (radius < 3) continue;
      const corners = d => [center - d * w - d, center - d * w + d,
        center + d * w - d, center + d * w + d];
      // A red disc also has four white corners at its very edge. A cross
      // already has four distinct recesses halfway along its arms.
      if (corners(Math.max(2, Math.round(radius * 0.55))).some(i => pixels[i] === 1)) continue;
      if (corners(radius).every(i => pixels[i] === 2) ||
          corners(Math.min(limit, radius + 1)).every(i => pixels[i] === 2)) return true;
    }
  }
  return false;
}

module.exports = { hasRedCrossOnLightGround };
