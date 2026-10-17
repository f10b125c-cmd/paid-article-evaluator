import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';

test('Cloudflare build contains every relative browser module imported by app.mjs', async () => {
  execFileSync(process.execPath, ['scripts/build-cloudflare.mjs'], { stdio: 'pipe' });
  const builtFiles = new Set(await readdir('cloudflare/dist'));
  const app = await readFile('cloudflare/dist/app.mjs', 'utf8');
  const imports = [...app.matchAll(/from\s+['"]\.\/([^'"]+)['"]/gu)].map(match => match[1]);

  assert.deepEqual(imports.sort(), ['axis-labels.mjs', 'batch-view.mjs', 'date-groups.mjs', 'display-score.mjs', 'sort-cards.mjs']);
  for (const file of imports) assert.ok(builtFiles.has(file), `missing browser module in Cloudflare assets: ${file}`);
});
