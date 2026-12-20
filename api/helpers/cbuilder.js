const axios = require('axios');
const config = require('../../config');
const {
  createSafeHttpAgents,
  defaultSafeAgents,
  isRedirectStatus,
  validateOutboundUrl
} = require('./outboundUrlGuard');
const { createSafeHttpError } = require('./errorSanitizer');

const CBUILDER_BOARD_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CBUILDER_TIMEOUT_MS = 10000;
const loopbackAgents = createSafeHttpAgents({ allowLoopback: true });

function resolveCbuilderBaseUrl(rawUrl, envName = config.env) {
  const isProd = String(envName || '').toLowerCase() === 'production';
  const parsed = validateOutboundUrl(rawUrl, {
    allowHttp: !isProd,
    allowLoopback: !isProd
  });
  return parsed ? parsed.toString().replace(/\/+$/, '') : '';
}

async function getCbuilderBoardbyId(id, options = {}) {
  const normalizedId = String(id || '').trim();
  if (!CBUILDER_BOARD_ID_PATTERN.test(normalizedId)) {
    throw createSafeHttpError('Invalid Cbuilder board id', 400, 'INVALID_BOARD_ID');
  }
  const baseUrl = resolveCbuilderBaseUrl(
    options.baseUrl !== undefined ? options.baseUrl : config.CBUILDER_API_URL,
    options.envName !== undefined ? options.envName : config.env
  );
  const apiKey = String(
    options.apiKey !== undefined ? options.apiKey : config.INTERNAL_API_KEY || ''
  ).trim();
  if (!baseUrl || !apiKey) {
    throw createSafeHttpError(
      'Cbuilder integration is not configured',
      503,
      'CBUILDER_NOT_CONFIGURED'
    );
  }
  const http = options.http || axios;
  const isProd = String(options.envName || config.env || '').toLowerCase() === 'production';
  const agents = isProd ? defaultSafeAgents : loopbackAgents;
  let res;
  try {
    res = await http.get(
      `${baseUrl}/api/board/${encodeURIComponent(normalizedId)}`,
      {
        timeout: options.timeoutMs || CBUILDER_TIMEOUT_MS,
        maxRedirects: 0,
        ...(options.http ? {} : { httpAgent: agents.httpAgent, httpsAgent: agents.httpsAgent }),
        headers: {
          Authorization: `Bearer ${apiKey}`
        }
      }
    );
  } catch (error) {
    throw createSafeHttpError(
      'Unable to fetch Cbuilder board',
      502,
      'CBUILDER_REQUEST_FAILED'
    );
  }
  if (isRedirectStatus(res && res.status)) {
    throw createSafeHttpError(
      'Unable to fetch Cbuilder board',
      502,
      'CBUILDER_REQUEST_FAILED'
    );
  }
  //filter out Cbuilder generated tiles
  const tiles = cbuilderToCboardTilesAdapter(res.data?.tiles) || [];
  const board = { ...res.data, tiles: tiles };

  return board;
}

function cbuilderToCboardTilesAdapter(tiles) {
  return Array.isArray(tiles)
    ? tiles.map(({ suggestedImages, generatedPicto, ...tile }) => tile)
    : [];
}

module.exports = {
  CBUILDER_BOARD_ID_PATTERN,
  getCbuilderBoardbyId,
  resolveCbuilderBaseUrl
};
