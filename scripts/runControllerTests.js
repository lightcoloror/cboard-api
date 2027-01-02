const { spawnSync } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');

const mochaPath = require.resolve('mocha/bin/mocha');
const siblingEsmLoader = pathToFileURL(
  path.join(__dirname, 'registerSiblingEsmLoader.mjs')
).href;
const cliArgs = process.argv.slice(2);
const unitOnly = cliArgs.includes('--unit');
const forwardedArgs = cliArgs.filter(argument => argument !== '--unit');
const unitPatterns = [
  './test/controllers/**/*.unit.js',
  './test/helpers/**/*.unit.js',
  './test/models/**/*.unit.js'
];
const mochaArgs = [
  '--import',
  siblingEsmLoader,
  mochaPath,
  ...(unitOnly ? unitPatterns : ['./test/controllers']),
  '--exit',
  ...forwardedArgs
];

const result = spawnSync(process.execPath, mochaArgs, {
  env: { ...process.env, NODE_ENV: 'test' },
  stdio: 'inherit'
});

if (result.error) {
  console.error('Unable to start the controller test suite:', result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
