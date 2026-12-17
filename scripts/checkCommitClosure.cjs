'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { parse } = require('acorn');

const root = path.resolve(__dirname, '..');
const tracked = new Set(execFileSync('git', ['ls-files', '-z', '--', '.'], { cwd: root })
  .toString().split('\0').filter(Boolean));
const visited = new Set();
const problems = new Set();
// The Web/API integration test lives beside a separately tracked Web checkout.
const webRoot = path.resolve(root, '../cboard');
let webTracked;
function isTracked(target) {
  if (tracked.has(target)) return true;
  if (!target.startsWith('../cboard/')) return false;
  if (!webTracked) {
    webTracked = new Set(execFileSync('git', ['ls-files', '-z', '--', '.'], { cwd: webRoot })
      .toString().split('\0').filter(Boolean));
  }
  return webTracked.has(target.slice('../cboard/'.length));
}

function scan(file) {
  if (visited.has(file) || !/\.(?:[cm]?js)$/.test(file)) return;
  visited.add(file);
  const filename = path.join(root, file);
  const resolve = createRequire(filename).resolve;
  const ast = parse(readFileSync(filename, 'utf8'), {
    ecmaVersion: 'latest', sourceType: file.endsWith('.mjs') ? 'module' : 'script',
    allowHashBang: true, locations: true
  });

  function visit(node) {
    if (!node || typeof node !== 'object') return;
    const arg = node.arguments?.[0];
    const callee = node.callee;
    const targetName = arg?.type === 'TemplateLiteral' && arg.expressions.length === 0
      ? arg.quasis[0].value.cooked : arg?.value;
    if (node.type === 'CallExpression' &&
      (callee.name === 'require' || (callee.object?.name === 'require' && callee.property?.name === 'resolve')) &&
      typeof targetName === 'string' && /^\.{1,2}[\\/]/.test(targetName)) {
      const origin = file + ':' + node.loc.start.line + ' -> ' + targetName;
      let target;
      try {
        target = path.relative(root, resolve(targetName)).split(path.sep).join('/');
      } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
        problems.add(origin + ' (cannot resolve)');
      }
      if (target) {
        if (!isTracked(target)) problems.add(origin + ' (untracked: ' + target + ')');
        if (!target.startsWith('../') && !target.split('/').includes('node_modules')) scan(target);
      }
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child?.type) visit(child);
    }
  }

  visit(ast);
}

for (const file of tracked) scan(file);
if (problems.size) {
  for (const problem of [...problems].sort()) console.error(problem);
  process.exitCode = 1;
} else {
  console.log('Commit closure verified for ' + visited.size + ' JavaScript files');
}
