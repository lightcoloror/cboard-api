'use strict';

// Preserve the arrow independently of the three-guess limit, including older CSV replies.
function parseObservation(raw) {
  const text = String(raw || '').trim();
  const fields = text.split(/[，,；;\n]/).map(v => v.trim()).filter(Boolean);
  const direction = /^(?:箭头)?(?:朝|向|指向)(左|右)(?:方|边)?$|^(?:从)?[左右](?:到|往|向)(左|右)$/;
  const directions = new Set();
  const descriptions = [];
  for (const field of fields) {
    const match = field.match(direction);
    if (match) directions.add(match[1] || match[2]);
    else if (!/^(?:无箭头|无|没有箭头)$/.test(field)) descriptions.push(field);
  }
  return {
    action: descriptions[0] || '',
    objects: descriptions.slice(1).join('、'),
    arrow: directions.size === 1 ? [...directions][0] : null,
    conflicting: directions.size > 1,
    descriptions
  };
}

const pairs = [
  [/开门|打开.*门|门.*打开/, /关门|关闭.*门|门.*关上/],
  [/开灯|打开.*灯|点亮/, /关灯|关闭.*灯|熄灯/],
  [/调亮|增加亮度|调高亮度/, /调暗|降低亮度|调低亮度/],
  [/上楼|上台阶|向上攀登/, /下楼|下台阶|向下走/],
  [/开窗|打开.*窗/, /关窗|关闭.*窗/],
  [/摘帽|脱帽|摘下帽/, /戴帽|戴上帽/],
  [/冷饮|冰饮/, /热饮/], [/^空$|空杯/, /装满|满杯/],
  [/^推$|推开/, /^拉$|拉开/], [/护士/, /医生|医师/],
  [/请安静|保持安静|噤声|嘘声/, /喊叫|大声说话|大喊/],
  [/^(?:请)?(?:你)?(?:递)?给我(?:一杯|一瓶)?水$|把水递给我/, /我(?:递)?给你(?:一杯|一瓶)?水|我把水递给你/]
];

function opposite(label, action) {
  // Compare affirmative meanings only. A negated alternative is not a positive signal.
  if (/不|没|别|勿|禁止|拒绝|开关|开或关/.test(label + action)) return false;
  return pairs.some(([a,b]) => {
    if (a.test(action) === b.test(action) || a.test(label) === b.test(label)) return false;
    return a.test(label) !== a.test(action);
  });
}

function conflict(label, observation, { speakerOnLeft = false } = {}) {
  const { action, arrow, conflicting } = observation;
  if (opposite(label, action)) return 'blocked';
  if (/^(?:喝水|吃饭|吸烟|使用手机|说话|出门|开门|关门)$/.test(label) &&
      /禁止|不要|不许|拒绝|不能|请勿/.test(action) && action.includes(label)) return 'blocked';
  // A raw library arrow does not identify the speaker. Only a known layout can assign roles.
  const transfer = /^(?:请)?(我(?:把水)?递?给你|(?:你)?(?:把水)?递?给我)(?:一杯|一瓶)?水?$/.exec(label);
  if (!transfer || !label.includes('水')) return null;
  if (conflicting) return 'uncertain';
  if (arrow && speakerOnLeft && arrow !== (transfer[1].startsWith('我') ? '右' : '左')) return 'blocked';
  if (action !== label && (!speakerOnLeft || !arrow)) return 'uncertain';
  return null;
}

function needsSecondLook(label, verdict) {
  if (!['ambiguous', 'uncertain'].includes(verdict)) return false;
  if (/^(?:不要|不许|禁止|别|不能|不想)/.test(label)) return true;
  if (/给.*水|水递给|安静|不舒服|疼|痛|害怕|求助|帮帮我|眼镜盒|轮椅坐垫/.test(label)) return true;
  return pairs.some(([a,b]) => a.test(label) || b.test(label));
}

// Only a named subject may be clarified by visual details. Unknown details
// remain alternatives. Never infer a profession from clothing alone.
const visualDetails = new Map([
  ['护士', /^(?:戴|戴着|佩戴|带)?(?:白色|白)?(?:护士帽|燕尾帽|帽子|帽|制服|护士服|白大褂|红十字帽|红十字护士帽|十字护士帽|带十字的护士帽|十字标志|红十字|十字|微笑|帽子上有十字)(?:红十字|微笑)?$/],
  ['医生', /^(?:听诊器|白大褂|白色制服|微笑)$/],
  ['下楼', /^(?:人|人形|火柴人|台阶|楼梯|箭头|向下箭头|红色箭头)$/],
  ['冷饮', /^(?:高脚玻璃杯|玻璃杯|冰块|玻璃杯和冰块|橙红色液体)$/],
  ['喝水', /^(?:水杯|杯子|玻璃杯|水瓶)$/],
  ['刷牙', /^(?:牙刷|牙膏|手拿牙刷)$/],
  ['拍照', /^(?:相机|照相机|手持相机)$/]
]);

function describesSubject(label, observation) {
  const details = visualDetails.get(label);
  if (!details || (observation.arrow && label !== '下楼') || observation.conflicting) return false;
  const parts = observation.descriptions.flatMap(field => field.split(/[、/]/))
    .map(x => x.trim().replace(/[。！!]$/, '')).filter(Boolean);
  const primary = parts.shift();
  // A lateral arrow alone says nothing about stair direction. Require the
  // explicit action. Named flavours are narrower guesses, never exact synonyms.
  if (label === '下楼' && !/^(?:下楼|下楼梯|走下楼梯)$/.test(primary)) return false;
  if (label === '冷饮' && !/^(?:冷饮|冰饮|冰镇饮料|冷饮料|冰饮料)$/.test(primary)) return false;
  if (label !== '下楼' && label !== '冷饮' && primary !== label && primary !== label + '形象') return false;
  // A white coat alone also appears on our old, frequently misread nurse.
  if (label === '医生' && !parts.includes('听诊器')) return false;
  if (label === '护士' && !parts.some(x => x.includes('帽'))) return false;
  return parts.every(x => x === label || x === '逗号分隔' || details.test(x));
}

module.exports = { parseObservation, conflict, needsSecondLook, describesSubject };
