#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const sharp = require('sharp');

const DEFAULT_OUT_DIR = path.resolve(process.env.MULBERRY_PNG_DIR || path.resolve(__dirname, '../tmp/mulberry-png-cache'));
const INDEX_PATH = path.resolve(__dirname, '../api/data/mulberrySymbolPartIndex.json');
const SVGS_GZ_PATH = path.resolve(__dirname, '../api/data/mulberryCleanSvgs.json.gz');

async function main() {
  const outDir = path.resolve(process.argv[2] || DEFAULT_OUT_DIR);
  fs.mkdirSync(outDir, { recursive: true });

  const idx = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8'));
  const svgs = JSON.parse(zlib.gunzipSync(fs.readFileSync(SVGS_GZ_PATH)).toString('utf8'));
  const parts = idx.parts || [];

  let rendered = 0;
  let skipped = 0;
  const failures = [];
  const batchSize = 24;

  for (let i = 0; i < parts.length; i += batchSize) {
    const chunk = parts.slice(i, i + batchSize);
    await Promise.all(
      chunk.map(async part => {
        const outFile = path.join(outDir, `${part.partId}.png`);
        if (fs.existsSync(outFile) && fs.statSync(outFile).size > 200) {
          skipped += 1;
          return;
        }
        const rawSvg = svgs[part.partId];
        if (!rawSvg) {
          failures.push({ partId: part.partId, reason: 'missing_svg' });
          return;
        }
        try {
          const buf = await sharp(Buffer.from(rawSvg, 'utf8'))
            .resize(300, 300, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
            .flatten({ background: '#ffffff' })
            .png({ compressionLevel: 6 })
            .toBuffer();
          fs.writeFileSync(outFile, buf);
          rendered += 1;
        } catch (err) {
          failures.push({ partId: part.partId, reason: err.message });
        }
      })
    );
  }

  console.log(JSON.stringify({ totalParts: parts.length, rendered, skipped, failuresCount: failures.length, failures: failures.slice(0, 10), outDir }));
  if (failures.length > 0) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
