import { mkdir, copyFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const source = resolve('src/app/public'), dest = resolve('cloudflare/dist');
await mkdir(dest, { recursive: true });
for (const name of ['index.html', 'app.mjs', 'batch-view.mjs', 'date-groups.mjs', 'display-score.mjs', 'sort-cards.mjs', 'style.css', 'favicon.svg', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'site.webmanifest']) await copyFile(join(source, name), join(dest, name));
await copyFile(resolve('src/evaluation/axis-labels.mjs'), join(dest, 'axis-labels.mjs'));
console.log(`Cloudflare用静的ファイルを作成: ${dest}`);
