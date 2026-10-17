import { createRequire } from 'node:module';
import { resolve } from 'node:path';

export function loadPlaywright() {
  const require = createRequire(import.meta.url);
  try {
    return require('playwright');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    const modulesPath = process.env.ARTICLE_READER_NODE_MODULES;
    if (!modulesPath) throw new Error('PLAYWRIGHT_NOT_INSTALLED');
    return require(resolve(modulesPath, 'playwright'));
  }
}
