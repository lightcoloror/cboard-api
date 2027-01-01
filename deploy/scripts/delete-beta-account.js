#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { accountDirectory, validateMediaRoot } = require('../../api/helpers/accountMediaStorage');
const { promises: files } = fs;

const BETA_ROOT = '/var/lib/tuyujia-beta-media/account-media';
const BETA_DB = 'tuyujia_beta';
const BETA_DB_USER = 'tuyujia_beta_api';
const BETA_API = 'tuyujia-beta-api';

// Run in the isolated Beta runtime with BETA_ACCOUNT_DELETE_CONTAINER set to
// tuyujia-beta-api. Apply requires draining Beta writers before setting
// BETA_ACCOUNT_DELETE_WRITES_PAUSED=true. Keep writers paused through readback.
class BetaDeletionError extends Error {}

function parseArguments(args) {
  const id = args[0];
  const mode = args[1] || '--dry-run';
  if (!/^[a-f0-9]{24}$/.test(id || '') || args.length > 2 ||
      !['--dry-run', '--apply'].includes(mode)) {
    throw new BetaDeletionError('Usage: node deploy/scripts/delete-beta-account.js <account ObjectId> [--dry-run|--apply]');
  }
  return { id, apply: mode === '--apply' };
}

function validateEnvironment(env, apply) {
  if (process.platform !== 'linux' || !fs.existsSync('/.dockerenv') ||
      env.BETA_ACCOUNT_DELETE_CONTAINER !== BETA_API || env.JWT_ISSUER !== BETA_API ||
      env.BETA_ACCOUNT_MEDIA_ROOT !== BETA_ROOT ||
      env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED !== 'false' ||
      env.CARE_COLLABORATION_ENABLED !== 'false' ||
      env.AZURE_STORAGE_CONNECTION_STRING !== '') {
    throw new BetaDeletionError('Expected the isolated Beta container and dedicated media root.');
  }
  if (apply && env.BETA_ACCOUNT_DELETE_WRITES_PAUSED !== 'true') {
    throw new BetaDeletionError('Apply requires an authorized, drained Beta write window.');
  }
  const url = new URL(env.MONGO_URL);
  if (url.protocol !== 'mongodb:' || url.hostname !== 'tuyujia-beta-mongo' ||
      url.port !== '27017' || url.pathname !== '/' + BETA_DB ||
      url.username !== BETA_DB_USER || url.search !== '?authSource=' + BETA_DB ||
      url.hash) {
    throw new BetaDeletionError('Expected the isolated Beta Mongo connection.');
  }
}

async function listAccountFiles(directory, rootDevice, readMounts) {
  const mounts = await readMounts();
  if (mounts.some(mount => mount === directory || mount.startsWith(directory + path.sep))) {
    throw new BetaDeletionError('Mount found in account media.');
  }
  let info;
  try {
    info = await files.lstat(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isDirectory() || info.dev !== rootDevice ||
      await files.realpath(directory) !== directory) {
    throw new BetaDeletionError('Unsafe account media directory.');
  }
  const entries = await files.readdir(directory);
  for (const entry of entries) {
    const info = await files.lstat(path.join(directory, entry));
    if (!info.isFile() || info.dev !== rootDevice || info.nlink !== 1) {
      throw new BetaDeletionError('Unsafe account media entry.');
    }
  }
  return entries;
}

async function readMounts() {
  const table = await files.readFile('/proc/self/mountinfo', 'utf8');
  return table.trim().split('\n').map(line =>
    line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
  );
}

async function deleteBetaAccount({ id, apply, root, data, mounts = readMounts, progress = () => {} }) {
  const directory = accountDirectory(validateMediaRoot(root), id);
  const staged = path.join(root, '.delete-' + id);
  const rootDevice = (await files.stat(root)).dev;
  const scan = async () => {
    const active = await listAccountFiles(directory, rootDevice, mounts);
    const detached = await listAccountFiles(staged, rootDevice, mounts);
    if (active && detached) throw new BetaDeletionError('Both active and detached media exist.');
    return { active, detached, media: (active || detached || []).length };
  };
  const user = await data.findUser(id);
  const email = user && user.email;
  const mediaState = await scan();
  if (!email || typeof email !== 'string') {
    throw new BetaDeletionError('Target user with a stored email was not found.');
  }
  if (await data.careBlocked(id)) throw new BetaDeletionError('Use the existing Care account closure flow.');
  if (await data.hasOtherUser(id, email)) throw new BetaDeletionError('Target email has multiple owners.');

  const before = { users: 1, ...await data.count(id, email), media: mediaState.media };
  if (!apply) return { mode: 'dry-run', before };

  if (mediaState.active) await files.rename(directory, staged);
  progress({ stage: 'media-detached', before });
  await data.revoke(id);
  await data.cleanup(id, email);
  progress({ stage: 'database-cleanup-complete' });

  for (const entry of (await scan()).detached || []) {
    await files.unlink(path.join(staged, entry));
  }
  if ((await scan()).detached) await files.rmdir(staged);
  const scoped = await data.count(id, email);
  const remainingMedia = await scan();
  if (remainingMedia.active || remainingMedia.detached || Object.values(scoped).some(Boolean)) {
    progress({ stage: 'cleanup-incomplete', remaining: { ...scoped, media: remainingMedia.media } });
    throw new BetaDeletionError('Cleanup readback found remaining account data.');
  }
  await data.deleteUser(id);
  const after = {
    users: (await data.findUser(id)) ? 1 : 0,
    ...await data.count(id, email),
    media: (await scan()).media
  };
  if (Object.values(after).some(Boolean)) {
    progress({ stage: 'final-readback-incomplete', remaining: after });
    throw new BetaDeletionError('Final readback found remaining account data.');
  }
  return { mode: 'apply', before, after };
}

function createMongoData(mongoose) {
  const User = require('../../api/models/User');
  const Board = require('../../api/models/Board');
  const Communicator = require('../../api/models/Communicator');
  const DeviceSession = require('../../api/models/DeviceSession');
  const { Profile, Account } = require('../../api/models/CareWorkspace');
  const { getCareAccountDeletionBlocker } = require('../../api/helpers/careAccountDeletion');
  const { cleanupAccountData } = require('../../api/controllers/account');
  const sessions = mongoose.connection.collection('sessions');
  const temporaryUsers = mongoose.connection.collection('temporary_users');
  const sessionFilter = id => ({ session: { $regex: `"userId"\\s*:\\s*"${id}"` } });
  return {
    findUser: id => User.findById(id).select('email').lean().exec(),
    hasOtherUser: (id, email) => User.exists({ _id: { $ne: id }, email }),
    async careBlocked(id) {
      return Boolean(await getCareAccountDeletionBlocker(id) ||
        await Profile.exists({ $or: [{ owner: id }, { members: id }] }) ||
        await Account.exists({ _id: id }) ||
        await mongoose.connection.collection('careaccountlifecycles').findOne({ _id: id }));
    },
    async count(id, email) {
      const [boards, communicators, devices, webSessions, pending] = await Promise.all([
        Board.countDocuments({ email }), Communicator.countDocuments({ email }),
        DeviceSession.countDocuments({ user: id }), sessions.countDocuments(sessionFilter(id)),
        temporaryUsers.countDocuments({ email })
      ]);
      return { boards, communicators, devices, webSessions, pending };
    },
    revoke: id => require('../../api/helpers/deviceSessions').revoke(id),
    async cleanup(id, email) {
      await cleanupAccountData({ id, userEmail: email });
      await DeviceSession.deleteMany({ user: id });
      await sessions.deleteMany(sessionFilter(id));
      await temporaryUsers.deleteMany({ email });
    },
    deleteUser: id => User.deleteOne({ _id: id })
  };
}

async function run() {
  const args = parseArguments(process.argv.slice(2));
  validateEnvironment(process.env, args.apply);
  validateMediaRoot(BETA_ROOT);
  const mongoose = require('mongoose');
  try {
    await mongoose.connect(process.env.MONGO_URL, {
      useNewUrlParser: true, useUnifiedTopology: true, serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 10000, autoIndex: false, autoCreate: false
    });
    const db = mongoose.connection.db;
    const { authInfo } = await db.command({ connectionStatus: 1 });
    const roles = authInfo.authenticatedUserRoles || [];
    if (db.databaseName !== BETA_DB || roles.length !== 1 ||
        roles[0].role !== 'readWrite' || roles[0].db !== BETA_DB) {
      throw new BetaDeletionError('Unexpected Beta database privileges.');
    }
    const result = await deleteBetaAccount({
      ...args, root: BETA_ROOT, data: createMongoData(mongoose),
      progress: receipt => console.log(JSON.stringify(receipt))
    });
    console.log(JSON.stringify(result));
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  run().catch(error => {
    // Driver exceptions may contain connection details or account data.
    const reason = error instanceof BetaDeletionError ? error.message : 'Beta account cleanup failed.';
    console.error(JSON.stringify({ status: 'failed', failures: 1, reason }));
    process.exitCode = 1;
  });
}

module.exports = { deleteBetaAccount, parseArguments };
