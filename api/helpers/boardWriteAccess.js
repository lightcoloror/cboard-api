'use strict';

const User = require('../models/User');
const DeviceSession = require('../models/DeviceSession');
const { isTokenCurrentForUser } = require('./auth');
const { activeDeviceFilter } = require('./deviceSessions');

function denied() {
  return Object.assign(new Error('Board write authorization expired'), {
    code: 'LOGIN_REQUIRED', status: 401
  });
}

// A snapshot read alone cannot conflict with a concurrent revocation. Touch
// the two authority records in the *same* transaction as the board mutation.
// Standalone deployments still get a fresh read just before the mutation.
function readAuthority(Model, filter, fields, session) {
  const query = session
    ? Model.findOneAndUpdate(filter, { $inc: { boardWriteRev: 1 } }, {
        session, timestamps: false, upsert: false
      })
    : Model.findOne(filter);
  return query.select(fields).lean().exec();
}

async function assertBoardWriteAccess({ auth, user }, session) {
  if (!auth?.id || !user?.id || String(auth.id) !== String(user.id) ||
      !user.email || !['user', 'admin'].includes(user.role) ||
      user.isAdmin !== (user.role === 'admin') ||
      !activeDeviceFilter(auth, new Date())) throw denied();

  try {
    const actor = await readAuthority(User, { _id: auth.id }, 'email role authVersion', session);
    if (!actor || actor.email !== user.email || actor.role !== user.role ||
        !isTokenCurrentForUser(auth, actor)) throw denied();
    const device = await readAuthority(
      DeviceSession, activeDeviceFilter(auth, new Date()), '_id expiresAt', session
    );
    const now = Date.now();
    if (!(Number(device?.expiresAt) > now) || (auth.exp !== undefined &&
        (!Number.isFinite(auth.exp) || auth.exp * 1000 <= now))) throw denied();
  } catch (error) {
    // Preserve driver labels so withTransaction can retry the *whole* check.
    if (error.code === 'LOGIN_REQUIRED' || error.hasErrorLabel?.('TransientTransactionError')) throw error;
    throw Object.assign(new Error('Authorization storage unavailable'), {
      code: 'SESSION_STORAGE_UNAVAILABLE', status: 503
    });
  }
}

module.exports = { assertBoardWriteAccess };
