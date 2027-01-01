'use strict';

const Busboy = require('account-media-busboy');
const { Transform } = require('stream');
const { FILE_LIMIT, INVALID_FILE, MAX_FILE_BYTES, mediaError } = require('./accountMediaStorage');

function accountMediaSwaggerMetadata(metadata) {
  return (req, res, next) => {
    if (req.method !== 'POST' || req.path !== '/media') return metadata(req, res, next);

    // Swagger metadata parses multipart before security. Preserve its route
    // metadata while deferring the body to the bounded, authenticated parser.
    const contentType = req.headers['content-type'];
    delete req.headers['content-type'];
    return metadata(req, res, error => {
      if (contentType !== undefined) req.headers['content-type'] = contentType;
      next(error);
    });
  };
}

function readAccountMedia(req) {
  return new Promise((resolve, reject) => {
    const invalid = () => mediaError(400, INVALID_FILE);
    let parser;
    try {
      if (!/^multipart\/form-data(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
        throw invalid();
      }
      parser = Busboy({
        headers: req.headers,
        limits: { files: 1, fields: 0, parts: 2, fileSize: MAX_FILE_BYTES + 1 }
      });
    } catch (_) {
      reject(invalid());
      return;
    }

    let bytesRead = 0;
    let mimeType;
    let buffered = 0;
    let stopped = false;
    const chunks = [];
    const bounded = new Transform({
      transform(chunk, _encoding, callback) {
        bytesRead += chunk.length;
        callback(bytesRead > MAX_FILE_BYTES + 16 * 1024
          ? mediaError(413, FILE_LIMIT) : null, chunk);
      }
    });

    function stop(error) {
      if (stopped) return;
      stopped = true;
      req.unpipe(bounded);
      bounded.unpipe(parser);
      // File limit events fire inside Busboy's write. Let it finish that
      // callback before destroying the parser and its current file stream.
      queueMicrotask(() => {
        bounded.destroy();
        parser.destroy();
      });
      req.resume();
      reject(error);
    }

    bounded.on('error', stop);
    req.once('aborted', () => stop(invalid()));
    parser.on('error', () => stop(invalid()));
    for (const event of ['fieldsLimit', 'filesLimit', 'partsLimit']) {
      parser.on(event, () => stop(invalid()));
    }
    parser.on('file', (name, stream, info) => {
      stream.on('error', () => stop(invalid()));
      if (name !== 'file' || !info.filename) return stop(invalid());
      mimeType = info.mimeType;
      stream.on('limit', () => stop(mediaError(413, FILE_LIMIT)));
      stream.on('data', chunk => {
        buffered += chunk.length;
        chunks.push(chunk);
      });
    });
    parser.on('close', () => {
      if (stopped) return;
      if (!buffered) return reject(invalid());
      resolve({ mimeType, bytes: Buffer.concat(chunks, buffered) });
    });
    req.pipe(bounded).pipe(parser);
  });
}

module.exports = { accountMediaSwaggerMetadata, readAccountMedia };
