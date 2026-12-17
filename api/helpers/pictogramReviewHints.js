'use strict';
// Additional retrieval hints for the blind-review misses. Never signal approval.
const hints = {
  不舒服: 'unwell', 帮帮我: 'help', 轮椅: 'wheelchair', 害怕: 'afraid', 伤心: 'sad',
  肚子痛: 'stomach ache', 我很热: 'hot', 肚子饿: 'hungry', 护士: 'nurse',
  关门: 'close the door', 开灯: 'turn on the light', 关灯: 'turn off the light',
  调亮: 'increase brightness', 调暗: 'decrease brightness', 拉: 'pull',
  下楼: 'go down', 拿: 'take', 等待: 'wait', 帮忙: 'help', 洗脸: 'wash face',
  装满: 'full', 空: 'empty', 冷饮: 'cold drink', 过来: 'come', 关: 'close',
  打开: 'open', 喊叫: 'shout', 看电视: 'watch television', 我: 'me', 你: 'you', 醒来: 'wake up'
};

// Only reorder real search results that already passed the existing semantic filter.
// No synthetic source metadata and no promotion to caregiver-reviewed status.
const shortlist = {
  轮椅: 6212, 肚子痛: 28766, 肚子疼: 28766,
  开灯: 8103, 关灯: 8027, 下楼: 6053, 看电视: 2782
};

function prioritize(token, items) {
  // ARASAAC 35787 shows a sliding bolt. Locking and closing are distinct actions.
  if (token === '关门') items = items.filter(item => String(item.source?.originalId) !== '35787');
  // A door being pushed was read as opening, and a face being washed as
  // crying. Keep them available for manual review behind other candidates.
  const avoid = token === '关门' ? 24021 : token === '洗脸' ? 34775 : null;
  const id = shortlist[token];
  if (!Number.isInteger(id) && !avoid) return items;
  const priority = item => {
    if (item.semantics?.relation === 'reviewed') return 0;
    const sourceId = Number(item.source?.originalId);
    if (sourceId === avoid) return 3;
    return sourceId === id ? 1 : 2;
  };
  return items.slice().sort((a, b) => priority(a) - priority(b));
}

module.exports = { hints, prioritize };
