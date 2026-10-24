import { mkdir, lstat, realpath, open, link, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { writingFormatVersion } from './render-note.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value)
  && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(value);
async function directory(path) {
  try { await mkdir(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('NOTE_PATH_NOT_DIRECTORY');
}
async function existingHash(path) {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('NOTE_PATH_NOT_FILE');
  if (stat.size > 500_000) return null; // 大きな追記は読まずに保護し、別名へ保存する。
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { return digest(await handle.readFile('utf8')); } finally { await handle.close(); }
}

// 保存はAI解析と独立。同内容は再利用し、本人の追記がある場合は別名へ保存。
export async function saveWritingNote({ baseDir, site, articleId, analysisId, markdown }) {
  if (!['brain', 'note', 'tips', 'fiction'].includes(site) || !safeId(articleId) || !safeId(analysisId)) throw new Error('INVALID_NOTE_ID');
  if (typeof markdown !== 'string' || !markdown.length || Buffer.byteLength(markdown, 'utf8') > 500_000) throw new Error('INVALID_NOTE_SIZE');
  let root;
  try { root = await realpath(baseDir); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(baseDir, { recursive: true, mode: 0o700 });
    root = await realpath(baseDir);
  }
  // The data root may intentionally point outside the project (for example,
  // outside iCloud Drive). Resolve it before enforcing the no-symlink rule on
  // the per-site and per-article directories below.
  await directory(root);
  await directory(join(root, site));
  const dir = join(root, site, articleId);
  await directory(dir);
  const contentHash = digest(markdown);
  const stem = `${analysisId}--v${writingFormatVersion}`;
  const temporaryPath = join(dir, `.note-${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporaryPath, 'wx', 0o600);
    await handle.writeFile(markdown, 'utf8'); await handle.sync();
    await handle.close(); handle = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      const filename = `${stem}${attempt ? `--${contentHash.slice(0, 12)}${attempt > 1 ? `-${attempt}` : ''}` : ''}.md`;
      const path = join(dir, filename);
      try {
        // 完成したファイルだけを排他的に公開し、同時保存でも未完成の内容を比較しない。
        await link(temporaryPath, path);
        return { status: attempt ? 'saved_alternate' : 'saved', path, contentHash };
      } catch (error) {
        if (error.code !== 'EEXIST') throw new Error('NOTE_WRITE_FAILED');
        if (await existingHash(path) === contentHash) return { status: 'reused', path, contentHash };
      }
    }
    throw new Error('NOTE_SAVE_CONFLICT');
  } finally {
    await handle?.close().catch(() => {});
    await unlink(temporaryPath).catch(() => {});
  }
}
