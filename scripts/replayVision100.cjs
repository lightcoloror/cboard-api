'use strict';
// Replay the frozen, public 72px model replies. Never calls a provider.
const samples = require('../test/fixtures/vision100.json');
const { scoreReply, createTieredReviewer } = require('../api/helpers/pictogramVisualReview');
const { parseObservation } = require('../api/helpers/pictogramObservation');

async function replay() {
  const rows = [];
  for (const sample of samples) {
    const { n, label, wrong, flash, plus, id } = sample;
    const context = { speakerOnLeft: ['incoming', 'outgoing'].includes(id) };
    const row = { n, label, wrong };
    for (const [key, reply] of Object.entries({ flash, plus })) {
      row[key] = {
        ...parseObservation(reply.raw),
        target: scoreReply(label, reply.raw, context),
        contrast: scoreReply(wrong, reply.raw, context),
        before: [reply.target, reply.contrast]
      };
    }
    for (const [side, word] of [['target',label],['contrast',wrong]]) {
      const reviewer = createTieredReviewer(async () => row.flash[side], async () => {
        row[side+'Second'] = true;
        return row.plus[side];
      });
      row[side] = await reviewer(word, null, context);
    }
    rows.push(row);
  }
  return rows;
}

module.exports = replay;
if (require.main === module) replay().then(rows => {
  if (process.argv[2]) require('fs').writeFileSync(process.argv[2], JSON.stringify(rows,null,2));
  for (const key of ['flash','plus','combined']) {
    const results = rows.map(r => r[key] || r);
    for (const side of ['target','contrast']) {
      console.log(key, side, results.filter(r => r[side]==='blocked').length,
        'blocked', results.filter(r=>r[side]==='clear').length,'clear',
        'sample IDs',rows.filter((r,i)=>results[i][side]==='blocked').map(r=>r.n).join(','));
    }
  }
  console.log('Second review per 100',rows.filter(r=>r.targetSecond).length,rows.filter(r=>r.contrastSecond).length);
});
