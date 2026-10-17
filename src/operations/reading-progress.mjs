import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { canonicalArticleUrl } from '../discovery/model.mjs';
import { atomicJSON, readJSON } from './batches.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const exact = (obj, keys) => obj && !Array.isArray(obj) && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
const short = (s, max) => typeof s === 'string' && s.length <= max;
export async function saveReadingProgress(input, baseDir = resolve('.app-data')) {
  if (!exact(input, ['site', 'url', 'observedAt', 'pageSignature', 'bodyComplete', 'boundaryConfirmed', 'position', 'images', 'inventoryComplete', 'nextAction'])
    || canonicalArticleUrl(input.site, input.url) !== input.url || !/^[a-f0-9]{64}$/.test(input.pageSignature)
    || !Number.isFinite(Date.parse(input.observedAt)) || Date.parse(input.observedAt) > Date.now() + 60_000
    || !['bodyComplete', 'boundaryConfirmed', 'inventoryComplete'].every(k => typeof input[k] === 'boolean')
    || !short(input.position, 200) || !short(input.nextAction, 300) || !Array.isArray(input.images) || input.images.length > 100
    || !input.images.every(img => exact(img, ['key', 'read', 'note']) && /^[a-zA-Z0-9_-]{1,80}$/.test(img.key)
      && typeof img.read === 'boolean' && short(img.note, 300))
    || new Set(input.images.map(img => img.key)).size !== input.images.length) throw new Error('INVALID_READING_PROGRESS');
  const directory = join(baseDir, 'reading-progress'); await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${hash(input.url)}.json`), old = await readJSON(path);
  if (old && Date.parse(old.observedAt) > Date.parse(input.observedAt)) throw new Error('READING_PROGRESS_STALE');
  const oldReads = old?.pageSignature === input.pageSignature ? new Set(old.images.filter(i => i.read).map(i => i.key)) : new Set();
  const added = input.images.filter(img => img.read && !oldReads.has(img.key)).length
    + Number(input.bodyComplete && !(old?.pageSignature === input.pageSignature && old.bodyComplete))
    + Number(Boolean(input.position.trim()) && input.position !== old?.position);
  const next = { ...input, progressUnits: (old?.progressUnits ?? 0) + added,
    pageChanged: Boolean(old && old.pageSignature !== input.pageSignature) };
  await atomicJSON(path, next);
  return { url: next.url, position: next.position, readImages: next.images.filter(i => i.read).length,
    remainingImages: next.inventoryComplete ? next.images.filter(i => !i.read).length : null, progressUnits: next.progressUnits,
    bodyComplete: next.bodyComplete, nextAction: next.nextAction, pageChanged: next.pageChanged };
}
