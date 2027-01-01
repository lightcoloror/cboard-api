const { createBlockBlobFromText } = require('../helpers/blob');
const { locateMedia, storeMedia } = require('../helpers/accountMediaStorage');
const { readAccountMedia } = require('../helpers/accountMediaMultipart');

const BLOB_CONTAINER_NAME = process.env.BLOB_CONTAINER_NAME || 'cblob';
const MAX_MEDIA_UPLOAD_SIZE = 8 * 1024 * 1024;
const SUPPORTED_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'video/mp4',
  'video/webm'
]);

module.exports = {
  uploadMedia,
  uploadAccountMedia,
  getAccountMedia,
  isSupportedMediaUpload
};

function isSupportedMediaUpload(uploadedFile) {
  const mediaType = String(
    uploadedFile && uploadedFile.mimetype ? uploadedFile.mimetype : ''
  )
    .trim()
    .toLowerCase();
  const size = Number(
    uploadedFile && uploadedFile.size !== undefined
      ? uploadedFile.size
      : uploadedFile && uploadedFile.buffer
      ? uploadedFile.buffer.length
      : 0
  );
  return Boolean(
    uploadedFile &&
      SUPPORTED_MEDIA_TYPES.has(mediaType) &&
      Number.isFinite(size) &&
      size > 0 &&
      size <= MAX_MEDIA_UPLOAD_SIZE
  );
}

async function uploadMedia(req, res) {
  if (process.env.CARE_PUBLIC_TRIAL_ENABLED === 'true') {
    res.set('Cache-Control', 'no-store');
    return res.status(403).json({
      code: 'LEGACY_MEDIA_UPLOAD_DISABLED',
      message:
        'Legacy public media uploads are disabled; use patient profile private media.'
    });
  }

  let url = null;

  try {
    const uploadedFile =
      req && req.files && Array.isArray(req.files.file)
        ? req.files.file[0]
        : null;
    if (!isSupportedMediaUpload(uploadedFile)) {
      return res.status(400).json({
        message: 'Unsupported, empty, or oversized media file.'
      });
    }
    const [file, fileUrl] = await createBlockBlobFromText(
      BLOB_CONTAINER_NAME,
      uploadedFile.originalname,
      uploadedFile
    );
    url = fileUrl;
  } catch (err) {
    res.set('Cache-Control', 'no-store');
    return res.status(500).json({
      message: 'ERROR: Unable to upload media file.'
    });
  }
  return res.status(200).json({ url });
}

async function uploadAccountMedia(req, res) {
  if (process.env.CARE_PUBLIC_TRIAL_ENABLED === 'true') return uploadMedia(req, res);
  res.set('Cache-Control', 'no-store');
  try {
    const { bytes, mimeType } = await readAccountMedia(req);
    const id = await storeMedia(process.env.BETA_ACCOUNT_MEDIA_ROOT, String(req.user.id), bytes, mimeType);
    return res.status(200).json({ url: '/api/media/' + id });
  } catch (error) {
    if (error.body) {
      if (!req.complete) res.set('Connection', 'close');
      return res.status(error.status).json(error.body);
    }
    return res.status(500).json({ message: 'ERROR: Unable to upload media file.' });
  }
}

async function getAccountMedia(req, res, next) {
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  try {
    const root = process.env.BETA_ACCOUNT_MEDIA_ROOT;
    const object = root && process.env.CARE_PUBLIC_TRIAL_ENABLED !== 'true' &&
      await locateMedia(root, String(req.user.id), req.swagger.params.mediaId.value);
    if (!object) return res.status(404).json({ message: '媒体文件不存在。' });
    res.type(object.type);
    return res.sendFile(object.filename, { cacheControl: false }, error => {
      if (error) next(error);
    });
  } catch (error) {
    return next(error);
  }
}
