'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const Mocha = require('mocha');

const siblingEsmLoader = pathToFileURL(
  path.join(__dirname, 'registerSiblingEsmLoader.mjs')
).href;
void import(siblingEsmLoader);

const [file, title] = process.argv.slice(2);
const root = path.resolve(__dirname, '..');
const target = path.resolve(root, file || '');
const relative = path.relative(root, target).split(path.sep).join('/');

if (process.argv.length > 4 || !/^test\/(controllers|helpers|models)\/.+\.unit\.js$/.test(relative) ||
    !fs.statSync(target, { throwIfNoEntry: false })?.isFile() || title === '') {
  console.error('Usage: npm run test:focus -- test/controllers/example.unit.js [literal title fragment]');
  process.exit(2);
}

process.env.NODE_ENV = 'test';
const mocha = new Mocha({ forbidOnly: true });
mocha.addFile(target);
if (title) mocha.fgrep(title);

const runner = mocha.run(failures => {
  if (!failures && !runner.stats.passes) {
    console.error('No passing unit tests. Check the file, title and skipped tests.');
    process.exit(1);
  }
  // Match the full unit runner's --exit for tests that leave handles open.
  process.exit(failures ? 1 : 0);
});
