'use strict';

const fs = require('fs');
const path = require('path');
const { createCommunicationAiProvider } = require('./communicationAiProvider');

let previousConfig;
let previousProvider = null;

const SHARED_KEY_NAMES = ['AI_API_KEY', 'AZURE_OPENAI_API_KEY', 'AI_IMAGE_API_KEY', 'AI_TTS_API_KEY'];

function readAdminKey(file) {
  if (!file || !path.isAbsolute(file)) return null;
  try {
    const keyFile = fs.statSync(file);
    if (!keyFile.isFile() || keyFile.size > 4096) return null;
    const key = fs.readFileSync(file, 'utf8').trim();
    return key && !/\s/u.test(key) ? key : null;
  } catch (_) {
    return null;
  }
}

function assertIndependentAdminCommunicationAiKey() {
  const key = readAdminKey(process.env.COMMUNICATION_ADMIN_AI_KEY_FILE?.trim());
  if (key && SHARED_KEY_NAMES.some(name => process.env[name]?.trim() === key)) {
    throw new Error('Communication administrator AI credential must differ from shared credentials');
  }
}

function isPinnedCommunicationAiAdmin(user) {
  const id = String(process.env.COMMUNICATION_ADMIN_AI_USER_ID || '').trim();
  return /^[a-f0-9]{24}$/u.test(id) && user?.isAdmin === true && String(user.id) === id;
}

function getPinnedCommunicationAiProvider() {
  const file = process.env.COMMUNICATION_ADMIN_AI_KEY_FILE?.trim();
  const url = process.env.COMMUNICATION_ADMIN_AI_BASE_URL?.trim();
  const model = process.env.COMMUNICATION_ADMIN_AI_MODEL?.trim();
  const timeout = process.env.AI_REQUEST_TIMEOUT_MS;
  const config = JSON.stringify([file, url, model, timeout]);
  if (config === previousConfig) return previousProvider;
  previousConfig = config;
  previousProvider = null;
  if (!url || !model) return null;

  try {
    const origin = new URL(url);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash) return null;
    const key = readAdminKey(file);
    if (!key) return null;
    previousProvider = createCommunicationAiProvider({
      env: { AI_API_KEY: key, AI_BASE_URL: url, AI_MODEL: model, AI_REQUEST_TIMEOUT_MS: timeout }
    });
  } catch (_) {
    // Invalid configuration never borrows another account's provider.
    return null;
  }
  return previousProvider;
}

module.exports = {
  assertIndependentAdminCommunicationAiKey,
  isPinnedCommunicationAiAdmin,
  getPinnedCommunicationAiProvider,
  readAdminKey
};
