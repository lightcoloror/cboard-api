'use strict';
const crypto = require('crypto');
const { createCareService } = require('../../api/helpers/careService');
const { createCareCrypto } = require('../../api/helpers/careCrypto');
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const newId = () => crypto.randomBytes(16).toString('hex');
function fixture({ atomicProfile = null } = {}) {
  const families = {}, profiles = {}, blobs = {}, accounts = {}, accountContexts = [], profileContexts = [];
  let profileCasContextHook = null;
  const writes = { communicator: 0, profile: 0, atomicProfile: 0 };
  const keys = { test: crypto.randomBytes(32).toString('hex') };
  const encryption = createCareCrypto(keys, 'test');
  const store = {
    getAccount: async id => clone(accounts[id]),
    createAccount: async (d, context = {}) => { accountContexts.push(clone(context)); if (accounts[d._id]) return false; accounts[d._id] = clone(d); return true; },
    casAccount: async (id, rev, update, context = {}) => { accountContexts.push(clone(context)); if (accounts[id].rev !== rev) return false; accounts[id] = { ...accounts[id], ...clone(update) }; return true; },
    createFamily: async d => { families[d._id] = clone(d); },
    getFamily: async id => clone(families[id]),
    casFamily: async (id, rev, update) => { if ((families[id].rev || 0) !== rev) return false; families[id] = { ...families[id], ...clone(update) }; return true; },
    listFamilies: async u => clone(Object.values(families).filter(f => f.owner === u)),
    createCommunicator: async () => { writes.communicator += 1; },
    createProfile: async d => { writes.profile += 1; profiles[d._id] = clone(d); },
    getProfile: async id => clone(profiles[id]),
    listProfiles: async u => clone(Object.values(profiles).filter(p => p.members.includes(u))),
    listProfilesByFamily: async familyId => clone(Object.values(profiles).filter(p => p.familyId === familyId)),
    casProfile: async (id, rev, update, context = {}) => {
      profileContexts.push(clone(context));
      if (profileCasContextHook) {
        const hook = profileCasContextHook;
        profileCasContextHook = null;
        await hook(id, context);
      }
      if (profiles[id].rev !== rev) return false;
      if (context.expectedOwner !== undefined && families[profiles[id].familyId].owner !== context.expectedOwner) return false;
      profiles[id] = { ...profiles[id], ...clone(update) }; return true;
    }
  };
  if (atomicProfile) {
    store.createProfileWithCommunicator = async d => {
      writes.atomicProfile += 1;
      atomicProfile.calls.push(clone(d));
      if (atomicProfile.error) throw atomicProfile.error;
      profiles[d._id] = clone(d);
    };
  }
  const media = { write: async data => { const k = newId(); blobs[k] = Buffer.from(data); return k; },
    read: async k => blobs[k], remove: async k => { delete blobs[k]; } };
  const service = createCareService({ store, encryption, media });
  return { service, profiles, families, blobs, accounts, accountContexts, profileContexts, encryption, store, keys, media, writes,
    setProfileCasContextHook(hook) { profileCasContextHook = hook; } };
}
async function setup(f, user = 'familyA') {
  const family = await f.service.createFamily(user, { name: '合成家庭' });
  const profile = await f.service.createProfile(user, { familyId: family.id, name: '合成患者' });
  return { family, profile };
}
const command = (resourceId = 'one', value = { label: '喝水' }, baseVersion = 0) =>
  ({ action: 'put', kind: 'tile', operationId: newId(), resourceId, baseVersion, value });
async function invite(f, p, member, grant = ['read', 'library.edit', 'preferences.edit']) {
  const v = await f.service.command('familyA', p, { action: 'invite', operationId: newId(), permissions: grant });
  await f.service.accept(member, v.token); return v;
}
module.exports = { fixture, setup, invite, command, newId };
