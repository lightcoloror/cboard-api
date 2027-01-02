import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register } from 'node:module';

const siblingRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../cboard/src'
);
const siblingPrefix = pathToFileURL(siblingRoot).href.replace(/\/?$/, '/');

const loaderSource = `
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const SIBLING_PREFIX = ${JSON.stringify(siblingPrefix)};
const isSibling = url => typeof url === 'string' && url.startsWith(SIBLING_PREFIX);

export async function resolve(specifier, context, nextResolve) {
  if (isSibling(context.parentURL) && specifier.endsWith('.json')) {
    return nextResolve(specifier, {
      ...context,
      importAttributes: { ...context.importAttributes, type: 'json' }
    });
  }
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (
      error &&
      error.code === 'ERR_MODULE_NOT_FOUND' &&
      isSibling(context.parentURL) &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\\.(?:[cm]?js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.js', context);
    }
    throw error;
  }
}

export async function load(url, context, nextLoad) {
  if (isSibling(url) && url.endsWith('.json')) {
    return {
      format: 'json',
      source: fs.readFileSync(fileURLToPath(url), 'utf8'),
      shortCircuit: true
    };
  }
  return nextLoad(url, context);
}
`;

if (fs.existsSync(siblingRoot)) {
  register('data:text/javascript,' + encodeURIComponent(loaderSource));
}
