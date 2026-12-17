'use strict';

const NEGATION = /唔好|不要|毋須|毋须|沒有|没有|停\s*止|禁\s*止|避\s*免|拒\s*[绝絕]|[冇沒没別别唔不未無无勿莫忌免非否咪毋]|\b(?:not|no|don['’]t|never)\b/i;
const MEDICATION = /[药藥]|胰[岛島]素|阿司匹林|布洛芬|对乙酰氨基酚|對乙醯氨基酚|二甲双胍|二甲雙胍|阿莫西林|青霉素|抗生素|维生素|維生素|處方|处方|剂量|劑量|服用|注射|停服|加量|减量|減量/;
const DOSE_UNIT = '(?:毫克|毫[升昇]|微克|克|[μµ]g|mcg|mg|ml|片|粒|顆|颗|滴|錠|锭|單位|单位)';
const UNIT = DOSE_UNIT + '|公斤|千克|厘米|升|杯|次|小[時时]|分鐘|分钟|秒|[點点]|天|日|週|周|個|个|碗|瓶|口|毫[米秒]|%';
const NUMBER = '[+-]?(?:\\d+(?:[.,]\\d+)?(?::\\d{2})?|[零〇一二兩两俩倆三四五六七八九十廿百千万萬亿億壹贰貳叁參半]+(?:[點点][零〇一二兩两三四五六七八九]+)?)';
const EQUIVALENTS = {
  唔好: '不要', 別: '不要', 别: '不要', 冇: '没', 沒: '没', 沒有: '没', 没有: '没',
  唔: '不', 飲: '喝', 饮: '喝', 食: '吃', 佢: '他', 嘅: '的', 藥: '药',
  兩: '两', 顆: '颗', 時: '时', 點: '点', 昇: '升', 個: '个', 錠: '锭',
  '毫克': 'mg', '毫升': 'ml', '毫昇': 'ml', '微克': 'mcg', 'μg': 'mcg'
};
const SURFACE_EQUIVALENTS = /唔好|沒有|没有|毫克|毫[升昇]|微克|μg|[別别冇沒唔飲饮食佢嘅藥兩顆時點昇個錠]/g;
const SINGLE_NUMERALS = '零一二三四五六七八九';
const NUMBER_ONLY = new RegExp(`^${NUMBER}$`);
const DOSE = new RegExp(NUMBER + DOSE_UNIT);
const QUANTITY = new RegExp(`⟦p\\d+⟧|(${NUMBER})(${UNIT})|[+-]?\\d+(?:[.,]\\d+)?(?::\\d{2})?`, 'g');

function canonicalQuantity(amount, unit) {
  const digit = SINGLE_NUMERALS.indexOf(amount);
  const value = digit >= 0 ? String(digit) : ({ 两: '2', 半: '0.5' }[amount] || amount);
  return value + unit;
}

function normalizeSpans(text) {
  return text.normalize('NFKC').toLowerCase()
    .replace(/^\s*(?:我的意思是|我想表达的是)\s*[:：]/, '')
    .replace(SURFACE_EQUIVALENTS, match => EQUIVALENTS[match] || match);
}

function extractHighRiskSpans(text) {
  const normalized = normalizeSpans(text);
  const clauses = normalized.split(/[，。!！；;、]+|(?<!\d)[,.]|[,.](?!\d)/).filter(Boolean);
  const negations = [];
  const medication = [];
  const quantities = [];
  const quantityScopes = [];
  for (const clause of clauses) {
    const scopesBefore = quantities.length;
    const compact = clause.replace(/\s+/g, '');
    const canonical = compact.replace(QUANTITY, (span, amount, unit) => {
      if (span.startsWith('⟦')) return span;
      const value = unit ? canonicalQuantity(amount, unit) : span;
      quantities.push(value);
      return value;
    });
    if (quantities.length === scopesBefore && NUMBER_ONLY.test(compact)) quantities.push(compact);
    if (quantities.length > scopesBefore) quantityScopes.push(canonical);
    if (NEGATION.test(clause)) negations.push(canonical);
    if (MEDICATION.test(compact) || DOSE.test(compact)) medication.push(canonical);
  }
  return { negations, medication, quantities, quantityScopes };
}

function guardHighRiskSpans(sourceText, candidateText) {
  const source = extractHighRiskSpans(sourceText);
  const candidate = extractHighRiskSpans(candidateText);
  const violations = [];
  for (const [key, code] of [
    ['negations', 'NEGATION_SCOPE_CHANGED'],
    ['medication', 'MEDICATION_SPAN_CHANGED'],
    ['quantityScopes', 'QUANTITY_OR_UNIT_CHANGED']
  ]) {
    if (source[key].length !== candidate[key].length ||
      source[key].some((span, index) => span !== candidate[key][index])) {
      violations.push(code);
    }
  }
  return violations.length
    ? { passed: false, guardStatus: 'blocked_reverted', violations, safeText: sourceText }
    : { passed: true, guardStatus: 'passed', violations, safeText: candidateText };
}

module.exports = { NEGATION, extractHighRiskSpans, guardHighRiskSpans };
