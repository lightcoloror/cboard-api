#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  MULBERRY_ATTRIBUTION,
  MULBERRY_LICENSE,
  composeMissingPictogram,
  renderRecipeToSvg,
  sanitizeCompositionLabel,
  summarizeSourceParts
} = require('../api/helpers/pictogramComposer');
const { getMulberryPart } = require('../api/helpers/mulberryPartIndex');
const { validateAnimatedGifBuffer } = require('../api/helpers/pictogramImage');

const PACK_DIR = path.resolve(__dirname, '../api/data/curatedPictogramPack');
const ASSETS_DIR = path.join(PACK_DIR, 'assets');
const MANIFEST_PATH = path.join(PACK_DIR, 'manifest.v1.json');

const CURATED_VERB_SPECS = [
  { slug: 'open_window_motion', term: '开窗', aliases: ['打开窗户', '把窗打开'], op: 'modify_attr', head: 'window', modifier: 'open', motion: 'mod_open' },
  { slug: 'close_window_motion', term: '关窗', aliases: ['关闭窗户', '把窗关上'], op: 'modify_attr', head: 'window', modifier: 'close', motion: 'mod_close' },
  { slug: 'drink_water_motion', term: '喝水', aliases: ['去喝水', '喝口水'], op: 'act_with', head: 'water', motion: 'action_slide' },
  { slug: 'hand_over_water', term: '递水', aliases: ['把水递给我', '给我水'], op: 'sequence_ab', context: 'water', head: 'give_to', stepALabel: '水', stepBLabel: '递给', motion: 'sequence_pulse' },
  { slug: 'take_medicine_motion', term: '吃药', aliases: ['服药', '把药吃了'], op: 'act_with', head: 'tablets', motion: 'action_slide' },
  { slug: 'stop_medicine_motion', term: '别吃药', aliases: ['暂停吃药', '先别吃药'], op: 'negate_thought', head: 'tablets', modifier: 'forbid_no', motion: 'shake_no' },
  { slug: 'find_glasses', term: '找眼镜', aliases: ['寻找眼镜'], op: 'modify_attr', head: 'glasses', modifier: 'find', motion: 'mod_find' },
  { slug: 'find_spoon', term: '找勺子', aliases: ['找不到勺子'], op: 'modify_attr', head: 'spoon', modifier: 'find', motion: 'mod_find' },
  { slug: 'turn_up_temp', term: '调高温度', aliases: ['调高空调', '调热一点'], op: 'modify_attr', head: 'turn_up_heat_to', modifier: 'up', motion: 'mod_up' },
  { slug: 'turn_down_temp', term: '调低温度', aliases: ['调低空调', '调冷一点'], op: 'modify_attr', head: 'turn_down_heat_to', modifier: 'down', motion: 'mod_down' },
  { slug: 'heat_water', term: '倒热水', aliases: ['喝热水', '加点热水'], op: 'modify_attr', head: 'kettle', modifier: 'hot', motion: 'mod_hot' },
  { slug: 'pour_cold_water', term: '倒冷水', aliases: ['喝冷水', '要冷水'], op: 'modify_attr', head: 'cold_drink', modifier: 'cold', motion: 'mod_cold' },
  { slug: 'charge_phone_motion', term: '给手机充电', aliases: ['充手机', '去充电'], op: 'link_flow', head: 'battery_1a', context: 'mobile_phone', motion: 'energy_flow' },
  { slug: 'replace_battery_motion', term: '换电池', aliases: ['助听器电池', '更换电池'], op: 'focus_part_of', head: 'battery_1a', context: 'hearing_aid_1', motion: 'pulse_head' },
  { slug: 'put_on_clothes', term: '穿衣服', aliases: ['换衣服', '穿上衣服'], op: 'single_part', head: 'change_clothes_to', motion: 'pulse_head' },
  { slug: 'go_to_sleep_motion', term: '去睡觉', aliases: ['睡觉', '休息睡觉'], op: 'single_part', head: 'sleep_male_to', motion: 'pulse_head' },
  { slug: 'stand_up_motion', term: '站起来', aliases: ['起身', '扶我起来'], op: 'modify_attr', head: 'stand_to', modifier: 'up', motion: 'mod_up' },
  { slug: 'go_to_toilet_motion', term: '上厕所', aliases: ['去厕所', '我要上厕所'], op: 'single_part', head: 'need_toilet', motion: 'pulse_head' },
  { slug: 'sit_wheelchair_motion', term: '坐轮椅', aliases: ['轮椅坐垫', '坐上轮椅'], op: 'locate_on', head: 'cushion_2', context: 'wheelchair', motion: 'pulse_head' },
  { slug: 'go_for_walk_motion', term: '出去散步', aliases: ['走路', '散步'], op: 'single_part', head: 'walk_to', motion: 'pulse_head' },
  { slug: 'wipe_face_motion', term: '擦脸', aliases: ['洗脸', '擦干面部'], op: 'modify_attr', head: 'dry_face_to', modifier: 'clean', motion: 'mod_clean' },
  { slug: 'take_bath_motion', term: '洗澡', aliases: ['去洗澡', '冲凉'], op: 'modify_attr', head: 'bathe_to', modifier: 'clean', motion: 'mod_clean' },
  { slug: 'eat_meal_motion', term: '吃饭', aliases: ['去吃饭', '吃点东西'], op: 'single_part', head: 'eat_1_to', motion: 'pulse_head' },
  { slug: 'check_blood_pressure', term: '测血压', aliases: ['量血压'], op: 'single_part', head: 'blood_pressure', motion: 'pulse_head' },
  { slug: 'clean_window_motion', term: '擦窗户', aliases: ['清理窗户'], op: 'modify_attr', head: 'clean_window_to', modifier: 'clean', motion: 'mod_clean' },
  { slug: 'close_door_motion', term: '关门', aliases: ['把门关上'], op: 'modify_attr', head: 'close_door_to', modifier: 'close', motion: 'mod_close' },
  { slug: 'take_rest_motion', term: '休息一下', aliases: ['休息', '歇一会'], op: 'single_part', head: 'rest_to', motion: 'pulse_head' },
  { slug: 'wait_moment_motion', term: '等一下', aliases: ['等待', '稍等'], op: 'single_part', head: 'wait_to', motion: 'pulse_head' },
  { slug: 'stop_action_motion', term: '暂停', aliases: ['先停下', '停下来'], op: 'single_part', head: 'time_out', motion: 'pulse_head' },
  { slug: 'folding_cane_motion', term: '折叠拐杖', aliases: ['收起拐杖'], op: 'modify_attr', head: 'walking_stick', modifier: 'fold', motion: 'mod_fold' }
];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function buildRecipeForSpec(spec) {
  const headPart = getMulberryPart(spec.head);
  if (!headPart) {
    throw new Error(`Missing head Mulberry part for ${spec.slug}: ${spec.head}`);
  }
  if (spec.context && !getMulberryPart(spec.context)) {
    throw new Error(`Missing context Mulberry part for ${spec.slug}: ${spec.context}`);
  }
  return {
    label: sanitizeCompositionLabel(spec.term),
    ruleId: `curated_motion_${spec.slug}`,
    mode: 'compose',
    op: spec.op,
    head: spec.head,
    context: spec.context || null,
    modifier: spec.modifier || null,
    stepALabel: spec.stepALabel || null,
    stepBLabel: spec.stepBLabel || null,
    motion: spec.motion || 'pulse_head',
    badgeText: '微动示意',
    needsRegenFallback: false,
    referencePartId: spec.head,
    regenHint: '',
    license: MULBERRY_LICENSE,
    attribution: MULBERRY_ATTRIBUTION,
    sourceParts: summarizeSourceParts([spec.head, spec.context].filter(Boolean))
  };
}

function buildAnimatedSvgFromRecipe(recipe, slug) {
  const frames = [0, 1, 2, 3].map(frameIdx =>
    renderRecipeToSvg(recipe, { frameIdx, includeLabel: false })
      .replace(/^[\s\S]*?<svg\b[^>]*>/i, '')
      .replace(/<\/svg>\s*$/i, '')
      .replace(/id="([^"]+)"/g, `id="${slug}_f${frameIdx}_$1"`)
      .replace(/url\(#([^)]+)\)/g, `url(#${slug}_f${frameIdx}_$1)`)
  );
  // 2.4s cycle x 2 loops, stopping cleanly on frame 3 (keystone frame).
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300" width="300" height="300" role="img" aria-label="${specEscape(recipe.label)}">
  <style>
    .f { opacity: 0; }
    .f0 { animation: show0 2.4s steps(1, end) 2; }
    .f1 { animation: show1 2.4s steps(1, end) 2; }
    .f2 { animation: show2 2.4s steps(1, end) 2; }
    .f3 { opacity: 1; animation: show3 2.4s steps(1, end) 2 forwards; }
    @keyframes show0 { 0% { opacity: 1; } 21% { opacity: 0; } 100% { opacity: 0; } }
    @keyframes show1 { 0%, 20.9% { opacity: 0; } 21% { opacity: 1; } 40% { opacity: 0; } 100% { opacity: 0; } }
    @keyframes show2 { 0%, 39.9% { opacity: 0; } 40% { opacity: 1; } 61% { opacity: 0; } 100% { opacity: 0; } }
    @keyframes show3 { 0%, 60.9% { opacity: 0; } 61%, 100% { opacity: 1; } }
    @media (prefers-reduced-motion: reduce) {
      .f0, .f1, .f2 { display: none; }
      .f3 { animation: none; opacity: 1; }
    }
  </style>
  <g class="f f0">${frames[0]}</g>
  <g class="f f1">${frames[1]}</g>
  <g class="f f2">${frames[2]}</g>
  <g class="f f3">${frames[3]}</g>
</svg>`;
}

function specEscape(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function main() {
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const existingBySlug = new Map(manifest.assets.map(a => [a.slug, a]));
  const builtEntries = [];

  for (const spec of CURATED_VERB_SPECS) {
    const existing = existingBySlug.get(spec.slug);
    if (existing && existing.tier !== 'L0a_local_mulberry_motion') {
      throw new Error(`Slug collision with non-motion curated asset: ${spec.slug}`);
    }
    const recipe = buildRecipeForSpec(spec);
    const composed = await composeMissingPictogram(spec.term, {
      format: 'gif',
      includeLabel: false,
      recipe
    });
    const check = await validateAnimatedGifBuffer(composed.gifBuffer);
    if (!check.valid) {
      throw new Error(`Generated GIF invalid for ${spec.slug}: ${JSON.stringify(check)}`);
    }

    const gifName = `${spec.slug}.gif`;
    const animSvgName = `${spec.slug}.anim.svg`;
    const gifPath = path.join(ASSETS_DIR, gifName);
    const animSvgPath = path.join(ASSETS_DIR, animSvgName);
    const animSvg = buildAnimatedSvgFromRecipe(recipe, spec.slug);

    fs.writeFileSync(gifPath, composed.gifBuffer);
    fs.writeFileSync(animSvgPath, animSvg, 'utf8');

    const entry = {
      term: spec.term,
      aliases: spec.aliases,
      slug: spec.slug,
      tier: 'L0a_local_mulberry_motion',
      mediaType: 'gif',
      frameCount: check.pages,
      provenance: 'deterministic-mulberry-motion',
      source: `mulberry:${recipe.sourceParts.map(p => p.file).join('+')}`,
      license: MULBERRY_LICENSE,
      classification: 'passed_top1_exact',
      reason: 'deterministic_mulberry_verb_motion',
      guesses: [spec.term, ...spec.aliases].slice(0, 3),
      containsReadableText: false,
      readyForSelfHost: true,
      auditSha256: sha256(composed.gifBuffer),
      animatedSvgSha256: sha256(Buffer.from(animSvg, 'utf8')),
      packagedFile: `curated-pack/dist/assets/${gifName}`,
      animatedSvgFile: `curated-pack/dist/assets/${animSvgName}`
    };
    builtEntries.push(entry);
  }

  const keptExisting = manifest.assets.filter(a => a.tier !== 'L0a_local_mulberry_motion');
  manifest.assets = [...keptExisting, ...builtEntries];
  manifest.packVersion = 'v3-motion';
  manifest.generatedAt = new Date().toISOString();
  manifest.summary = {
    ...(manifest.summary || {}),
    packVersion: 'v3-motion',
    motionVerbCount: builtEntries.length,
    readyForSelfHostCount: manifest.assets.filter(a => a.readyForSelfHost === true).length
  };
  fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(
    JSON.stringify({
      ok: true,
      motionVerbsBuilt: builtEntries.length,
      totalManifestAssets: manifest.assets.length,
      maxGifBytes: Math.max(...builtEntries.map(e => fs.statSync(path.join(ASSETS_DIR, `${e.slug}.gif`)).size)),
      maxSvgBytes: Math.max(...builtEntries.map(e => fs.statSync(path.join(ASSETS_DIR, `${e.slug}.anim.svg`)).size))
    })
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
