import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export async function wranglerCommand(cwd = process.cwd()) {
  const packagePath = resolve(cwd, 'node_modules/wrangler/package.json');
  const pkg = JSON.parse(await readFile(packagePath, 'utf8'));
  const entry = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.wrangler;
  if (typeof entry !== 'string') throw new Error('WRANGLER_BINARY_NOT_FOUND');
  return { executable: process.execPath, args: [resolve(dirname(packagePath), entry)] };
}
