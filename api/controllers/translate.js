'use strict';

const translate = require('translate-api');

const MAX_TRANSLATE_LABELS = 50;
const MAX_TRANSLATE_LABEL_LENGTH = 200;
const LANGUAGE_CODE_PATTERN = /^[A-Za-z0-9_-]{2,16}$/;

module.exports = {
  MAX_TRANSLATE_LABELS,
  MAX_TRANSLATE_LABEL_LENGTH,
  translate: translateRequest
};

async function translateRequest(req, res) {
  const body = (req && req.body) || {};
  const { from, to, labels } = body;
  if (
    !Array.isArray(labels) ||
    labels.length > MAX_TRANSLATE_LABELS ||
    labels.some(item => typeof item !== 'string' || item.length > MAX_TRANSLATE_LABEL_LENGTH)
  ) {
    return res.status(400).json({
      error: {
        code: 'INVALID_TRANSLATE_LABELS',
        message: `labels must be an array of at most ${MAX_TRANSLATE_LABELS} strings up to ${MAX_TRANSLATE_LABEL_LENGTH} characters`
      }
    });
  }
  if (
    (from !== undefined && (typeof from !== 'string' || !LANGUAGE_CODE_PATTERN.test(from.trim()))) ||
    (to !== undefined && (typeof to !== 'string' || !LANGUAGE_CODE_PATTERN.test(to.trim())))
  ) {
    return res.status(400).json({
      error: {
        code: 'INVALID_TRANSLATE_LANGUAGE',
        message: 'from and to must be valid language codes'
      }
    });
  }

  const i10nLabels = Object.create(null);
  for (const current of labels) {
    let translated = current;
    try {
      translated = await translate.getText(current, { from, to });
    } catch (_) {
      translated = current;
    }
    i10nLabels[current] = translated;
  }

  return res.status(200).json({ ...i10nLabels });
}
