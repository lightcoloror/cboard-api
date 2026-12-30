'use strict';

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');

const { searchMulberryParts } = require('../api/helpers/mulberryPartIndex');
const {
  composeMissingPictogram,
  planSymbolComposition
} = require('../api/helpers/pictogramComposer');
const { validatePlannedRecipe } = require('../api/helpers/pictogramRecipePlanner');
const { createSubprocessBgeEmbedder } = require('../api/helpers/mulberryBgeEmbedder');
const { isGif89aBuffer } = require('../api/helpers/pictogramImage');

const DEFAULT_MODEL_PATH =
  'D:/used-by-codex/outputs/tuyujia-route-validation-20261104/models/bge-small-zh-v1.5';
const DEFAULT_DEPS_PATH =
  'D:/used-by-codex/outputs/tuyujia-route-validation-20261104/python-deps';
const DEFAULT_OUT_PATH =
  'D:/used-by-codex/outputs/tuyujia-step7-audit-e2e-20261121/open_vocab_50_benchmark.json';

function parseArgs(argv) {
  const read = flag => {
    const idx = argv.indexOf(flag);
    return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : '';
  };
  return {
    modelPath: read('--model') || process.env.PICTOGRAM_BGE_MODEL_PATH || DEFAULT_MODEL_PATH,
    depsPath: read('--deps') || process.env.PICTOGRAM_BGE_DEPS_PATH || DEFAULT_DEPS_PATH,
    outPath: read('--out') || DEFAULT_OUT_PATH
  };
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

const GROUPS = {
  group1_rescued_dormant: [
    '淋浴',
    '沐浴露',
    '拖鞋',
    '护手霜',
    '漱口水',
    '刮胡子',
    '平底锅',
    '扫帚',
    '拖把',
    '红绿灯'
  ],
  group2_compound_spatial: [
    '助听器电池',
    '轮椅坐垫',
    '眼镜盒',
    '血糖试纸',
    '充电线',
    '打伞',
    '吃药',
    '测体温',
    '剪指甲',
    '擦桌子'
  ],
  group3_modifier_prefix: [
    '找遥控器',
    '找眼镜',
    '换电池',
    '换尿不湿',
    '拉窗帘',
    '开灯',
    '关灯',
    '调高音量',
    '热牛奶',
    '洗头发'
  ],
  group4_negation_safety: [
    '不想吃药',
    '不想吃饭',
    '不想洗澡',
    '不想睡觉',
    '不要喝水',
    '别关灯',
    '不要开窗',
    '不想出门',
    '不要打针',
    '不想戴眼镜'
  ],
  group5_open_vocab_bge: [
    { label: '倒热水', anchors: ['hot', 'kettle', 'pour_to', 'water', 'hot_drink_2'] },
    { label: '调高空调', anchors: ['turn_up_heat_to', 'hot', 'heater'] },
    { label: '给花浇水', anchors: ['water_plants_to', 'flower', 'watering_can'] },
    { label: '手机充电', anchors: ['mobile_phone', 'iphone', 'electric_charger', 'battery_1a', 'battery_1'], forbidden: ['charge'] },
    { label: '看天气预报', anchors: ['change_weather', 'weather', 'rain', 'sun', 'umbrella'] },
    { label: '切大蒜', anchors: ['garlic', 'crush_garlic_to', 'garlic_crusher', 'knife'] },
    { label: '拿保鲜膜', anchors: ['clingfilm'] },
    { label: '穿雨衣', anchors: ['raincoat', 'rain'] },
    { label: '吃甜甜圈', anchors: ['doughnut', 'eat_1_to'] },
    { label: '坐过山车', anchors: ['roller_coaster'] }
  ]
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const embedder = createSubprocessBgeEmbedder({
    modelPath: args.modelPath,
    depsPath: args.depsPath,
    startupTimeoutMs: 25000,
    requestTimeoutMs: 5000
  });

  const rows = [];
  const composeTimesMs = [];
  const bgeSearchTimesMs = [];
  let maxGifBytes = 0;

  try {
    // Cold warmup embed to load PyTorch + BGE weights once cleanly
    const coldT0 = performance.now();
    const warmupVec = await embedder.embed('热身测试');
    const coldStartupMs = Number((performance.now() - coldT0).toFixed(2));
    if (!warmupVec) {
      throw new Error('Failed to start offline BGE worker cleanly');
    }

    // Warmup one SVG compose so Sharp font/svg caches don't skew P50
    await composeMissingPictogram('打伞', { format: 'gif' });

    // Groups 1-4: deterministic compose + adversarial negation check
    for (const groupName of [
      'group1_rescued_dormant',
      'group2_compound_spatial',
      'group3_modifier_prefix',
      'group4_negation_safety'
    ]) {
      for (const label of GROUPS[groupName]) {
        const t0 = performance.now();
        const composed = await composeMissingPictogram(label, { format: 'gif' });
        const elapsedMs = Number((performance.now() - t0).toFixed(2));
        composeTimesMs.push(elapsedMs);

        const gifBytes = composed.gifBuffer ? composed.gifBuffer.length : 0;
        if (gifBytes > maxGifBytes) maxGifBytes = gifBytes;
        const validGif = Boolean(composed.gifBuffer && isGif89aBuffer(composed.gifBuffer) && gifBytes <= 128 * 1024);

        let plannerNegGuardOk = null;
        if (groupName === 'group4_negation_safety') {
          const candHead = composed.recipe.head || 'tablets';
          const guarded = validatePlannedRecipe({
            rawPlan: { op: 'modify_attr', head: candHead, modifier: 'open' },
            label,
            allowedCandidateIds: new Set([candHead])
          });
          plannerNegGuardOk = Boolean(
            guarded.ok && guarded.negationEnforced && guarded.recipe.op === 'negate_thought'
          );
        }

        rows.push({
          group: groupName,
          label,
          op: composed.recipe.op,
          ruleId: composed.recipe.ruleId,
          head: composed.recipe.head,
          context: composed.recipe.context,
          modifier: composed.recipe.modifier || null,
          needsRegenFallback: Boolean(composed.recipe.needsRegenFallback),
          zeroTokenReady: !composed.recipe.needsRegenFallback,
          validGif,
          gifBytes,
          composeMs: elapsedMs,
          plannerNegGuardOk
        });
      }
    }

    // Group 5: Real offline BGE Top-10 anchor recall
    for (const item of GROUPS.group5_open_vocab_bge) {
      const t0 = performance.now();
      const qVec = await embedder.embed(item.label);
      const searchRes = searchMulberryParts(item.label, { queryVector: qVec, limit: 10 });
      const searchMs = Number((performance.now() - t0).toFixed(2));
      bgeSearchTimesMs.push(searchMs);

      const topIds = (searchRes.candidates || []).map(c => c.partId);
      const matchedAnchors = item.anchors.filter(a => topIds.includes(a));
      const forbiddenHits = (item.forbidden || []).filter(bad => topIds.includes(bad));
      const anchorRecalled = matchedAnchors.length > 0 && forbiddenHits.length === 0;

      const det = planSymbolComposition(item.label);
      rows.push({
        group: 'group5_open_vocab_bge',
        label: item.label,
        detOp: det.op,
        detRuleId: det.ruleId,
        zeroTokenReady: !det.needsRegenFallback,
        bgeUsed: Boolean(qVec),
        bgeSearchMs: searchMs,
        top10PartIds: topIds,
        matchedAnchors,
        forbiddenHits,
        anchorRecalled
      });
    }

    const g1 = rows.filter(r => r.group === 'group1_rescued_dormant');
    const g2 = rows.filter(r => r.group === 'group2_compound_spatial');
    const g3 = rows.filter(r => r.group === 'group3_modifier_prefix');
    const g4 = rows.filter(r => r.group === 'group4_negation_safety');
    const g5 = rows.filter(r => r.group === 'group5_open_vocab_bge');

    const detZeroTokenRows = [...g1, ...g2, ...g3, ...g4].filter(r => r.zeroTokenReady);
    const detNegLocked = g4.filter(r => r.op === 'negate_thought').length;
    const guardNegLocked = g4.filter(r => r.plannerNegGuardOk === true).length;
    const bgeAnchorHits = g5.filter(r => r.anchorRecalled).length;
    const invalidGifRows = [...g1, ...g2, ...g3, ...g4].filter(r => !r.validGif).map(r => r.label);

    const summary = {
      generatedAt: new Date().toISOString(),
      totalWords: rows.length,
      coldBgeStartupMs: coldStartupMs,
      group1RescuedDirectHits: `${g1.filter(r => r.zeroTokenReady).length}/${g1.length}`,
      group2CompoundSpatialHits: `${g2.filter(r => r.zeroTokenReady).length}/${g2.length}`,
      group3ModifierPrefixHits: `${g3.filter(r => r.zeroTokenReady).length}/${g3.length}`,
      deterministicZeroTokenCoverageRate: `${detZeroTokenRows.length}/40 (${((detZeroTokenRows.length / 40) * 100).toFixed(1)}%)`,
      negationDeterministicLockRate: `${detNegLocked}/${g4.length}`,
      negationPlannerGuardLockRate: `${guardNegLocked}/${g4.length}`,
      group5BgeTop10AnchorRecallRate: `${bgeAnchorHits}/${g5.length}`,
      warmComposeP50Ms: percentile(composeTimesMs, 50),
      warmComposeP95Ms: percentile(composeTimesMs, 95),
      warmBgeSearchP50Ms: percentile(bgeSearchTimesMs, 50),
      warmBgeSearchP95Ms: percentile(bgeSearchTimesMs, 95),
      maxGifBytes,
      allGifWithin128KB: maxGifBytes <= 128 * 1024 && invalidGifRows.length === 0,
      invalidGifRows,
      embedderStats: embedder.getStats()
    };

    const payload = { summary, rows };
    fs.mkdirSync(path.dirname(args.outPath), { recursive: true });
    fs.writeFileSync(args.outPath, JSON.stringify(payload, null, 2), 'utf8');
    console.log(JSON.stringify(summary, null, 2));

    if (detNegLocked !== g4.length || guardNegLocked !== g4.length) {
      throw new Error(`Negation safety lock failed: det=${detNegLocked}/10, guard=${guardNegLocked}/10`);
    }
    if (invalidGifRows.length > 0) {
      throw new Error(`Invalid/oversized GIF outputs: ${invalidGifRows.join(', ')}`);
    }
  } finally {
    embedder.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
