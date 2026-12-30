// Portable policy shared with the web catalog. No model calls or patient data.
// The flags constrain a candidate. They never prove its meaning or approve it.
const grammar = new Set((
  '和 与 及 也 是 的 地 得 了 很 在 过 着 这 这个 那 那个 把 被 让 只 只有 再 又 ' +
  '先 后 然后 之前 之后 还是 或 或者 要么 而且 如果 因为 所以 但 但是 比 更 最 太 还 一些 ' +
  '多少 有些 有点 一点 更少 更多 谁 什么 怎么 为什么 哪 哪儿 哪里 哪个 在哪里 什么时候 几 ' +
  '我 你 您 他 她 它 他们 她们 我们 你们 你是 我是 我的 你的 他的 她的 它的 您的 我们的 你们的 ' +
  '我有 任何人 每个人 每一个 哪些 两者 对方 在前面 在后面 在上方 在下方 周围 开头 结尾 首先 ' +
  '上个月 本月 一会儿 现在 未来 一步步 先后 相反的 第一个 最后的 部分 顶部 底端 多很多 一周 ' +
  '疑问 选项 分句停顿 并且 正在 已经 的确 吗 呢 吧 啊 么 有 从 到 向 由 为 对 给 ' +
  '這 那個 這個 還是 與 誰 佢 我哋 你哋 嘅 the a an or and if then before after only whose who'
).split(' '));

const localGaps = new Set((
  '眼镜盒 助听器电池 轮椅坐垫 血糖试纸 充电宝 折叠拐杖 饺子 包子 馒头 豆浆 油条 粽子 筷子 ' +
  '挂号 挂号窗口 吸痰 外卖饭盒 手机保护套 手机壳 写支票 保温杯 复诊单 医保卡'
).split(' '));

function compactLabel(text) {
  return String(text || '').normalize('NFKC').toLowerCase()
    .replace(/[\s\u200b-\u200f\u2060\ufeff]/gu, '')
    .replace(/[，,。.!！?？:：;；、]+$/u, '');
}

// Match the requested action, not a loose 开 or 关 (开心, 开水, 关节).
const switchedObject = /[开開关關](?:一下|一[点點])?(?:[门門窗盒盖蓋灯燈箱瓶袋锁鎖柜櫃]|空[调調]|冷[气氣]|冰箱|[电電][视視源]|水[龙龍]|风扇|風扇)/u;
function stateDirection(text) {
  const label = compactLabel(text);
  if (/^[开開](?:合|和?[关關]|[/、][关關])$|切[换換][开開][关關]|[调調][亮暗高低]|音量[加减增降]|升高|降低|加[快速]|[减減][慢速]|推[门門]|拉[门門]/u.test(label)) return 'change';
  // The pair in 开关灯 names both actions. Matching the suffix alone reverses 开灯.
  if (/^[开開](?:或|和|[/、])?[关關][灯燈]$/u.test(label)) return 'change';
  const verb = label.match(switchedObject)?.[0][0];
  if (verb === '开' || verb === '開' ||
      /^(?:开|開|open|turnon|switchon)$|打[开開]|[开開][启啟]|[揭掀拉推拧擰张張解敞][开開]|拿[掉走][盖蓋]|解[锁鎖]|[睁睜](?:开|開)?眼/u.test(label) ||
      /(?:open|turnon|switchon)(?:the)?(?:door|box|lid|window|light)/.test(label)) return 'open';
  if (verb === '关' || verb === '關' ||
      /^(?:关|關|合|闭|閉|close|shut|turnoff|switchoff)$|[关關][上掉闭閉紧緊好]|[闭閉][合上眼]|合[上拢攏盖蓋盒]|[盖蓋锁鎖][好上紧緊]/u.test(label) ||
      /(?:close|shut|turnoff|switchoff)(?:the)?(?:door|box|lid|window|light)/.test(label)) return 'close';
  return '';
}

// Include symptom and care-role terms when the caller supplies only text.
const medicalCues = [
  /[医醫药藥痛疼晕暈咳痰血病癌]|[护護]士|救[护護]|急[救诊診]/u,
  /呼吸|喘|窒息|抽搐|骨折|挂号|掛號/u,
  /手术|手術|治疗|治療|输液|輸液|打针|打針|注射|过敏|過敏/u,
  /体温|體溫|发烧|發燒|发热|缺氧|吸氧|氧气|氧氣|止吐|想吐|恶心|噁心|不舒服/u,
  /说不出话|說不出話|胸闷|心悸|受伤|创口|伤口|轮椅|輪椅|助[听聽]器/u,
  /导管|導管|胰[岛島]素|阿司匹林|布洛芬|抗生素/u,
  /剂量|劑量|服用|用量|处方|處方|麻醉|中风|中風|关节|關節/u,
  /吞咽障碍|吞嚥障礙|复诊|復診|腹泻|腹瀉|癫痫|癲癇|感染|中毒|昏迷|昏倒|休克|止咳|止泻/u,
  /对乙酰氨基酚|二甲双胍|阿莫西林|青霉素/u,
  /[护護]工|^[护護]理$|[护護]理(?:人[员員]|[师師员員站床院垫墊])|理[疗療]|康[复復]/u,
  /疹|[伤傷][疤痕]|[蜇蟄刺割扭摔烧燒烫燙抓咬擦碰][伤傷]|中暑|[呕嘔]吐|水[肿腫]|[肿腫][胀脹]|失[语語]|吞[咽嚥]困[难難]/u,
  /doctor|nurse|medicine|pain(?!t)|insulin|ambulance|emergency/u
];

function analyzeLabel(text, category = '') {
  const label = compactLabel(text);
  const direction = stateDirection(label);
  const risks = [];
  if (direction) risks.push('opposite_action');
  const negated = /不(?!丹)|[没沒唔冇勿毋]|^[别別](?!针|針|人)|[请請你][别別]|拒[绝絕]|禁[止忌]|停[止药藥服]|停一下|暂停|暫停|[无無](?:法|需|痛|糖)|^(?:否|未|非|无|無|no|not|never)$|^(?:don['’]?t|no(?:t|more))/u.test(label);
  if (negated) risks.push('negation');
  const itchy = /[痒癢]/u.test(label) && !/^[挠撓][痒癢]{1,2}$/u.test(label);
  if (itchy || /^(?:medical|medicine|health|emergency|healthcareMedicalConditions|healthcareMedicalItems|clinic)$/i.test(category) ||
      medicalCues.some(cue => cue.test(label))) risks.push('medical');
  if (/^(?:我|本人)?(?:很|好|有点|有些|非常)?(?:冷|热|熱|饿|餓|渴|难受|難受|累|害怕|不适|不適)(?:了)?$/u.test(label)) risks.push('sensation');
  const request = /危险|危險|求助|救命|帮忙|幫忙|帮帮我|幫幫我|请叫|請叫|请帮|請幫|^sos$|^120$|helpme/u.test(label);
  if (request) risks.push('help');
  const intent = /^(?:我|他|她|你)?(?:只)?(?:想要|想|要(?!么)|需要|希望|愿意|願意|渴望)(?!吐)/u.test(label);
  if (intent) risks.push('intent');
  const role = /(?:给|給|递|遞|送|借|还|還|交|畀)(?:给|給)?(?:我|他|她|你|您|佢)/u.test(label);
  if (role) risks.push('role_direction');
  if (category === 'quantity' || /(?:\d+|[零一二两兩三四五六七八九十半]+)(?:杯|颗|粒|片|碗|瓶|毫升|毫克|mg|ml|次|小时)/u.test(label)) risks.push('quantity');
  const needsScene = negated || request || intent || role || risks.includes('quantity') || category === 'grammar' ||
    label.split('、').some(part => grammar.has(part)) || /还[是]|還是|或者|要么|先.+(?:再|然后|然後|后|後)|^第[一二三四五六七八九十\d]+$|^(?:我|他|她|你)是不是|(?:多|更)一点/u.test(label);
  return { label, direction, risks, needsScene, knownGap: localGaps.has(label) };
}

module.exports = { analyzeLabel, compactLabel, stateDirection };
