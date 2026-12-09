'use strict';
const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  _id: String,
  kind: { type: String, required: true },
  message: { type: String, required: true },
  accountEmail: { type: String, default: '' },
  tokenHash: { type: String, required: true },
  payloadHash: { type: String, required: true },
  clientCreatedAt: { type: Date, required: true },
  status: { type: String, default: 'received' },
  revision: { type: Number, default: 1 },
  publicReply: { type: String, default: '' },
  verifiedUserId: { type: String, default: '' },
  verifiedAt: { type: Date, default: null },
  createdAt: { type: Date, required: true },
  updatedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  audit: [{ _id: false, at: Date, operator: String, status: String, note: String, operationId: String, payloadHash: String }]
}, { versionKey: false, strict: 'throw' });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
module.exports = mongoose.models.SupportRequest || mongoose.model('SupportRequest', schema);
