'use strict';

const chai = require('chai');

const expect = chai.expect;
const authModulePath = require.resolve('../../api/helpers/auth');

function loadAuthWithIsolatedFallback(forceFallback = false) {
  const config = require('../../config');
  if (!forceFallback && config.jwt && config.jwt.secret) {
    return { auth: require(authModulePath), restore() {} };
  }

  const previousAuthCache = require.cache[authModulePath];
  const previousSecret = config.jwt.secret;
  config.jwt.secret = 'synthetic-secret';
  delete require.cache[authModulePath];
  const loadedAuth = require(authModulePath);

  return {
    auth: loadedAuth,
    restore() {
      config.jwt.secret = previousSecret;
      if (previousAuthCache) {
        require.cache[authModulePath] = previousAuthCache;
      } else {
        delete require.cache[authModulePath];
      }
    }
  };
}

describe('authentication version', function() {
  let auth;
  let restoreAuth;

  before(function() {
    const loaded = loadAuthWithIsolatedFallback();
    auth = loaded.auth;
    restoreAuth = loaded.restore;
  });

  after(function() {
    if (restoreAuth) restoreAuth();
  });

  it('embeds a bounded version in newly issued tokens', function() {
    const value = auth.getTokenData(
      auth.issueToken({
        id: 'user-id',
        email: 'care@example.test',
        authVersion: 3
      })
    );

    expect(value).to.include({
      id: 'user-id',
      email: 'care@example.test',
      authVersion: 3
    });
  });

  it('falls back to a synthetic test secret when .env.development is absent without leaking config state', function() {
    const config = require('../../config');
    const savedSecret = config.jwt.secret;
    config.jwt.secret = undefined;
    const isolated = loadAuthWithIsolatedFallback(true);
    try {
      const decoded = isolated.auth.getTokenData(
        isolated.auth.issueToken({
          id: 'isolated-user',
          email: 'isolated@example.test',
          authVersion: 5
        })
      );
      expect(decoded).to.include({
        id: 'isolated-user',
        email: 'isolated@example.test',
        authVersion: 5
      });
    } finally {
      isolated.restore();
      expect(config.jwt.secret).to.equal(undefined);
      config.jwt.secret = savedSecret;
    }
  });

  it('keeps legacy version-zero tokens compatible and rejects stale versions', function() {
    expect(auth.isTokenCurrentForUser({}, { authVersion: 0 })).to.equal(true);
    expect(
      auth.isTokenCurrentForUser({ authVersion: 0 }, { authVersion: 1 })
    ).to.equal(false);
    expect(
      auth.isTokenCurrentForUser({ authVersion: 2 }, { authVersion: 2 })
    ).to.equal(true);
  });
});
