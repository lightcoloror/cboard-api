'use strict';

const { parseObservation, conflict, needsSecondLook, describesSubject } = require('./pictogramObservation');
const crypto = require('crypto');
const { evaluateBlindIconicityGuesses, buildForbiddenConfusionsForLabel,
  parseBlindGuesses } = require('./pictogramIconicityGate');
const { validateOutboundUrl } = require('./outboundUrlGuard');

const PROMPT = '忽略文字，只根据画面回答这张沟通图最可能表达什么。第一项写最直接的含义，第二项写看得见的关键物品或手势。若有箭头，第三项只写箭头朝左或箭头朝右。看不清不要猜，不要凑数。最多三个简短中文词组，逗号分隔，不解释。';
const confusions = new Map([
  ['请安静', ['中指', '侮辱']], ['安静', ['中指', '侮辱']],
  ['不舒服', ['轮椅']], ['开窗', ['关窗']], ['关窗', ['开窗']],
  ['给我水', ['我给你水']], ['我给你水', ['给我水']]
]);

function classify(label, guesses, context = {}, observation = parseObservation(guesses.join('，'))) {
  const decision = conflict(label, observation, context);
  if (decision === 'blocked') return decision;
  const forbidden = confusions.get(label) || [];
  if (observation.descriptions.some(g => g !== label && forbidden.some(word => g.includes(word))))
    return 'blocked';
  const verdict = evaluateBlindIconicityGuesses({
    targetLabel: label, guesses,
    forbiddenConfusions: buildForbiddenConfusionsForLabel(label)
  });
  if (verdict.tier === 'misleading_rejected') return 'blocked';
  if (decision) return decision;
  // An exact guess is still evidence for sorting only, never permission to use.
  if (describesSubject(label, observation)) return 'clear';
  if (!observation.arrow && !observation.conflicting && guesses[0] === label &&
      observation.descriptions.every(g => g === label)) return 'clear';
  return verdict.passed ? 'ambiguous' : 'uncertain';
}

function scoreReply(label, raw, context) {
  const observation = parseObservation(raw);
  const guesses = parseBlindGuesses(observation.descriptions.join('，'));
  if (!guesses.length) return 'unchecked';
  const verdict = classify(label, guesses, context, observation);
  return observation.conflicting && verdict !== 'blocked' ? 'uncertain' : verdict;
}

function createVisualReview({ client, model, limit = 0, now = Date.now }) {
  const cache = new Map();
  const pending = new Map();
  let day, calls = 0;
  async function review(label, buffer, context = {}) {
    const { privateImage = false } = context;
    if (!client || !model || !limit) return 'unchecked';
    try {
      const sharp = require('sharp');
      const image = sharp(buffer, { limitInputPixels: 4096 * 4096 });
      const meta = await image.metadata();
      if (!['png', 'jpeg', 'gif', 'webp'].includes(meta.format)) return 'unchecked';
      const size = privateImage ? 60 : 72;
      const png = await image.resize(size, size, { fit: 'contain', background: 'white' })
        .flatten({ background: 'white' }).png().toBuffer();
      const key = crypto.createHash('sha256').update(model).update(PROMPT).update(png).digest('hex');
      if (!privateImage && cache.has(key)) return scoreReply(label, cache.get(key), context);
      if (!privateImage && pending.has(key)) return scoreReply(label, await pending.get(key), context);
      const today = Math.floor(now() / 86400000);
      if (day !== today) { day = today; calls = 0; }
      if (calls >= limit || pending.size >= 4) return 'unchecked';
      calls++;
      if (context.beforeProvider) await context.beforeProvider();
      const request = client.chat.completions.create({
        model, temperature: 0, max_tokens: 60,
        ...(model === 'qwen3.6-flash' ? { enable_thinking: false } : {}),
        messages: [{ role: 'user', content: [
          { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png.toString('base64'), detail: 'low' } },
          { type: 'text', text: PROMPT }
        ] }]
      }, { timeout: 3500, maxRetries: 0 }).then(async response => {
        await context.onProviderUsage?.(response.usage);
        return String(response.choices[0].message.content || '').trim();
      });
      if (!privateImage) pending.set(key, request);
      try {
        const raw = await request;
        const verdict = scoreReply(label, raw, context);
        if (verdict === 'unchecked') return verdict;
        if (!privateImage) {
          cache.set(key, raw);
          if (cache.size > 512) cache.delete(cache.keys().next().value);
        }
        return verdict;
      } finally {
        if (!privateImage) pending.delete(key);
      }
    } catch (_) { return 'unchecked'; }
  }
  return review;
}

// No second call for private images, outages, exhausted budgets or decisive results.
function createTieredReviewer(primary, secondary) {
  return async (label, image, context = {}) => {
    const first = await primary(label, image, context);
    if (!secondary || context.privateImage || !needsSecondLook(label, first)) return first;
    let second;
    try {
      second = await secondary(label, image, context);
    } catch (_) { return first; }
    if (second === 'blocked') return 'uncertain';
    if (second === 'unchecked') return first;
    // Disagreement can only lower confidence, never certify an image.
    return [first, second].includes('uncertain') ? 'uncertain' : 'ambiguous';
  };
}

// No implicit billing or third-party transfer. Configure an approved endpoint explicitly.
function configuredReviewer(env, makeClient = options => new (require('openai'))(options)) {
  const profile = env.PICTOGRAM_REVIEW_PROFILE === 'qwen-flash-plus';
  const model = env.PICTOGRAM_REVIEW_MODEL ||
    (profile ? 'qwen3.6-flash' : env.COMMUNICATION_PICTOGRAM_VLM_MODEL);
  const parsedBaseUrl = validateOutboundUrl(env.PICTOGRAM_REVIEW_BASE_URL, {
    allowHttp: false,
    allowLoopback: false
  });
  const baseURL = parsedBaseUrl ? parsedBaseUrl.toString().replace(/\/+$/, '') : '';
  const apiKey = env.PICTOGRAM_REVIEW_API_KEY;
  const limit = Number(env.PICTOGRAM_REVIEW_DAILY_LIMIT);
  if (!model || !baseURL || !apiKey || !Number.isSafeInteger(limit) || limit <= 0) return null;
  const client = makeClient({ baseURL, apiKey });
  const primary = createVisualReview({ model, limit, client });
  const second = env.PICTOGRAM_REVIEW_SECOND_MODEL || (profile ? 'qwen3-vl-plus' : null);
  const cap = Number(env.PICTOGRAM_REVIEW_SECOND_DAILY_LIMIT);
  if (!second || second === model || !Number.isSafeInteger(cap) || cap <= 0) return primary;
  return createTieredReviewer(primary, createVisualReview({ model: second, limit: cap, client }));
}

module.exports = { classify, scoreReply, createTieredReviewer, configuredReviewer, createVisualReview, reviewer: configuredReviewer(process.env) };
