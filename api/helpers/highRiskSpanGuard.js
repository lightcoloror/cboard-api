'use strict';

const INVISIBLE_FORMAT_CHARS_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g;

function stripInvisibleFormatChars(text) {
  return String(text || '').replace(INVISIBLE_FORMAT_CHARS_RE, '');
}

const NEGATION_PATTERN =
  "唔好|不要|不用|毋須|毋须|沒有|没有|停\\s*止|禁\\s*止|避\\s*免|拒\\s*[绝絕]|停(?=[药藥服]|降[压壓糖脂]|抗凝|止痛|安眠|口服|阿司匹林|拜新同|氯吡格雷|胰[岛島]素|华法林|華法林|二甲双胍|二甲雙胍|氨氯地平|硝苯地平)|[冇沒没別别唔不未無无勿莫忌免非否咪毋]|\\b(?:not|no|don['’]t|never)\\b";
const NEGATION = new RegExp(NEGATION_PATTERN, 'i');
const DANGLING_NEGATION_END_RE = /(?:不是|不可以|不要|不用|不想|不能|不会|不會|没有|沒有|唔系|唔係|唔好|唔想|唔要|唔使|唔驶|唔駛|毋须|毋須|停止|禁止|避免|拒绝|拒絕|[不没沒未无無别別勿莫忌免非否毋唔冇咪])$/;
const PURE_NEGATION_PREFIX_RE = /^(?:不是|不要|不用|不想|不能|不会|不會|不可以|没有|沒有|唔好|唔系|唔係|唔想|唔要|唔使|唔驶|唔駛|毋须|毋須|停止|禁止|避免|拒绝|拒絕|don['’]t|never|not|no|[不没沒别別勿未无無唔冇咪非否毋莫忌免])+$/i;
const DIGIT_OR_CN_NUM_RE = /[\d零〇一二两兩俩倆三四五六七八九十廿百千万萬半]/;

// Polite / idiomatic / lexical expressions that contain negation characters
// (e.g. 唔该, 唔好意思, 冇问题, 没关系, 猫咪) without carrying negation polarity.
const NON_NEGATION_FIXED_TERMS = [
  '唔好意思',
  '不好意思',
  '唔使客气',
  '唔使客氣',
  '唔驶客气',
  '唔駛客氣',
  '不用客气',
  '没有问题',
  '唔该晒',
  '唔該晒',
  '唔该你',
  '唔該你',
  '唔紧要',
  '唔緊要',
  '冇问题',
  '冇問題',
  '冇相干',
  '没问题',
  '没关系',
  '没事儿',
  '没事',
  '不要紧',
  '不碍事',
  '不客气',
  '不用谢',
  '对不起',
  '对唔住',
  '對唔住',
  '尿不湿',
  '无障碍',
  '咪高峰',
  '唔该',
  '唔該',
  '冇事',
  '冇嘢',
  '别针',
  '別針',
  '别人',
  '别的',
  '别处',
  '特别',
  '区别',
  '分别',
  '识别',
  '告别',
  '猫咪',
  '貓咪',
  '咪咪',
  '妈咪',
  '媽咪',
  '咪表',
  '不丹',
  '勿忘我',
  '未来',
  '未成年'
].sort((a, b) => b.length - a.length);

const NON_NEGATION_FIXED_RE = new RegExp(NON_NEGATION_FIXED_TERMS.join('|'), 'g');

const MEDICATION_PATTERN =
  '阿司匹林|布洛芬|对乙酰氨基酚|對乙醯氨基酚|二甲双胍|二甲雙胍|阿莫西林|青霉素|抗生素|维生素|維生素|胰[岛島]素|' +
  '拜新同|络活喜|絡活喜|波立维|波立維|立普妥|倍他乐克|倍他樂克|诺和灵|諾和靈|拜唐苹|拜唐蘋|格华止|格華止|施慧达|施慧達|科素亚|科素亞|安博维|安博維|达美康|達美康|' +
  '氨氯地平|硝苯地平|非洛地平|缬沙坦|纈沙坦|氯沙坦|厄贝沙坦|厄貝沙坦|替米沙坦|奥美沙坦|奧美沙坦|' +
  '培哚普利|依那普利|贝那普利|貝那普利|卡托普利|美托洛尔|美托洛爾|比索洛尔|比索洛爾|普萘洛尔|普萘洛爾|' +
  '华法林|華法林|利伐沙班|达比加群|達比加群|阿哌沙班|氯吡格雷|替格瑞洛|' +
  '阿托伐他汀|瑞舒伐他汀|辛伐他汀|普伐他汀|匹伐他汀|依折麦布|他汀|' +
  '氢氯噻嗪|氫氯噻嗪|呋塞米|螺内酯|螺內酯|吲达帕胺|吲達帕胺|硝酸甘油|单硝酸异山梨酯|地高辛|胺碘酮|' +
  '格列美脲|格列齐特|格列齊特|格列吡嗪|阿卡波糖|西格列汀|利格列汀|达格列净|達格列淨|恩格列净|恩格列淨|瑞格列奈|吡格列酮|司美格鲁肽|利拉鲁肽|' +
  '左旋多巴|多巴丝肼|美多芭|普拉克索|丙戊酸钠|丙戊酸鈉|卡马西平|卡馬西平|左乙拉西坦|加巴喷丁|普瑞巴林|氯硝西泮|艾司唑仑|佐匹克隆|唑吡坦|多奈哌齐|美金刚|奥氮平|喹硫平|舍曲林|' +
  '奥美拉唑|奧美拉唑|雷贝拉唑|雷貝拉唑|泮托拉唑|艾司奥美拉唑|法莫替丁|蒙脱石散|乳果糖|左甲状腺素|优甲乐|優甲樂|甲巯咪唑|别嘌醇|別嘌醇|非布司他|秋水仙碱|秋水仙鹼|' +
  '头孢|頭孢|左氧氟沙星|阿奇霉素|甲硝唑|地塞米松|泼尼松|潑尼松|甲泼尼龙|沙丁胺醇|布地奈德|氯雷他定|西替利嗪|氯化钾|氯化鉀|叶酸|葉酸|' +
  '[^\\s，。、；;！!？?吃服喝食饮飲拿攞买買停加减減用给畀帮幫想看睇要不没沒冇别別唔请請的嘅了咗和同与及在把被是我你他她它这呢那]{1,3}(?:他汀|沙坦|普利|地平|洛尔|洛爾|拉唑|西林|霉素|沙星|列净|列淨|列汀|西泮|司他|单抗|單抗|替尼)|' +
  '速效救心丸|救心丸|降压药|降壓藥|降糖药|降糖藥|降脂药|降脂藥|抗凝药|抗凝藥|抗血小板药|抗血小板藥|强心药|強心藥|护心药|護心藥|心脏病药|心臟病藥|利尿药|利尿藥|利尿剂|利尿劑|' +
  '安眠药|安眠藥|助眠药|助眠藥|镇静药|鎮靜藥|抗癫痫药|抗癲癇藥|抗抑郁药|抗抑鬱藥|帕金森药|帕金森藥|' +
  '止痛药|止痛藥|退烧药|退燒藥|感冒药|感冒藥|消炎药|消炎藥|止咳药|止咳藥|化痰药|化痰藥|平喘药|平喘藥|抗过敏药|抗過敏藥|激素药|激素藥|' +
  '胃药|胃藥|护胃药|護胃藥|止泻药|止瀉藥|泻药|瀉藥|口服药|口服藥|眼药水|眼藥水|滴眼液|中药|中藥|西药|西藥|钙片|鈣片|钾片|鉀片|' +
  '药片|藥片|药丸|藥丸|药物|藥物|胶囊|膠囊|處方|处方|剂量|劑量|服用|注射|停服|停药|停藥|加量|减量|減量|加倍|翻倍|减半|減半|半量|双倍|雙倍|[药藥]';
const MEDICATION = new RegExp(MEDICATION_PATTERN);
const MEDICATION_GLOBAL = new RegExp(MEDICATION_PATTERN, 'g');
const DOSE_MULTIPLIER_RE = /加倍|翻倍|减半|減半|半量|双倍|雙倍/g;
const DOSE_MAINTENANCE_RE = /照常|按原量|原量/g;

const DOSE_UNIT = '(?:毫克|毫[升昇]|微克|克|[μµ]g|mcg|mg|ml|片|粒|顆|颗|滴|錠|锭|單位|单位)';
const UNIT = DOSE_UNIT + '|公斤|千克|厘米|升|杯|次|小[時时]|分鐘|分钟|秒|[點点]|天|日|週|周|個|个|碗|瓶|口|毫[米秒]|度|%';
const NUMBER = '[+-]?(?:\\d+(?:[.,]\\d+)?(?::\\d{2})?|[零〇一二兩两俩倆三四五六七八九十廿百千万萬亿億壹贰貳叁參半]+(?:[點点][零〇一二兩两三四五六七八九]+)?)';

// Protect fixed expressions (like 唔好意思, 唔该, 猫咪) BEFORE replacing 唔好/唔/咪
// so polite or lexical phrases are never mangled into 不要意思 / 不要.
const EQUIVALENTS = {
  唔好意思: '不好意思',
  唔该晒: '请',
  唔該晒: '请',
  唔该你: '请你',
  唔該你: '请你',
  唔该: '请',
  唔該: '请',
  唔使客气: '不用客气',
  唔使客氣: '不用客气',
  唔驶客气: '不用客气',
  唔駛客氣: '不用客气',
  唔使: '不用',
  唔驶: '不用',
  唔駛: '不用',
  唔系: '不是',
  唔係: '不是',
  唔好: '不要',
  没有: '没',
  沒有: '没',
  冇问题: '没问题',
  冇問題: '没问题',
  猫咪: '猫咪',
  貓咪: '猫咪',
  咪咪: '咪咪',
  妈咪: '妈妈',
  媽咪: '妈妈',
  咪表: '咪表',
  咪高峰: '咪高峰',
  别针: '别针',
  別針: '别针',
  别人: '别人',
  别的: '别的',
  别处: '别处',
  特别: '特别',
  区别: '区别',
  分别: '分别',
  识别: '识别',
  告别: '告别',
  而家: '现在',
  依家: '现在',
  家阵: '现在',
  家陣: '现在',
  屋企人: '家人',
  今朝早: '今早',
  今朝: '今早',
  听朝早: '明早',
  聽朝早: '明早',
  听朝: '明早',
  聽朝: '明早',
  寻朝: '昨早',
  尋朝: '昨早',
  琴朝: '昨早',
  朝早: '早上',
  上昼: '上午',
  上晝: '上午',
  晏昼: '下午',
  晏晝: '下午',
  下昼: '下午',
  下晝: '下午',
  今晚黑: '今晚',
  晚黑: '晚上',
  夜晚: '晚上',
  听日: '明天',
  聽日: '明天',
  寻日: '昨天',
  尋日: '昨天',
  琴日: '昨天',
  今日: '今天',
  听晚: '明晚',
  聽晚: '明晚',
  寻晚: '昨晚',
  尋晚: '昨晚',
  琴晚: '昨晚',
  头先: '刚才',
  頭先: '刚才',
  啱啱: '刚才',
  一阵间: '一会儿',
  一陣間: '一会儿',
  等阵间: '一会儿',
  等陣間: '一会儿',
  等阵: '一会儿',
  等陣: '一会儿',
  阵间: '一会儿',
  陣間: '一会儿',
  我哋: '我们',
  我地: '我们',
  你哋: '你们',
  你地: '你们',
  佢哋: '他们',
  佢地: '他们',
  洗手間: '洗手间',
  輪椅: '轮椅',
  冻水: '冷水',
  凍水: '冷水',
  毫克: 'mg',
  毫升: 'ml',
  毫昇: 'ml',
  微克: 'mcg',
  'μg': 'mcg',
  別: '不要',
  别: '不要',
  咪: '不要',
  冇: '没',
  沒: '没',
  唔: '不',
  飲: '喝',
  饮: '喝',
  食: '吃',
  佢: '他',
  嘅: '的',
  藥: '药',
  兩: '两',
  顆: '颗',
  時: '时',
  點: '点',
  昇: '升',
  個: '个',
  錠: '锭',
  攞: '拿',
  畀: '给',
  凍: '冷',
  嘢: '东西',
  幫: '帮',
  會: '会',
  間: '间',
  問: '问',
  題: '题',
  咗: '了'
};

const SURFACE_EQUIVALENTS = new RegExp(
  Object.keys(EQUIVALENTS)
    .sort((a, b) => b.length - a.length)
    .map(key => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|'),
  'g'
);

const SINGLE_NUMERALS = '零一二三四五六七八九';
const NUMBER_ONLY = new RegExp(`^${NUMBER}$`);
const DOSE = new RegExp(NUMBER + DOSE_UNIT);
const QUANTITY = new RegExp(`⟦p\\d+⟧|(${NUMBER})(${UNIT})|[+-]?\\d+(?:[.,]\\d+)?(?::\\d{2})?`, 'g');
const CLAUSE_SPLIT_RE = /[，。!！；;、]+|(?<!\d)[,.]|[,.](?!\d)/;

// Time expressions (canonicalized so dialect synonyms match while distinct times never do)
const TIME_MAP = {
  今天早上: '今早',
  今天早晨: '今早',
  今天清晨: '今早',
  今日早上: '今早',
  明天早上: '明早',
  明天早晨: '明早',
  明天清晨: '明早',
  明日早上: '明早',
  昨天早上: '昨早',
  昨天早晨: '昨早',
  昨天清晨: '昨早',
  昨日早上: '昨早',
  今天晚上: '今晚',
  今日晚上: '今晚',
  明天晚上: '明晚',
  明日晚上: '明晚',
  昨天晚上: '昨晚',
  昨日晚上: '昨晚',
  今天: '今天',
  今日: '今天',
  明天: '明天',
  明日: '明天',
  昨天: '昨天',
  昨日: '昨天',
  后天: '后天',
  後天: '后天',
  后日: '后天',
  後日: '后天',
  前天: '前天',
  前日: '前天',
  今晚: '今晚',
  今夜: '今晚',
  明晚: '明晚',
  明夜: '明晚',
  昨晚: '昨晚',
  昨夜: '昨晚',
  今早: '今早',
  明早: '明早',
  昨早: '昨早',
  早上: '早上',
  早晨: '早上',
  清晨: '早上',
  上午: '上午',
  中午: '中午',
  下午: '下午',
  傍晚: '傍晚',
  晚上: '晚上',
  夜间: '晚上',
  夜里: '晚上',
  半夜: '半夜',
  凌晨: '半夜',
  现在: '现在',
  依家: '现在',
  如今: '现在',
  目前: '现在',
  刚才: '刚才',
  刚刚: '刚才',
  一会儿: '一会儿',
  一会: '一会儿',
  稍后: '一会儿',
  待会: '一会儿',
  待会儿: '一会儿',
  等会: '一会儿',
  等会儿: '一会儿',
  等一下: '一会儿',
  等一会: '一会儿',
  等一会儿: '一会儿',
  过一会: '一会儿',
  过一会儿: '一会儿',
  马上: '马上',
  立刻: '马上',
  立即: '马上',
  以前: '以前',
  之前: '以前',
  以后: '以后',
  之后: '以后',
  饭前: '饭前',
  餐前: '饭前',
  饭后: '饭后',
  餐后: '饭后',
  睡前: '睡前',
  晨起: '晨起',
  每天: '每天',
  每日: '每天',
  每周: '每周',
  每週: '每周',
  每月: '每月'
};

const TIME_PATTERN = new RegExp(
  `(?:星期|礼拜|禮拜|周)[一二三四五六日天]|${Object.keys(TIME_MAP)
    .sort((a, b) => b.length - a.length)
    .join('|')}`,
  'g'
);

// Person / role tokens (canonicalized; ordered sequence protects subject/recipient inversion)
const PERSON_MAP = {
  我们: '我们',
  你们: '你们',
  您们: '你们',
  他们: '他们',
  她们: '他们',
  咱们: '咱们',
  大家: '大家',
  别人: '别人',
  其他人: '别人',
  爸爸: '爸爸',
  阿爸: '爸爸',
  爸比: '爸爸',
  父亲: '爸爸',
  老爸: '爸爸',
  妈妈: '妈妈',
  阿妈: '妈妈',
  阿媽: '妈妈',
  母亲: '妈妈',
  老妈: '妈妈',
  爷爷: '爷爷',
  阿爷: '爷爷',
  阿公: '爷爷',
  奶奶: '奶奶',
  阿嫲: '奶奶',
  阿婆: '奶奶',
  外公: '外公',
  姥爷: '外公',
  外婆: '外婆',
  姥姥: '外婆',
  哥哥: '哥哥',
  阿哥: '哥哥',
  姐姐: '姐姐',
  阿姐: '姐姐',
  弟弟: '弟弟',
  妹妹: '妹妹',
  儿子: '儿子',
  女儿: '女儿',
  丈夫: '丈夫',
  老公: '丈夫',
  老伴: '老伴',
  妻子: '妻子',
  老婆: '妻子',
  医生: '医生',
  醫生: '医生',
  大夫: '医生',
  医师: '医生',
  醫師: '医生',
  护士: '护士',
  護士: '护士',
  护工: '护工',
  護工: '护工',
  陪护: '护工',
  保姆: '保姆',
  看护: '看护',
  阿姨: '阿姨',
  叔叔: '叔叔',
  阿叔: '叔叔',
  伯伯: '伯伯',
  阿伯: '伯伯',
  老师: '老师',
  朋友: '朋友',
  家人: '家人',
  屋企人: '家人',
  您: '你',
  你: '你',
  我: '我',
  他: '他',
  她: '她'
};

const PERSON_PATTERN = new RegExp(
  `⟦p\\d+⟧|${Object.keys(PERSON_MAP)
    .sort((a, b) => b.length - a.length)
    .join('|')}`,
  'g'
);

// Direction, body-side laterality, care-posture, thermal, cover, and switch polarity guards
const POLARITY_RULES = [
  {
    // Non-polarity compounds that must be consumed before thermal/laterality checks
    kind: null,
    pattern: '左右|冷静|冷靜|热心|熱心|热闹|熱鬧'
  },
  {
    kind: 'switch:on',
    pattern:
      '开大|開大|打开|打開|开启|開啟|拉开|拉開|开着|開著|[开開](?:空调|空調|冷气|冷氣|暖气|暖氣|电扇|電扇|风扇|風扇|灯|燈|顶灯|頂燈|窗|门|門|电视|電視)'
  },
  {
    kind: 'switch:off',
    pattern:
      '熄了|熄咗|熄掉|熄灭|熄滅|关掉|關掉|关闭|關閉|关上|關上|关小|關小|拉上|拉合|拉拢|拉攏|[关關](?:空调|空調|冷气|冷氣|暖气|暖氣|电扇|電扇|风扇|風扇|灯|燈|顶灯|頂燈|窗|门|門|电视|電視)'
  },
  {
    // Air-conditioner noun (Cantonese 冷气) after switch phrases so it does not trigger temp:cold
    kind: null,
    pattern: '冷气|冷氣'
  },
  {
    kind: 'side:left',
    pattern:
      '左(?:边|邊|侧|側|手|脚|腳|腿|臂|肩|眼|耳|脸|臉|半边|半邊|面)|(?:向|往|朝)左'
  },
  {
    kind: 'side:right',
    pattern:
      '右(?:边|邊|侧|側|手|脚|腳|腿|臂|肩|眼|耳|脸|臉|半边|半邊|面)|(?:向|往|朝)右'
  },
  {
    kind: 'dir:up',
    pattern:
      '摇高|搖高|调高|調高|垫高|墊高|抬高|升高|拉起来|拉起來|竖起来|豎起來|立起来|立起來|升起来|升起來|撑起来|撐起來'
  },
  {
    kind: 'dir:down',
    pattern:
      '放平|摇平|搖平|摇低|搖低|调低|調低|放低|降低|放下去|放下来|放下來|撤掉|拿掉|抽掉|收起来|收起來'
  },
  {
    kind: 'cover:on',
    pattern: '盖被子|蓋被子|盖上被子|蓋上被子|加被子|盖好被子|蓋好被子'
  },
  {
    kind: 'cover:off',
    pattern: '掀被子|掀开被子|掀開被子|踢被子|拿掉被子|撤掉被子'
  },
  {
    kind: 'temp:warm',
    pattern:
      '暖水|温水|溫水|温开水|溫開水|热水|熱水|开水|開水|烫水|燙水|温茶|溫茶|热茶|熱茶|热汤|熱湯|热饭|熱飯|暖和|温热|溫熱|太烫|太燙|很烫|很燙|好烫|好燙|(?:很|好|太|有点|有點|有点儿|有點兒|挺|蛮|蠻|非常|特别|特別|脚|腳|手|身子|身上|屋[里裡裏]|房[间間]|病房)[热熱]'
  },
  {
    kind: 'temp:cold',
    pattern:
      '冻水|凍水|冷水|冰水|凉水|涼水|冷茶|冰茶|(?:很|好|太|有点|有點|有点儿|有點兒|挺|蛮|蠻|非常|特别|特別|脚|腳|手|身子|身上|屋[里裡裏]|房[间間]|病房)[冷凉涼冻凍]'
  }
];

const POLARITY_GLOBAL_RE = new RegExp(
  POLARITY_RULES.map(rule => `(${rule.pattern})`).join('|'),
  'g'
);

const OPPOSITE_POLARITY = Object.freeze({
  'side:left': 'side:right',
  'side:right': 'side:left',
  'dir:up': 'dir:down',
  'dir:down': 'dir:up',
  'temp:warm': 'temp:cold',
  'temp:cold': 'temp:warm',
  'switch:on': 'switch:off',
  'switch:off': 'switch:on',
  'cover:on': 'cover:off',
  'cover:off': 'cover:on'
});

const POTENTIAL_VERB_EXCLUDE_RE = /^[我你他她它就也都还又再很太好真老总并而却但只才先正刚更最已曾仍尚这那]$/;
const POTENTIAL_COMPLEMENT_RE = /^(?:起来|起來|下去|下来|下來|过来|過來|过去|過去|出来|出來|进去|進去|得了|不了|得|了|上|下|起|动|動|住|清|到|着|著|出|进|進|过|過|完|成|开|開|稳|穩|来|來|去)/;
const LEFT_ADVERB_TAIL_RE = /(?:都|也|还|已经|一直|暂时|目前|完全|根本|并|挺|很|真|有点|有点儿|一点|先|再)+$/;
const LEFT_BILATERAL_BODY_RE = /(?:两只|兩隻|双|雙|两边|兩邊|两侧|兩側|全身|浑身|渾身|全都|全部|所有)(手|脚|腳|腿|臂|肩|眼|耳|脸|臉)?$/;
const LEFT_LATERAL_BODY_RE = /(左|右)(?:边|邊|侧|側|面|半边|半邊)?(手|脚|腳|腿|臂|肩|眼|耳|脸|臉|嘴角|身子)?$/;
const LEFT_BODY_PART_RE = /(胸口|心口|肚子|喉咙|嗓子|脖子|嘴角|身子|后背|背脊|膝盖|胳膊|头|脑|眼|耳|鼻|嘴|口|颈|肩|胸|心|背|腰|腹|肚|胃|手|臂|腿|脚|足)$/;
const STATIVE_BOUNDARY_HEAD_RE = /^(痛|痒|麻|闷|晕|胀|酸|冷|热|饿|渴|累|困|喘|呛|吐|咳)(?=(?:左|右|两只|双手|两边|全身|我|你|他|她|这|那|是|但|可|而且|并且|胸|头|心|手|脚|腿|肚|胃|背|腰))/;

const BODY_PART_CANONICAL = Object.freeze({
  脚: '脚',
  腳: '脚',
  足: '脚',
  脸: '脸',
  臉: '脸',
  胸口: '胸',
  心口: '心',
  肚子: '肚',
  后背: '背',
  背脊: '背',
  胳膊: '臂'
});

function foldNumberAndUnitWhitespace(text) {
  return String(text || '')
    // Fold spaces around decimal dots and time colons between digits (e.g. "38 .5" -> "38.5", "10 : 00" -> "10:00")
    .replace(/(\d)\s*([.:])\s*(\d)/g, '$1$2$3')
    // Fold spaces inside multi-character Chinese units (e.g. "毫 克" -> "毫克", "小 时" -> "小时")
    .replace(/([毫微])\s+([克升昇米秒])/g, '$1$2')
    .replace(/([单單])\s+(位)/g, '$1$2')
    .replace(/(小)\s+([时時])/g, '$1$2')
    .replace(/(分)\s+([钟鐘])/g, '$1$2')
    .replace(/(公)\s+(斤)/g, '$1$2')
    .replace(/(千)\s+(克)/g, '$1$2')
    .replace(/(厘)\s+(米)/g, '$1$2')
    // Fold spaces between digits and split ASCII units (e.g. "2.5 m g" -> "2.5mg")
    .replace(/(\d)\s*([mμµ])\s+(g|l|cg)\b/g, '$1$2$3')
    // Fold spaces between Arabic/Chinese numbers and immediately following units (e.g. "2.5 毫克", "两 度")
    .replace(
      /(\d|[零〇一二兩两俩倆三四五六七八九十廿百千万萬半])\s+(?=(?:毫[克升昇米秒]|微克|克|[μµ]g|mcg|mg|ml|片|粒|顆|颗|滴|錠|锭|單位|单位|公斤|千克|厘米|升|杯|次|小[時时]|分鐘|分钟|秒|[點点]|天|日|週|周|個|个|碗|瓶|口|度|%))/g,
      '$1'
    );
}

function parseChineseInteger(raw) {
  if (!raw) return null;
  if (raw === '半') return '0.5';
  const map = { 零: 0, 〇: 0, 一: 1, 壹: 1, 二: 2, 贰: 2, 貳: 2, 两: 2, 兩: 2, 俩: 2, 倆: 2, 三: 3, 叁: 3, 參: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const units = { 十: 10, 廿: 20, 百: 100, 千: 1000, 万: 10000, 萬: 10000 };
  if (raw.length === 1) {
    if (Object.prototype.hasOwnProperty.call(map, raw)) return String(map[raw]);
    if (raw === '十') return '10';
    if (raw === '廿') return '20';
    return null;
  }
  if (!/^[零〇一壹二贰貳两兩俩倆三叁參四五六七八九十廿百千万萬]+$/.test(raw)) {
    return null;
  }
  let total = 0;
  let section = 0;
  let current = 0;
  let hasDigit = false;
  for (const ch of raw) {
    if (Object.prototype.hasOwnProperty.call(map, ch)) {
      current = map[ch];
      hasDigit = true;
    } else if (ch === '廿') {
      section += 20;
      current = 0;
      hasDigit = false;
    } else if (ch === '万' || ch === '萬') {
      section = (section + current) * 10000;
      total += section;
      section = 0;
      current = 0;
      hasDigit = false;
    } else if (Object.prototype.hasOwnProperty.call(units, ch)) {
      const unitVal = units[ch];
      section += (hasDigit ? current : 1) * unitVal;
      current = 0;
      hasDigit = false;
    }
  }
  return String(total + section + current);
}

function canonicalQuantity(amount, unit) {
  const digit = SINGLE_NUMERALS.indexOf(amount);
  const parsed = digit >= 0 ? String(digit) : parseChineseInteger(amount);
  const value = parsed !== null ? parsed : amount;
  return value + unit;
}

function normalizeSpans(text) {
  const folded = foldNumberAndUnitWhitespace(
    stripInvisibleFormatChars(text)
      .normalize('NFKC')
      .toLowerCase()
      .replace(/^\s*(?:我的意思是|我想表达的是)\s*[:：]/, '')
  );
  return folded.replace(SURFACE_EQUIVALENTS, match => EQUIVALENTS[match] || match);
}

function stripNonNegationFixedTerms(text) {
  return String(text || '').replace(NON_NEGATION_FIXED_RE, ' ');
}

function hasNegationSpan(text) {
  return NEGATION.test(
    stripNonNegationFixedTerms(stripInvisibleFormatChars(text).normalize('NFKC'))
  );
}

function canonicalNegationToken(token) {
  const normalized = String(token || '').replace(/\s+/g, '').toLowerCase();
  if (/^(?:不要|唔好|别|別|咪|勿|莫)$/.test(normalized)) return '不要';
  if (/^(?:不用|唔使|唔驶|唔駛|毋须|毋須|免)$/.test(normalized)) return '不用';
  if (/^(?:没有|沒有|没|沒|冇|未)$/.test(normalized)) return '没';
  if (/^(?:不|唔|非|否)$/.test(normalized)) return '不';
  if (/^(?:停止|停)$/.test(normalized)) return '停';
  if (/^(?:禁止|忌)$/.test(normalized)) return '禁';
  if (normalized === '拒絕') return '拒绝';
  if (normalized === '無') return '无';
  return normalized;
}

function canonicalizeBodyPart(part) {
  if (!part) return '';
  return BODY_PART_CANONICAL[part] || part;
}

function extractNegationLeftAnchor(leftSegment) {
  const stripped = String(leftSegment || '')
    .replace(/\s+/g, '')
    .replace(LEFT_ADVERB_TAIL_RE, '');
  if (!stripped) return '';

  const bilateralMatch = stripped.match(LEFT_BILATERAL_BODY_RE);
  if (bilateralMatch) {
    return `all:${canonicalizeBodyPart(bilateralMatch[1] || '')}`;
  }
  const lateralMatch = stripped.match(LEFT_LATERAL_BODY_RE);
  if (lateralMatch) {
    return `${lateralMatch[1]}:${canonicalizeBodyPart(lateralMatch[2] || '')}`;
  }
  const bodyMatch = stripped.match(LEFT_BODY_PART_RE);
  if (bodyMatch) {
    return canonicalizeBodyPart(bodyMatch[1]);
  }
  return '';
}

function extractNegationRightHead(rightSegment) {
  let cleaned = String(rightSegment || '')
    .replace(/\s+/g, '')
    .replace(PERSON_PATTERN, token =>
      token.startsWith('⟦') ? token : PERSON_MAP[token] || token
    )
    .replace(/疼/g, '痛')
    .replace(/睇/g, '看')
    .replace(/[講讲]/g, '说')
    .replace(/瞓/g, '睡')
    .replace(/斟/g, '倒')
    .replace(/暖水/g, '温水')
    .replace(/冻水/g, '冷水')
    .replace(/^郁(?=$|[啦呀啊呢吧吗嘛哦喔了])/, '动');
  if (!cleaned) return '';

  const trimmedParticles = cleaned.replace(/(?:啦|呀|啊|呢|吧|吗|嘛|哦|喔|了)+$/, '');
  if (trimmedParticles) {
    cleaned = trimmedParticles;
  }

  const asciiWord = cleaned.match(/^[a-z]+/);
  if (asciiWord) {
    return asciiWord[0];
  }

  const stativeMatch = cleaned.match(STATIVE_BOUNDARY_HEAD_RE);
  if (stativeMatch) {
    return stativeMatch[1];
  }

  return Array.from(cleaned).slice(0, 2).join('');
}

function extractNegationDetails(clause) {
  const quantityNormalized = String(clause || '').replace(QUANTITY, (span, amount, unit) => {
    if (span.startsWith('⟦')) return span;
    return unit ? canonicalQuantity(amount, unit) : span;
  });
  const masked = stripNonNegationFixedTerms(quantityNormalized);
  const regex = new RegExp(NEGATION_PATTERN, 'gi');
  const tokens = [];
  const spans = [];
  let match;
  while ((match = regex.exec(masked)) !== null) {
    const raw = match[0].replace(/\s+/g, '');
    tokens.push(raw);
    spans.push({
      token: canonicalNegationToken(raw),
      start: match.index,
      end: match.index + match[0].length
    });
  }

  const details = [];
  const bindings = [];
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    const prevEnd = i > 0 ? spans[i - 1].end : 0;
    const nextStart = i + 1 < spans.length ? spans[i + 1].start : masked.length;
    const leftRaw = masked.slice(prevEnd, span.start);
    const rightRaw = masked.slice(span.end, nextStart);

    let potentialVerb = '';
    if (span.token === '不') {
      const leftCompact = leftRaw.replace(/\s+/g, '');
      const rightCompact = rightRaw.replace(/\s+/g, '');
      const prevChar = leftCompact ? leftCompact.slice(-1) : '';
      const compMatch = rightCompact.match(POTENTIAL_COMPLEMENT_RE);
      if (
        prevChar &&
        /[\u4e00-\u9fff]/.test(prevChar) &&
        !POTENTIAL_VERB_EXCLUDE_RE.test(prevChar) &&
        compMatch
      ) {
        potentialVerb = `${prevChar}+${compMatch[0][0]}`;
      }
    }

    const leftAnchor = extractNegationLeftAnchor(leftRaw);
    const rightHead = extractNegationRightHead(rightRaw);
    const binding = `${span.token}|${potentialVerb}|${leftAnchor}|${rightHead}`;
    details.push({
      type: span.token,
      potentialVerb,
      leftAnchor,
      rightHead,
      binding
    });
    bindings.push(binding);
  }

  let multiSignature = '';
  if (spans.length >= 2) {
    const parts = [spans[0].token];
    for (let i = 1; i < spans.length; i += 1) {
      const gap = masked
        .slice(spans[i - 1].end, spans[i].start)
        .replace(/\s+/g, '');
      parts.push(`[${gap}]${spans[i].token}`);
    }
    multiSignature = parts.join('');
  }
  return { tokens, details, bindings, multiSignature };
}

function extractMedicationTerms(compact) {
  const matches = compact.match(MEDICATION_GLOBAL) || [];
  const normalized = matches.map(term =>
    term
      .replace(/藥/g, '药')
      .replace(/劑/g, '剂')
      .replace(/處/g, '处')
      .replace(/減/g, '减')
      .replace(/島/g, '岛')
      .replace(/維/g, '维')
      .replace(/雙/g, '双')
      .replace(/對/g, '对')
      .replace(/醯/g, '酰')
      .replace(/華/g, '华')
      .replace(/達/g, '达')
      .replace(/氫/g, '氢')
      .replace(/內/g, '内')
      .replace(/鈉/g, '钠')
      .replace(/馬/g, '马')
      .replace(/優/g, '优')
      .replace(/別/g, '别')
      .replace(/鹼/g, '碱')
      .replace(/頭/g, '头')
      .replace(/潑/g, '泼')
      .replace(/鉀/g, '钾')
      .replace(/葉/g, '叶')
      .replace(/爾/g, '尔')
      .replace(/淨/g, '净')
      .replace(/單/g, '单')
      .replace(/強/g, '强')
      .replace(/護/g, '护')
      .replace(/臟/g, '脏')
      .replace(/鎮/g, '镇')
      .replace(/靜/g, '静')
      .replace(/癲/g, '癫')
      .replace(/癇/g, '痫')
      .replace(/鬱/g, '郁')
      .replace(/過/g, '过')
      .replace(/瀉/g, '泻')
      .replace(/鈣/g, '钙')
      .replace(/纈/g, '缬')
      .replace(/貝/g, '贝')
      .replace(/奧/g, '奥')
      .replace(/齊/g, '齐')
      .replace(/絡/g, '络')
      .replace(/樂/g, '乐')
      .replace(/靈/g, '灵')
      .replace(/蘋/g, '苹')
      .replace(/亞/g, '亚')
  );
  if (normalized.length > 0) {
    const maintenance = compact.match(DOSE_MAINTENANCE_RE) || [];
    if (maintenance.length > 0) {
      normalized.push(...maintenance);
    }
  }
  return normalized;
}

function extractTimeTokens(compact) {
  const matches = compact.match(TIME_PATTERN) || [];
  return matches.map(token => {
    if (/^(?:星期|礼拜|禮拜|周)/.test(token)) {
      const day = token.slice(-1).replace('天', '日');
      return `周${day}`;
    }
    return TIME_MAP[token] || token;
  });
}

function extractPersonTokens(compact) {
  const masked = stripNonNegationFixedTerms(compact);
  const matches = masked.match(PERSON_PATTERN) || [];
  return matches.map(token => (token.startsWith('⟦') ? token : PERSON_MAP[token] || token));
}

function extractPolarityTokens(compact) {
  const tokens = [];
  POLARITY_GLOBAL_RE.lastIndex = 0;
  let match;
  while ((match = POLARITY_GLOBAL_RE.exec(compact)) !== null) {
    for (let i = 0; i < POLARITY_RULES.length; i += 1) {
      if (match[i + 1] !== undefined) {
        if (POLARITY_RULES[i].kind) {
          tokens.push(POLARITY_RULES[i].kind);
        }
        break;
      }
    }
  }
  return tokens;
}

function preservesClarificationPolarities(sourcePolarities, candidatePolarities) {
  if (!sourcePolarities.length) return true;
  const srcCounts = countMap(sourcePolarities);
  const candCounts = countMap(candidatePolarities);
  for (const [token, count] of srcCounts.entries()) {
    if ((candCounts.get(token) || 0) < count) return false;
    const opposite = OPPOSITE_POLARITY[token];
    if (opposite && (candCounts.get(opposite) || 0) > (srcCounts.get(opposite) || 0)) {
      return false;
    }
  }
  return true;
}

function extractQuantityBindings(canonicalClause) {
  const bindings = [];
  const regex = new RegExp(`⟦p\\d+⟧|(${NUMBER})(${UNIT})([\\u4e00-\\u9fff]{0,2})`, 'g');
  let match;
  while ((match = regex.exec(canonicalClause)) !== null) {
    if (match[0].startsWith('⟦')) continue;
    const qty = canonicalQuantity(match[1], match[2]);
    const rawTarget = (match[3] || '').replace(/^[的和与及再就又把被给]/, '');
    bindings.push(rawTarget ? `${qty}:${rawTarget[0]}` : qty);
  }
  return bindings;
}

function extractHighRiskSpans(text) {
  const normalized = normalizeSpans(text);
  const clauses = normalized.split(CLAUSE_SPLIT_RE).filter(Boolean);
  const canonicalClauses = [];
  const negations = [];
  const clauseNegationCounts = [];
  const clauseNegationSignatures = [];
  const multiNegationSignatures = [];
  const negationDetails = [];
  const negationBindings = [];
  const medication = [];
  const medicationTerms = [];
  const quantities = [];
  const quantityScopes = [];
  const clauseQuantityBindings = [];
  const times = [];
  const persons = [];
  const polarities = [];

  for (const clause of clauses) {
    const scopesBefore = quantities.length;
    const compact = clause.replace(/\s+/g, '');
    const canonical = compact.replace(QUANTITY, (span, amount, unit) => {
      if (span.startsWith('⟦')) return span;
      const value = unit ? canonicalQuantity(amount, unit) : span;
      quantities.push(value);
      return value;
    });
    canonicalClauses.push(canonical);

    const doseMultipliers = compact.match(DOSE_MULTIPLIER_RE) || [];
    if (doseMultipliers.length > 0) {
      quantities.push(
        ...doseMultipliers.map(item => item.replace(/減/g, '减').replace(/雙/g, '双'))
      );
    }

    if (quantities.length === scopesBefore && NUMBER_ONLY.test(compact)) {
      quantities.push(compact);
    }
    if (quantities.length > scopesBefore) {
      quantityScopes.push(canonical);
    }
    const clauseQuantitiesCount = quantities.length - scopesBefore;
    if (clauseQuantitiesCount >= 2) {
      clauseQuantityBindings.push(...extractQuantityBindings(canonical));
    }

    const {
      tokens: clauseNegs,
      details: clauseNegDetails,
      bindings: clauseNegBindings,
      multiSignature
    } = extractNegationDetails(clause);
    clauseNegationCounts.push(clauseNegs.length);
    clauseNegationSignatures.push(multiSignature);
    if (multiSignature) multiNegationSignatures.push(multiSignature);
    if (clauseNegDetails.length > 0) negationDetails.push(...clauseNegDetails);
    if (clauseNegBindings.length > 0) negationBindings.push(...clauseNegBindings);
    if (clauseNegs.length > 0) negations.push(canonical);

    const clauseMeds = extractMedicationTerms(compact);
    if (clauseMeds.length > 0) medicationTerms.push(...clauseMeds);
    if (MEDICATION.test(compact) || DOSE.test(compact)) medication.push(canonical);

    times.push(...extractTimeTokens(compact));
    persons.push(...extractPersonTokens(compact));
    polarities.push(...extractPolarityTokens(compact));
  }

  return {
    canonicalClauses,
    negations,
    clauseNegationCounts,
    clauseNegationSignatures,
    multiNegationSignatures,
    negationDetails,
    negationBindings,
    medication,
    medicationTerms,
    quantities,
    quantityScopes,
    clauseQuantityBindings,
    times,
    persons,
    polarities
  };
}

function arraysEqual(left, right) {
  return (
    left.length === right.length &&
    left.every((item, index) => item === right[index])
  );
}

function isSafeClauseRefinement(source, candidate) {
  if (!arraysEqual(source.quantities, candidate.quantities)) return false;
  if (!arraysEqual(source.times, candidate.times)) return false;
  if (!arraysEqual(source.persons, candidate.persons)) return false;
  if (candidate.canonicalClauses.length <= source.canonicalClauses.length) {
    return false;
  }

  // Every source clause must equal a contiguous concatenation of 1+ candidate
  // clauses in exact order, and no split boundary may leave a dangling negation
  // marker separated from its predicate (e.g. "不要，吃药").
  let candIdx = 0;
  for (const srcClause of source.canonicalClauses) {
    let combined = '';
    const parts = [];
    while (candIdx < candidate.canonicalClauses.length && combined.length < srcClause.length) {
      const part = candidate.canonicalClauses[candIdx];
      combined += part;
      parts.push(part);
      candIdx += 1;
    }
    if (combined !== srcClause) return false;
    if (parts.length > 1) {
      for (let i = 0; i < parts.length - 1; i += 1) {
        const maskedPart = stripNonNegationFixedTerms(parts[i]).trim();
        if (DANGLING_NEGATION_END_RE.test(maskedPart)) return false;
      }
    }
  }
  return candIdx === candidate.canonicalClauses.length;
}

function countMap(items) {
  const counts = new Map();
  for (const item of items) {
    counts.set(item, (counts.get(item) || 0) + 1);
  }
  return counts;
}

function preservesClarificationPersons(sourcePersons, candidatePersons) {
  const srcCounts = countMap(sourcePersons);
  const candCounts = countMap(candidatePersons);
  for (const [person, count] of srcCounts.entries()) {
    if ((candCounts.get(person) || 0) < count) return false;
  }
  for (const [person, count] of candCounts.entries()) {
    const srcCount = srcCounts.get(person) || 0;
    if (count > srcCount) {
      // Allow adding speaker '我' only in directional templates like "妈妈给水" -> "我给妈妈水"
      if (person !== '我' || srcCount > 0 || count > 1) return false;
    }
  }
  return true;
}

function preservesOmniSummaryPersons(sourcePersons, candidatePersons) {
  // Telegraphic audio summaries may omit implicit first-person '我' (e.g.
  // "麻烦帮我叫一下医生" -> "请叫医生"), but must never substitute people,
  // drop named/third-party roles, or invert relative role order.
  if (arraysEqual(sourcePersons, candidatePersons)) return true;
  const nonSelfSource = sourcePersons.filter(person => person !== '我');
  const nonSelfCandidate = candidatePersons.filter(person => person !== '我');
  if (!arraysEqual(nonSelfSource, nonSelfCandidate)) return false;
  // Also verify candidatePersons is an ordered subsequence of sourcePersons
  let srcIdx = 0;
  for (const person of candidatePersons) {
    while (srcIdx < sourcePersons.length && sourcePersons[srcIdx] !== person) {
      srcIdx += 1;
    }
    if (srcIdx >= sourcePersons.length) return false;
    srcIdx += 1;
  }
  return true;
}

function canSafelyMergeOverlappingPrefix(prefix, nextLabel) {
  const cleanPrefix = stripInvisibleFormatChars(prefix);
  const cleanNext = stripInvisibleFormatChars(nextLabel);
  if (!cleanPrefix || !cleanNext || !cleanNext.startsWith(cleanPrefix)) return false;
  const normalizedPrefix = cleanPrefix.normalize('NFKC').trim();
  // Never collapse pure negation prefixes (e.g. ["不", "不痛"], ["不是", "不是不痛"],
  // ["不要", "不要喝水"]) so double/triple negation is never silently destroyed.
  if (PURE_NEGATION_PREFIX_RE.test(normalizedPrefix)) {
    return false;
  }
  // Never merge when negation polarity in prefix disappears in nextLabel
  // (e.g. ["不", "不好意思"] or ["没", "没关系"]).
  if (hasNegationSpan(cleanPrefix) && !hasNegationSpan(cleanNext)) {
    return false;
  }
  const prefixSpans = extractHighRiskSpans(cleanPrefix);
  const nextSpans = extractHighRiskSpans(cleanNext);
  if (
    prefixSpans.quantities.length > 0 &&
    !prefixSpans.quantities.every((q, idx) => nextSpans.quantities[idx] === q)
  ) {
    return false;
  }
  if (
    DIGIT_OR_CN_NUM_RE.test(cleanPrefix.slice(-1)) &&
    DIGIT_OR_CN_NUM_RE.test(cleanNext.slice(cleanPrefix.length, cleanPrefix.length + 1))
  ) {
    return false;
  }
  return true;
}

function dedupeOverlappingLabelPrefixes(labels) {
  if (!Array.isArray(labels) || labels.length <= 1) {
    return Array.isArray(labels) ? labels.slice() : [];
  }
  const merged = [];
  for (const rawLabel of labels) {
    const label = String(rawLabel || '').trim();
    if (!label) continue;
    let matchedStart = -1;
    for (let start = 0; start < merged.length; start += 1) {
      const prefix = merged.slice(start).join('');
      const spanCount = merged.length - start;
      const isStrictPrefix =
        label.length > prefix.length && label.startsWith(prefix);
      const isMultiCardExact = spanCount >= 2 && label === prefix;
      if (!isStrictPrefix && !isMultiCardExact) continue;
      if (canSafelyMergeOverlappingPrefix(prefix, label)) {
        matchedStart = start;
        break;
      }
    }
    if (matchedStart >= 0) {
      merged.splice(matchedStart);
    }
    merged.push(label);
  }
  return merged;
}

function collapseAdjacentStutterSource(sourceText, candidateText) {
  const srcRaw = String(sourceText || '').trim();
  if (!srcRaw) return null;

  // 1) Space-separated tokens (e.g. "我 想 我想上厕所" or "我想 我想上厕所")
  if (/\s/.test(srcRaw)) {
    const tokens = srcRaw.split(/\s+/).filter(Boolean);
    const deduped = dedupeOverlappingLabelPrefixes(tokens);
    const joined = deduped.join('');
    if (joined && joined !== tokens.join('')) {
      return joined;
    }
  }

  // 2) Contiguous string without spaces (e.g. "我想我想上厕所" -> "我想上厕所")
  const compactSource = normalizeSpans(srcRaw).replace(/[\s，。!！；;、,.?？]+/g, '');
  const compactCandidate = normalizeSpans(candidateText).replace(
    /[\s，。!！；;、,.?？]+/g,
    ''
  );
  if (
    !compactSource ||
    !compactCandidate ||
    compactCandidate.length >= compactSource.length
  ) {
    return null;
  }

  const diffLen = compactSource.length - compactCandidate.length;
  for (let i = 0; i + diffLen * 2 < compactSource.length; i += 1) {
    const prefix = compactSource.slice(i, i + diffLen);
    if (compactSource.slice(i + diffLen, i + diffLen * 2) !== prefix) {
      continue;
    }
    const candidateTail = compactSource.slice(i + diffLen);
    if (candidateTail.length <= prefix.length) continue;
    const collapsed =
      compactSource.slice(0, i) + compactSource.slice(i + diffLen);
    if (collapsed !== compactCandidate) continue;
    if (
      PURE_NEGATION_PREFIX_RE.test(prefix) ||
      (i > 0 && DANGLING_NEGATION_END_RE.test(compactSource.slice(0, i)))
    ) {
      continue;
    }
    const prefixSpans = extractHighRiskSpans(prefix);
    if (
      prefixSpans.quantities.length > 0 ||
      prefixSpans.medication.length > 0 ||
      prefixSpans.times.length > 0
    ) {
      continue;
    }
    if (!canSafelyMergeOverlappingPrefix(prefix, candidateTail)) continue;
    return collapsed;
  }
  return null;
}

function guardHighRiskSpansCore(sourceText, candidateText, options = {}) {
  const mode = options && options.mode ? options.mode : 'strict';
  const source = extractHighRiskSpans(sourceText);
  const candidate = extractHighRiskSpans(candidateText);
  const violations = [];

  if (mode === 'clarification') {
    const srcNegTotal = source.clauseNegationCounts.reduce((a, b) => a + b, 0);
    const candNegTotal = candidate.clauseNegationCounts.reduce((a, b) => a + b, 0);
    const clarificationNegMismatch =
      srcNegTotal !== candNegTotal ||
      source.negationDetails.length !== candidate.negationDetails.length ||
      source.negationDetails.some((srcDetail, idx) => {
        const candDetail = candidate.negationDetails[idx];
        return (
          !candDetail ||
          srcDetail.type !== candDetail.type ||
          srcDetail.potentialVerb !== candDetail.potentialVerb ||
          srcDetail.leftAnchor !== candDetail.leftAnchor
        );
      });
    if (clarificationNegMismatch) {
      violations.push('NEGATION_SCOPE_CHANGED');
    }
    if (!arraysEqual(source.medicationTerms, candidate.medicationTerms)) {
      violations.push('MEDICATION_SPAN_CHANGED');
    }
    if (!arraysEqual(source.quantities, candidate.quantities)) {
      violations.push('QUANTITY_OR_UNIT_CHANGED');
    }
    if (!arraysEqual(source.times, candidate.times)) {
      violations.push('TIME_SPAN_CHANGED');
    }
    if (!preservesClarificationPersons(source.persons, candidate.persons)) {
      violations.push('PERSON_ROLE_CHANGED');
    }
    if (!preservesClarificationPolarities(source.polarities, candidate.polarities)) {
      violations.push('DIRECTION_OR_POLARITY_CHANGED');
    }
  } else if (mode === 'dialect') {
    const sameClauseShape =
      source.clauseNegationCounts.length === candidate.clauseNegationCounts.length;
    const negBindingsMatch = arraysEqual(
      source.negationBindings,
      candidate.negationBindings
    );
    const negMatches =
      negBindingsMatch &&
      (sameClauseShape
        ? arraysEqual(source.clauseNegationCounts, candidate.clauseNegationCounts) &&
          arraysEqual(source.clauseNegationSignatures, candidate.clauseNegationSignatures)
        : source.clauseNegationCounts.reduce((a, b) => a + b, 0) ===
            candidate.clauseNegationCounts.reduce((a, b) => a + b, 0) &&
          arraysEqual(source.multiNegationSignatures, candidate.multiNegationSignatures));
    if (!negMatches) {
      violations.push('NEGATION_SCOPE_CHANGED');
    }
    if (!arraysEqual(source.medicationTerms, candidate.medicationTerms)) {
      violations.push('MEDICATION_SPAN_CHANGED');
    }
    if (
      !arraysEqual(source.quantities, candidate.quantities) ||
      !arraysEqual(source.clauseQuantityBindings, candidate.clauseQuantityBindings)
    ) {
      violations.push('QUANTITY_OR_UNIT_CHANGED');
    }
    if (!arraysEqual(source.times, candidate.times)) {
      violations.push('TIME_SPAN_CHANGED');
    }
    if (!arraysEqual(source.persons, candidate.persons)) {
      violations.push('PERSON_ROLE_CHANGED');
    }
    if (!arraysEqual(source.polarities, candidate.polarities)) {
      violations.push('DIRECTION_OR_POLARITY_CHANGED');
    }
  } else {
    const safeCommaRefinement = isSafeClauseRefinement(source, candidate);
    if (!safeCommaRefinement) {
      for (const [key, code] of [
        ['negations', 'NEGATION_SCOPE_CHANGED'],
        ['medication', 'MEDICATION_SPAN_CHANGED'],
        ['quantityScopes', 'QUANTITY_OR_UNIT_CHANGED']
      ]) {
        if (!arraysEqual(source[key], candidate[key])) {
          violations.push(code);
        }
      }
    }
    if (
      !arraysEqual(source.negationBindings, candidate.negationBindings) &&
      !violations.includes('NEGATION_SCOPE_CHANGED')
    ) {
      violations.push('NEGATION_SCOPE_CHANGED');
    }
    if (!arraysEqual(source.times, candidate.times)) {
      violations.push('TIME_SPAN_CHANGED');
    }
    const personOk =
      mode === 'omni'
        ? preservesOmniSummaryPersons(source.persons, candidate.persons)
        : arraysEqual(source.persons, candidate.persons);
    if (!personOk) {
      violations.push('PERSON_ROLE_CHANGED');
    }
    if (!arraysEqual(source.polarities, candidate.polarities)) {
      violations.push('DIRECTION_OR_POLARITY_CHANGED');
    }
  }

  return violations.length
    ? { passed: false, guardStatus: 'blocked_reverted', violations, safeText: sourceText }
    : { passed: true, guardStatus: 'passed', violations, safeText: candidateText };
}

function guardHighRiskSpans(sourceText, candidateText, options = {}) {
  const mode = options && options.mode ? options.mode : 'strict';
  const primary = guardHighRiskSpansCore(sourceText, candidateText, options);
  if (primary.passed) return primary;

  if (mode === 'strict') {
    if (Array.isArray(options.sourceLabels) && options.sourceLabels.length > 1) {
      const dedupedLabels = dedupeOverlappingLabelPrefixes(options.sourceLabels);
      const dedupedSource = dedupedLabels.join('');
      if (dedupedSource && dedupedSource !== options.sourceLabels.join('')) {
        const dedupedCheck = guardHighRiskSpansCore(dedupedSource, candidateText, {
          ...options,
          sourceLabels: undefined
        });
        if (dedupedCheck.passed) return dedupedCheck;
      }
    }

    const collapsedSource = collapseAdjacentStutterSource(sourceText, candidateText);
    if (collapsedSource) {
      const collapsedCheck = guardHighRiskSpansCore(
        collapsedSource,
        candidateText,
        { ...options, sourceLabels: undefined }
      );
      if (collapsedCheck.passed) return collapsedCheck;
    }
  }

  return primary;
}

module.exports = {
  INVISIBLE_FORMAT_CHARS_RE,
  NEGATION,
  dedupeOverlappingLabelPrefixes,
  extractHighRiskSpans,
  guardHighRiskSpans,
  hasNegationSpan,
  stripInvisibleFormatChars,
  stripNonNegationFixedTerms
};
