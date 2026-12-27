'use strict';
const assert = require('node:assert/strict');
const { compileFunction } = require('node:vm');
const { readFileSync } = require('node:fs');

// Exercise the real communication gate without mounting HTTP or opening Mongo.
function gate(revoke) {
  let valid = true;
  const dependencies = {
    'dotenv-defaults': { config() {} },
    express: () => ({ set() {} }),
    'swagger-tools': { initializeMiddleware() {} },
    yamljs: { load: () => ({}) },
    'connect-mongo': () => class {},
    './config': { env: 'test' },
    './db': { readyState: 0 },
    './api/helpers/trustedProxy': { createTrustedProxyTrust: () => false },
    './api/helpers/turnInterruptControl': { createTurnInterruptControl: () => ({}) },
    './api/helpers/authenticateBearer': require('../../api/helpers/authenticateBearer'),
    './api/helpers/auth': {
      verifyToken(req) { req.auth = { id: 'owner', authVersion: 1 }; return true; },
      isTokenCurrentForUser: (token, user) => token.authVersion === user.authVersion
    },
    './api/helpers/deviceSessions': { valid: async () => valid },
    './api/models/User': {
      getById: async id => ({ id, authVersion: 1 }),
      async ensureBearerRole(user) {
        if (revoke) valid = false;
        return { ...user, role: 'user' };
      }
    }
  };
  const filename = require.resolve('../../app');
  const source = readFileSync(filename, 'utf8') + '\nreturn authenticateCommunicationBearer;';
  return compileFunction(source, ['require', 'module'], { filename })(
    name => dependencies[name] || {}, {}
  );
}

describe('W19 legacy role refresh', () => {
  it('denies write admission if revoked during role refresh', async () => {
    const req = {};
    assert.equal(await gate(true)(req, 'fixture'), false);
    assert.equal(req.user, undefined);
  });

  it('admits the refreshed owner while the session remains valid', async () => {
    const req = {};
    assert.equal(await gate(false)(req, 'fixture'), true);
    assert.equal(req.user.role, 'user');
  });
});
