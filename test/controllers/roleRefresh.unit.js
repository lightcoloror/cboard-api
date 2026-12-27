'use strict';
const assert = require('node:assert/strict');
const { compileFunction } = require('node:vm');
const { readFileSync } = require('node:fs');

// Exercise the real communication gate without mounting HTTP or opening Mongo.
function gate(revoke, events = []) {
  let valid = !events.includes('expired');
  const version = events.includes('stale') ? 2 : 1;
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
      isTokenCurrentForUser: require('../../api/helpers/auth').isTokenCurrentForUser
    },
    './api/helpers/deviceSessions': { valid: async () => valid },
    './api/models/User': {
      getById: async id => ({ id, authVersion: version }),
      async ensureBearerRole(user) {
        if (revoke) valid = false;
        return { ...user, role: 'user', authVersion: events.includes('rotate') ? 2 : version };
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

const property = require('../testProperty');
it('W20 denies stale tokens and revoked sessions before or during migration', () =>
  property(20101, 64, pick =>
    Array.from({ length: pick(7) }, () =>
      ['expired', 'stale', 'rotate', 'revoke', 'keep'][pick(5)]),
  async events => {
    const req = {};
    const admitted = await gate(events.includes('revoke'), events)(req, 'fixture');
    const allowed = events.every(event => event === 'keep');
    assert.equal(admitted, allowed);
    assert.equal(req.user?.id, allowed ? 'owner' : undefined);
  }));
