'use strict';
// Local operator tool. No public management endpoint and no automatic deletion.
const fs = require('fs');
const mongoose = require('mongoose');
const { recordSupportReply } = require('../api/helpers/supportRequests');
async function main() {
  const [command, inputPath] = process.argv.slice(2);
  if (!['list', 'show', 'reply'].includes(command) || !inputPath) throw new Error('Usage: node scripts/supportRequests.js list|show|reply <local-input.json>');
  const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  // Explicit URI only; never import db.js (which seeds) or load production env implicitly.
  const uri = process.env.SUPPORT_OPERATOR_MONGO_URI;
  if (!uri) throw new Error('SUPPORT_OPERATOR_MONGO_URI is required');
  await mongoose.connect(uri, { useNewUrlParser: true, useUnifiedTopology: true, useFindAndModify: false, serverSelectionTimeoutMS: 3000 });
  const model = require('../api/models/SupportRequest');
  try {
    if (command === 'list') {
      const filter = { expiresAt: { $gt: new Date() } };
      if (input.status) filter.status = String(input.status);
      const items = await model.find(filter).select('_id kind status revision createdAt expiresAt verifiedAt').sort({ expiresAt: 1 }).limit(50).lean();
      console.log(JSON.stringify({ items }, null, 2));
    } else if (command === 'show') {
      if (typeof input.id !== 'string' || !/^[a-f0-9-]{36}$/.test(input.id)) throw new Error('Invalid ID');
      const item = await model.findOne({ _id: input.id, expiresAt: { $gt: new Date() } }).select('-tokenHash -payloadHash').lean();
      // Explicit single-record inspection. Contains personal data; don't paste output into public logs.
      console.log(JSON.stringify({ item }, null, 2));
    } else {
      const result = await recordSupportReply({ model, ...input });
      console.log(JSON.stringify(result, null, 2));
    }
  } finally { await mongoose.disconnect(); }
}
if (require.main === module) main().catch(() => { console.error('Support operation failed; inspect input/revision/storage privately. No deletion was executed.'); process.exitCode = 1; });
