'use strict';

const CLAUSE_IR_VERSION = 'clause-ir.v1';

const CRITICAL_MODIFIERS = Object.freeze([
  '空腹',
  '饭前',
  '饭后',
  '半片',
  '一片',
  '两片',
  '冷水',
  '热水',
  '温水',
  '左手',
  '右手',
  '急着',
  '可以等'
]);

const TEMPORAL_TERMS = Object.freeze([
  '明天早上',
  '明早',
  '今天早上',
  '今早',
  '晚上',
  '睡前',
  '饭前',
  '饭后',
  '现在',
  '等一下',
  '一会儿',
  '早上',
  '中午',
  '下午'
]);

const NEGATION_RE = /(不要再|不想|不要|不能|别|没|勿|暂停|停止|禁止)/gu;
const BENIGN_NEG_RE = /^(?:没关系|没事|没问题)$/u;
const SEQ_MARKER_RE = /(?:先.{1,12}(?:再|然后|后)|饭前.{0,8}饭后|饭后.{1,6}再|然后|之后)/u;
const PUNCT_STRIP_RE = /^[，。；、,.;！!？?\s]+|[，。；、,.;！!？?\s]+$/gu;
const LEADING_CONJ_RE = /^(?:但是|不过|可是|而是|但|然后|之后|接着|最后|并且|而且|再)/u;
const CONTRAST_MARKERS = Object.freeze(['但是', '不过', '可是', '而是', '但']);

function cleanText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function findContrastSplitIndex(chunk) {
  let best = null;
  for (const marker of CONTRAST_MARKERS) {
    let searchFrom = 2;
    while (searchFrom <= chunk.length - marker.length - 1) {
      const idx = chunk.indexOf(marker, searchFrom);
      if (idx === -1) break;
      const tailLen = chunk.length - (idx + marker.length);
      const isBuDan = marker === '但' && chunk[idx - 1] === '不';
      const minTail = marker.length >= 2 ? 1 : 2;
      if (!isBuDan && idx >= 2 && tailLen >= minTail) {
        if (!best || idx < best.idx || (idx === best.idx && marker.length > best.marker.length)) {
          best = { idx, marker };
        }
        break;
      }
      searchFrom = idx + 1;
    }
  }
  return best ? best.idx : -1;
}

function splitChunkOnContrast(base, trimmed) {
  const idx = findContrastSplitIndex(trimmed);
  if (idx <= 0) return [[base, trimmed]];
  return [
    [base, trimmed.slice(0, idx)],
    ...splitChunkOnContrast(base + idx, trimmed.slice(idx))
  ];
}

function splitClauseSpans(sourceText) {
  const text = String(sourceText || '');
  if (!text.trim()) return [];

  // First split along major clause punctuation preserving character offsets.
  const rough = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if ('，。；,;\n'.includes(text[i])) {
      if (i > start) rough.push([start, i]);
      start = i + 1;
    }
  }
  if (start < text.length) rough.push([start, text.length]);

  const finalSpans = [];
  for (const [s, e] of rough) {
    const chunk = text.slice(s, e);
    const trimmed = chunk.replace(PUNCT_STRIP_RE, '');
    if (!trimmed) continue;
    const leadOffset = chunk.indexOf(trimmed);
    const chunkBase = s + leadOffset;

    for (const [base, subTrimmed] of splitChunkOnContrast(chunkBase, trimmed)) {
      // Split explicit sequential conjunction inside a single punctuation chunk: 先A再B / A然后B
      const seqMatch = subTrimmed.match(/^(先.{1,14}?)(再|然后|之后)(.{1,16})$/u);
      if (seqMatch) {
        const len1 = seqMatch[1].length;
        const connLen = seqMatch[2].length;
        finalSpans.push([base, base + len1]);
        finalSpans.push([base + len1, base + len1 + connLen + seqMatch[3].length]);
        continue;
      }
      const seqThen = subTrimmed.match(/^(.{1,16}?)(然后|之后)(.{1,16})$/u);
      if (seqThen) {
        const len1 = seqThen[1].length;
        finalSpans.push([base, base + len1]);
        finalSpans.push([base + len1, base + subTrimmed.length]);
        continue;
      }

      finalSpans.push([base, base + subTrimmed.length]);
    }
  }

  return finalSpans;
}

function resolveParticipantRef(tokenText, roleHint, matchedLocalPeople = []) {
  const clean = String(tokenText || '').trim();
  if (!clean) return null;
  if (clean === '我' || clean === '自己') {
    return { role: roleHint, localRef: 'SELF', label: '我' };
  }
  if (clean === '你' || clean === '照护者' || clean === '家人') {
    return { role: roleHint, localRef: 'CAREGIVER', label: clean };
  }
  const matched = (matchedLocalPeople || []).find(p => p && p.name && clean.includes(p.name));
  if (matched) {
    return {
      role: roleHint,
      localRef: matched.placeholder || `PERSON_${matched.id || matched.name}`,
      label: matched.name
    };
  }
  return { role: roleHint, localRef: clean, label: clean };
}

function extractParticipants(segment, items = [], matchedLocalPeople = []) {
  const normalizedSeg = String(segment || '').replace(/^[请让叫]+/u, '').trim();
  const hasExplicitTransferVerb =
    /(递给|拿给|交给|递来|给我|给你)/u.test(normalizedSeg);
  let baMatch = null;
  let nonBaMatch = null;
  if (hasExplicitTransferVerb) {
    baMatch = normalizedSeg.match(
      /^(我|你|照护者|家人|[\u4e00-\u9fff]{1,4})?(?:把|将)(.{1,12}?)(?:递给|拿给|交给|递来|给)(我|你|照护者|家人|[\u4e00-\u9fff]{1,4})?/u
    );
    if (!baMatch) {
      nonBaMatch = normalizedSeg.match(
        /^(我|你|照护者|家人|[\u4e00-\u9fff]{1,4})?(?:递给|拿给|交给|递来|给)(我|你|照护者|家人|[\u4e00-\u9fff]{1,4})?(.{1,12})?/u
      );
    }
  }
  const transferMatch = baMatch || nonBaMatch;
  if (transferMatch) {
    const isBaForm = Boolean(baMatch);
    const rawAgent = transferMatch[1] || (isBaForm ? '照护者' : '');
    const rawObj = isBaForm ? transferMatch[2] : transferMatch[3];
    let rawRecipient = isBaForm ? transferMatch[3] || '' : transferMatch[2] || '';
    if (!rawRecipient && normalizedSeg.includes('给我')) rawRecipient = '我';
    if (!rawRecipient && normalizedSeg.includes('给你')) rawRecipient = '你';
    if (!rawRecipient && rawAgent === '我') rawRecipient = '你';
    if (!rawAgent && rawRecipient === '我') {
      return {
        agent: resolveParticipantRef('照护者', 'agent', matchedLocalPeople),
        recipient: resolveParticipantRef('我', 'recipient', matchedLocalPeople),
        transferredObject: cleanText(rawObj),
        transferAction: '递给'
      };
    }
    if (rawAgent && rawRecipient) {
      return {
        agent: resolveParticipantRef(rawAgent, 'agent', matchedLocalPeople),
        recipient: resolveParticipantRef(rawRecipient, 'recipient', matchedLocalPeople),
        transferredObject: cleanText(rawObj),
        transferAction: '递给'
      };
    }
  }

  // Bind any explicitly referenced local person even without transfer verb
  for (const person of matchedLocalPeople || []) {
    if (person && person.name && segment.includes(person.name)) {
      return {
        agent: resolveParticipantRef(person.name, 'agent', matchedLocalPeople),
        recipient: null,
        transferredObject: null,
        transferAction: null
      };
    }
  }

  const hasSelfItem = (items || []).some(it => (it && (it.label || it.originalToken)) === '我');
  return {
    agent: segment.includes('我') || hasSelfItem ? { role: 'patient', localRef: 'SELF', label: '我' } : null,
    recipient: null,
    transferredObject: null,
    transferAction: null
  };
}

function stripPrefixesForCoreAction(segment) {
  let core = segment
    .replace(LEADING_CONJ_RE, '')
    .replace(/^请/, '')
    .replace(NEGATION_RE, '');
  for (const temp of TEMPORAL_TERMS) {
    if (core.includes(temp) && !CRITICAL_MODIFIERS.includes(temp)) {
      core = core.replace(temp, '');
    }
  }
  for (const mod of ['现在', '先', '再', '然后', '之后', '明天早上', '明天', '早上']) {
    core = core.replace(mod, '');
  }
  return cleanText(core).replace(PUNCT_STRIP_RE, '');
}

function sliceTokensForSpan(sourceText, spanStart, spanEnd, items = []) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const sub = sourceText.slice(spanStart, spanEnd);
  return items
    .filter(item => {
      const label = cleanText((item && (item.originalToken || item.label)) || '');
      return label && sub.includes(label);
    })
    .map(item => cleanText(item.originalToken || item.label));
}

function parseLocalClauseIr(sourceText, items = [], options = {}) {
  const text = cleanText(sourceText);
  if (!text) {
    return {
      version: CLAUSE_IR_VERSION,
      sourceText: '',
      clauses: []
    };
  }

  const matchedLocalPeople = Array.isArray(options.matchedLocalPeople)
    ? options.matchedLocalPeople
    : [];
  const spans = splitClauseSpans(text);
  const clauses = [];

  for (let i = 0; i < spans.length; i += 1) {
    const [spanStart, spanEnd] = spans[i];
    const segment = text.slice(spanStart, spanEnd);
    const negMatches = Array.from(segment.matchAll(NEGATION_RE))
      .map(m => m[0])
      .filter(tok => !BENIGN_NEG_RE.test(segment));
    const isNegated = negMatches.length > 0;

    let temporal = null;
    for (const temp of TEMPORAL_TERMS) {
      const idx = segment.indexOf(temp);
      if (idx !== -1) {
        temporal = { text: temp, span: [spanStart + idx, spanStart + idx + temp.length] };
        break;
      }
    }

    const modifiers = CRITICAL_MODIFIERS.filter(mod => segment.includes(mod));
    const { agent, recipient, transferredObject, transferAction } = extractParticipants(
      segment,
      items,
      matchedLocalPeople
    );

    let actionLemma = transferAction || stripPrefixesForCoreAction(segment);
    let objectLemma = transferredObject || null;
    let inheritedFrom = null;

    if (temporal && actionLemma && actionLemma.startsWith(temporal.text)) {
      const stripped = actionLemma.slice(temporal.text.length).replace(/^[的再就]/, '');
      if (stripped) actionLemma = stripped;
    }
    const bareEllipsis = actionLemma
      ? actionLemma.replace(/^(?:可以|能|能够|要|应该|就|再)/u, '')
      : '';
    // Resolve ellipsis in sequential/contrastive clauses like 「现在别吃药，饭后再吃」「现在别吃药但饭后可以吃」
    if ((!actionLemma || bareEllipsis.length === 1) && clauses.length > 0) {
      const prev = clauses[clauses.length - 1];
      if (
        prev &&
        prev.action &&
        prev.action.lemma &&
        (!bareEllipsis || prev.action.lemma.startsWith(bareEllipsis))
      ) {
        actionLemma = prev.action.lemma;
        inheritedFrom = `${prev.id}.action`;
        if (!objectLemma && prev.object) {
          objectLemma = prev.object.lemma;
        }
      }
    }

    if (!objectLemma && actionLemma && actionLemma.length >= 2) {
      for (const objCandidate of ['药片', '药', '水', '勺子', '眼镜盒', '眼镜', '窗', '门', '衣服', '血', '电视', '脸']) {
        if (actionLemma.includes(objCandidate) && actionLemma !== objCandidate) {
          objectLemma = objCandidate;
          break;
        }
      }
    }

    const clauseTokens = sliceTokensForSpan(text, spanStart, spanEnd, items);

    clauses.push({
      id: `c${i + 1}`,
      order: i + 1,
      text: segment,
      polarity: isNegated ? 'negated' : 'affirmed',
      negationScope: isNegated ? 'clause' : null,
      negationMarkers: negMatches,
      temporal,
      agent,
      action: actionLemma
        ? {
            lemma: actionLemma,
            visualQuery: cleanText(`${actionLemma} ${objectLemma || ''}`),
            ...(inheritedFrom ? { inheritedFrom } : {}),
            span: [spanStart, spanEnd]
          }
        : null,
      object: objectLemma ? { lemma: objectLemma, span: [spanStart, spanEnd] } : null,
      recipient,
      modifiers,
      tokens: clauseTokens,
      sourceSpan: [spanStart, spanEnd]
    });
  }

  return {
    version: CLAUSE_IR_VERSION,
    sourceText: text,
    clauses
  };
}

function validateClauseIr(sourceText, ir, options = {}) {
  const text = cleanText(sourceText);
  const errors = [];
  if (!text) {
    return { ok: false, errors: ['EMPTY_SOURCE_TEXT'] };
  }
  if (!ir || !Array.isArray(ir.clauses) || ir.clauses.length === 0) {
    return { ok: false, errors: ['EMPTY_CLAUSES'] };
  }

  // 1. Negation polarity & scope conservation
  for (const m of text.matchAll(NEGATION_RE)) {
    const pos = m.index;
    const hit = ir.clauses.find(
      c =>
        c &&
        c.polarity === 'negated' &&
        Array.isArray(c.sourceSpan) &&
        pos >= c.sourceSpan[0] &&
        pos < c.sourceSpan[1]
    );
    if (!hit) {
      errors.push(`NEGATION_UNBOUND:${m[0]}@${pos}`);
    }
  }

  // 2. Sequential order & contrast-negation conservation
  if (SEQ_MARKER_RE.test(text) && ir.clauses.length < 2) {
    errors.push('SEQUENCE_COLLAPSED');
  }
  if (
    findContrastSplitIndex(text) !== -1 &&
    Array.from(text.matchAll(NEGATION_RE)).length > 0 &&
    ir.clauses.length < 2
  ) {
    errors.push('CONTRAST_NEGATION_COLLAPSED');
  }

  // 3. Clinical critical modifier conservation (e.g. 空腹, 冷水, 饭后)
  const serializedSlots = JSON.stringify(
    ir.clauses.map(c => ({
      temporal: c && c.temporal,
      modifiers: c && c.modifiers,
      action: c && c.action,
      object: c && c.object,
      tokens: c && c.tokens
    }))
  );
  for (const mod of CRITICAL_MODIFIERS) {
    if (text.includes(mod) && !serializedSlots.includes(mod)) {
      errors.push(`CRITICAL_MODIFIER_DROPPED:${mod}`);
    }
  }

  // 4. Local person role & anti-collapse guard
  const matchedLocalPeople = Array.isArray(options.matchedLocalPeople)
    ? options.matchedLocalPeople
    : [];
  for (const person of matchedLocalPeople) {
    if (!person || !person.name || !text.includes(person.name)) continue;
    const placeholder = person.placeholder || `PERSON_${person.id || person.name}`;
    const bound = ir.clauses.some(
      c =>
        (c && c.agent && (c.agent.localRef === placeholder || c.agent.label === person.name)) ||
        (c && c.recipient && (c.recipient.localRef === placeholder || c.recipient.label === person.name))
    );
    if (!bound) {
      errors.push(`PERSON_UNBOUND:${placeholder}`);
    }
  }
  for (const c of ir.clauses) {
    if (c && c.agent && c.recipient && c.agent.localRef && c.agent.localRef === c.recipient.localRef) {
      errors.push(`PARTICIPANT_COLLAPSED:${c.agent.localRef}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

function shouldRenderSpatialGrammar(ir) {
  if (!ir || !Array.isArray(ir.clauses) || ir.clauses.length === 0) return false;
  if (ir.clauses.length >= 2) return true;
  return ir.clauses.some(
    c =>
      c &&
      (c.polarity === 'negated' ||
        Boolean(c.agent && c.recipient) ||
        (Array.isArray(c.modifiers) && c.modifiers.length > 0))
  );
}

function getClauseVisualFingerprint(ir) {
  if (!ir || !Array.isArray(ir.clauses)) return '';
  return ir.clauses
    .map(c =>
      [
        c.polarity,
        (c.agent && c.agent.localRef) || '',
        (c.action && c.action.lemma) || '',
        (c.object && c.object.lemma) || '',
        (c.recipient && c.recipient.localRef) || '',
        (c.modifiers || []).join('+')
      ].join('|')
    )
    .join('>>');
}

module.exports = {
  CLAUSE_IR_VERSION,
  CRITICAL_MODIFIERS,
  getClauseVisualFingerprint,
  parseLocalClauseIr,
  shouldRenderSpatialGrammar,
  validateClauseIr
};
