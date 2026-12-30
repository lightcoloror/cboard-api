'use strict';
const { isDeepStrictEqual: same } = require('node:util');

// Insert each added run just before its next surviving neighbour. Never
// reinsert a card that was present in the original order and then removed.
function insertAddedRuns(original, order, values) {
  const kept = new Set(order);
  const added = new Set();
  const before = new Map();
  for (const { tileIds } of values) {
    let run = [];
    for (const id of [...tileIds, null]) {
      if (id === null || kept.has(id)) {
        if (run.length) before.set(id, (before.get(id) || []).concat(run));
        run = [];
      } else if (!original.has(id) && !added.has(id)) {
        added.add(id);
        run.push(id);
      }
    }
  }
  return [...order, null].flatMap(id =>
    (before.get(id) || []).concat(id === null ? [] : [id]));
}

function mergeBoards(base, values) {
  const original = new Set(base ? base.tileIds : []);
  const sets = values.map(value => new Set(value.tileIds));
  const kept = new Set([...original].filter(id => sets.every(ids => ids.has(id))));
  const orders = values.map(value => value.tileIds.filter(id => kept.has(id)));
  const changed = orders.filter(ids => !same(ids, [...kept]));
  const order = changed[0] || [...kept];
  const tileIds = insertAddedRuns(original, order, values);
  const fields = values.map(({ tileIds: ids, ...rest }) => rest);
  const { tileIds: ignored, ...originalFields } = base || {};
  const edits = fields.filter(value => !same(value, originalFields));
  const value = { ...(edits[0] || originalFields), tileIds };
  const contested = changed.some(ids => !same(ids, changed[0])) ||
    edits.some(item => !same(item, edits[0]));
  return contested ? { value, alternatives: values } : { value };
}

// The selected branch can predate additions and removals. Choose its fields
// and relative order while preserving membership of the observed live board.
function selectBoardOrder(current, choice) {
  const live = new Set(current.tileIds);
  const order = choice.tileIds.filter(id => live.has(id));
  return { ...choice, tileIds: insertAddedRuns(new Set(choice.tileIds), order, [current]) };
}

function mergeTiles(base, values) {
  // Never combine one author's label with a different author's photograph.
  const edits = values.filter(value => !same(value, base));
  const value = edits[0] || base;
  return edits.some(item => !same(item, value)) ? { value, alternatives: edits } : { value };
}

// Only an explicit selection on the exact revision may dismiss an observed
// disagreement. A later photograph or rename must not do so accidentally.
function carryChoices(kind, result, observed) {
  if (!observed.length) return result;
  const choices = [...observed, ...(result.alternatives || [])];
  if (kind === 'tile') choices.push(result.value);
  const alternatives = choices.filter((value, index) =>
    choices.findIndex(other => same(other, value)) === index);
  return { ...result, alternatives };
}

// A cached revision observes every server write through that version. An
// offline successor observes only that prefix and its own chain of edits.
// Guessed local version numbers must never count as seeing another device.
// Reuse the profile's authenticated receipts, never a client-supplied old value.
function mergeLibraryEdit(receipts, actor, body, old) {
  const version = (old ? old.version : 0) + 1;
  const { baseVersion, libraryParent, value, kind, resourceId } = body;
  const edit = { through: baseVersion, heads: [version] };
  if (libraryParent === null && baseVersion === version - 1) {
    if (body.resolveAlternatives === true) {
      if (!Array.isArray(old?.alternatives) || !old.alternatives.length ||
          old.deleted || !['tile', 'board'].includes(kind)) return null;
      const current = same(old.value, value);
      if (!current && !old.alternatives.some(choice => same(choice, value))) return null;
      return { edit: { ...edit, resolved: true },
        value: kind === 'board' && !current ? selectBoardOrder(old.value, value) : value };
    }
    return carryChoices(kind, { edit, value }, old?.alternatives || []);
  }
  if (body.resolveAlternatives === true) return null;
  if (!old || old.deleted || baseVersion >= version) return null;

  const history = new Map();
  for (const receipt of Object.values(receipts)) {
    const item = receipt.result.resource;
    if (!item || item.kind !== kind || item.id !== resourceId) continue;
    history.set(item.version, { ...receipt.edit, actor: item.updatedBy,
      id: receipt.result.operationId, value: receipt.edit?.input || item.value, snapshot: item.value,
      alternatives: item.alternatives });
  }
  const last = history.get(old.version);
  if (!last?.heads) return null; // A legacy writer requires an explicit decision.
  if (libraryParent !== null) {
    const parent = receipts[actor + ':' + libraryParent];
    const item = parent?.result.resource;
    if (!parent?.edit || item?.kind !== kind || item.id !== resourceId ||
        (parent.edit.localVersion || item.version) !== baseVersion) return null;
    edit.parent = item.version;
    edit.through = parent.edit.through;
    if (parent.edit.resolved) edit.resolved = true;
  }
  if (baseVersion + 1 !== version) edit.localVersion = baseVersion + 1;
  if (edit.through && !history.has(edit.through)) return null;
  for (let n = edit.through + 1; n < version; n++) {
    if (!history.get(n)?.heads) return null;
  }

  function parents(entry) {
    const chain = new Set();
    for (let n = entry.parent; n; n = history.get(n).parent) chain.add(n);
    return chain;
  }
  const chain = parents(edit);
  edit.heads = last.heads.filter(n => n > edit.through && !chain.has(n)).concat(version);
  const choices = head => head.resolved ? [] : history.get(head.through)?.alternatives || [];
  if (edit.heads.length === 1) return carryChoices(kind, { edit, value }, choices(edit));
  history.set(version, { ...edit, actor, id: body.operationId, value });
  const branches = edit.heads.map(n => history.get(n));
  const earliest = branches.reduce((a, b) => a.through < b.through ? a : b);
  let base = history.get(earliest.through)?.snapshot || null;
  // The common ancestor may itself be a queued, subsequently acknowledged edit.
  const observed = branches.map(item => ({ through: item.through, chain: parents(item) }));
  for (const n of parents(earliest)) {
    if (observed.every(item => item.through >= n || item.chain.has(n))) {
      base = history.get(n).value;
      break;
    }
  }
  // Compare stable identities as code units. No locale, wall clock or arrival time.
  const key = item => item.actor + ':' + item.id;
  branches.sort((a, b) => key(a) < key(b) ? -1 : 1);
  const merge = kind === 'board' ? mergeBoards : mergeTiles;
  const result = merge(base, branches.map(item => item.value));
  if (!same(result.value, value)) edit.input = value;
  return carryChoices(kind, { ...result, edit }, branches.flatMap(choices));
}

module.exports = { mergeLibraryEdit };
