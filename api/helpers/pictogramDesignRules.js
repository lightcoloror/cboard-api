'use strict';

const { compactLabel, stateDirection } = require('./aacPictogramPolicy');

// These are design checks, not a claim that a clinician has reviewed the image.
const constraints = Object.freeze({
  O: 'Show one unmistakable object silhouette, separated from its nearest look-alike. Keep supporting props subordinate.',
  A: 'For actions, show who acts on what, clear hand contact and the final result. Do not rely on a lone arrow to convey direction.',
  L: 'Keep the intended Chinese sense and speaker roles. Do not translate a homonym literally, substitute a related action, or print the label.',
  P: 'Keep the identifying part large enough at 60x60 pixels. Use thick high-contrast edges, a plain light background and no red cross.',
  M: 'Show a literal adult everyday scene. Avoid metaphors, isolated symbols, thought bubbles and decorative UI marks.'
});

// A wrong first meaning cannot be rescued by listing the target later.
const distinctions = new Map([
  ['薯条', ['O', 'Show thick potato fries in a carton, not matchsticks.', /火柴/]],
  ['面条', ['O', 'Show long strands of noodles, not popcorn.', /爆米花/]],
  ['外卖饭盒', ['O', 'Show one lidded takeaway meal box, not a beverage carton.', /饮料|饮品|瓶装/]],
  ['掉落', ['A', 'Focus on an object falling accidentally, not someone jumping.', /跳下|跳跃/]],
  ['按门铃', ['A', 'The fingertip presses the doorbell, the door stays closed.', /开门|打開門/]],
  ['手电筒', ['L', 'Show a handheld electric flashlight with a beam, no flame.', /火炬|火把/]],
  ['写支票', ['P', 'Keep the cheque and its distinctive form in view.', /^(?:写字|书写|写东西)$/]],
  ['手机保护套', ['P', 'Keep the removable case larger than the phone.', /^(?:手机|电话)$/]],
  ['手机壳', ['P', 'Keep the removable case larger than the phone.', /^(?:手机|电话)$/]],
  ['血糖试纸', ['P', 'Center the test strip and its contacts. Do not depict a glucose test procedure.', /^(?:测试?|检测|检查|量)血糖|^血糖仪$/]],
  ['轮椅坐垫', ['P', 'Make the cushion dominant and use the wheelchair only as context.', /^轮椅$/]],
  ['想要', ['M', 'Use a concrete request with an object and recipient.', /框选|选择框/]],
  ['不对', ['M', 'Show a specific correction with a referent.', /禁止书写/]]
]);

function buildAacDesignConstraints(label) {
  const distinction = distinctions.get(compactLabel(label));
  return Object.entries(constraints).map(([id, instruction]) => ({
    id,
    instruction: distinction?.[0] === id ? instruction + ' ' + distinction[1] : instruction
  }));
}

function designPrompt(label) {
  return buildAacDesignConstraints(label).map(c => '[' + c.id + '] ' + c.instruction).join(' ');
}

function firstMeaningConflict(target, guess) {
  const expected = stateDirection(target);
  const observed = stateDirection(guess);
  if ((expected === 'open' && observed === 'close') || (expected === 'close' && observed === 'open')) {
    return { cause: 'A', reason: 'opposite_action' };
  }
  const rule = distinctions.get(compactLabel(target));
  if (rule && rule[2].test(compactLabel(guess))) return { cause: rule[0], reason: 'first_meaning_conflict' };
  return null;
}

module.exports = { buildAacDesignConstraints, designPrompt, firstMeaningConflict };
