'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { promises: files } = fs;

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_ACCOUNT_BYTES = 150 * 1024 * 1024;
const ACCOUNT_ID = /^[a-f0-9]{24}$/;
const MEDIA_ID = /^([a-f0-9-]{36})\.([a-z0-9]+)$/;
const TYPES = new Map([
  ['png', 'image/png'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'],
  ['webp', 'image/webp'], ['mp3', 'audio/mpeg'], ['aac', 'audio/aac'],
  ['ogg', 'audio/ogg'], ['wav', 'audio/wav'], ['m4a', 'audio/mp4'],
  ['weba', 'audio/webm'], ['mp4', 'video/mp4'], ['webm', 'video/webm']
]);

const FILE_LIMIT = { code: 'MEDIA_FILE_TOO_LARGE', message: '单个文件不能超过 5 MB' };
const QUOTA_LIMIT = { code: 'MEDIA_QUOTA_EXCEEDED', message: '此账号的媒体存储已达到 150 MB 上限' };
const INVALID_FILE = { code: 'MEDIA_INVALID_FILE', message: '请上传一个受支持的图片、音频或视频文件。' };

function mediaError(status, body) {
  return Object.assign(new Error(body.message), { status, body });
}

function fileType(bytes, declared) {
  const hex = bytes.subarray(0, 8).toString('hex');
  const ascii = (start, end) => bytes.toString('ascii', start, end);
  const riff = ascii(0, 4) === 'RIFF';
  const signatures = {
    png: hex === '89504e470d0a1a0a',
    jpeg: hex.startsWith('ffd8ff'),
    gif: ['GIF87a', 'GIF89a'].includes(ascii(0, 6)),
    webp: riff && ascii(8, 12) === 'WEBP',
    wav: riff && ascii(8, 12) === 'WAVE',
    ogg: ascii(0, 4) === 'OggS',
    mp3: ascii(0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe6) === 0xe2),
    aac: bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0,
    m4a: bytes.length >= 12 && ascii(4, 8) === 'ftyp',
    mp4: bytes.length >= 12 && ascii(4, 8) === 'ftyp',
    weba: hex.startsWith('1a45dfa3') && bytes.subarray(4, 256).includes(Buffer.from('webm')),
    webm: hex.startsWith('1a45dfa3') && bytes.subarray(4, 256).includes(Buffer.from('webm'))
  };
  for (const [extension, type] of TYPES) {
    if (type === declared && signatures[extension]) return extension;
  }
  throw mediaError(400, INVALID_FILE);
}

function accountDirectory(root, id) {
  if (typeof id !== 'string' || !ACCOUNT_ID.test(id)) {
    throw new Error('Invalid account media owner');
  }
  return path.join(root, id);
}

function validateMediaRoot(root, { create = false } = {}) {
  if (!path.isAbsolute(root) || path.resolve(root) !== root || path.dirname(root) === root) {
    throw new Error('BETA_ACCOUNT_MEDIA_ROOT must be an absolute, normalized directory');
  }
  if (create && !fs.existsSync(root)) fs.mkdirSync(root, { mode: 0o700 });
  if (!fs.lstatSync(root).isDirectory() || fs.realpathSync(root) !== root) {
    throw new Error('BETA_ACCOUNT_MEDIA_ROOT must be a real directory');
  }
  fs.accessSync(root, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  return root;
}

// Beta serves this volume from one API process. Shared workers need a
// cross-process quota reservation before accepting uploads to this volume.
const queues = new Map();
async function serializeAccountWrite(directory, write) {
  const pending = (queues.get(directory) || Promise.resolve()).then(write);
  const tail = pending.catch(() => {});
  queues.set(directory, tail);
  try {
    return await pending;
  } finally {
    if (queues.get(directory) === tail) queues.delete(directory);
  }
}

async function storeMedia(root, owner, bytes, declaredType) {
  if (bytes.length > MAX_FILE_BYTES) throw mediaError(413, FILE_LIMIT);
  const extension = fileType(bytes, declaredType);
  const directory = accountDirectory(root, owner);
  return serializeAccountWrite(directory, async () => {
    await files.mkdir(directory, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (await files.realpath(directory) !== directory) throw new Error('Invalid account media directory');
    let used = 0;
    for (const entry of await files.readdir(directory, { withFileTypes: true })) {
      if (entry.isFile() && MEDIA_ID.test(entry.name)) {
        used += (await files.stat(path.join(directory, entry.name))).size;
      } else if (entry.isFile() && entry.name.startsWith('.upload-')) {
        // Account writes are serialized. A staged file present here is from a stopped write.
        await files.unlink(path.join(directory, entry.name));
      }
    }
    if (used + bytes.length > MAX_ACCOUNT_BYTES) throw mediaError(413, QUOTA_LIMIT);

    const id = randomUUID() + '.' + extension;
    const staged = path.join(directory, '.upload-' + id);
    try {
      await files.writeFile(staged, bytes, { flag: 'wx', mode: 0o600 });
      await files.rename(staged, path.join(directory, id));
    } catch (error) {
      await files.unlink(staged).catch(() => {});
      throw error;
    }
    return id;
  });
}

async function locateMedia(root, owner, id) {
  const match = MEDIA_ID.exec(id);
  const type = match && TYPES.get(match[2]);
  if (!type) return null;
  const directory = accountDirectory(root, owner);
  const filename = path.join(directory, id);
  try {
    if (await files.realpath(directory) !== directory) return null;
    const info = await files.lstat(filename);
    return info.isFile() && info.nlink === 1 ? { filename, type } : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

module.exports = {
  FILE_LIMIT, INVALID_FILE, MAX_FILE_BYTES, MAX_ACCOUNT_BYTES,
  accountDirectory, locateMedia, mediaError, storeMedia, validateMediaRoot
};
