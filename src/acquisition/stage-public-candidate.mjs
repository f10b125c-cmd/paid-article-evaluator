import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rename, rm, realpath, lstat } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPipelineLease } from '../operations/lease-guard.mjs';
import { runCommand } from '../pipeline/command.mjs';

const hosts = { brain: 'brain-market.com', note: 'note.com', tips: 'tips.jp' };
const readerScript = fileURLToPath(new URL('../../scripts/read-public-candidate.mjs', import.meta.url));
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const fail = code => Object.assign(new Error(code), { code });
const readerStages = new Set(['browser_launch', 'context_setup', 'navigation', 'body_wait', 'boundary_wait',
  'scope_validation', 'image_capture', 'visible_scope_capture']);

export function stagingRootFor({ pipeline = false, cwd = process.cwd() } = {}) {
  return resolve(cwd, '.codex-runtime', pipeline ? 'staging' : 'manual-staging');
}

async function readPublic({ site, url, temporaryDirectory, signal, allowAgeConfirmation = false }) {
  let result;
  try {
    result = await runCommand({ executable: process.execPath, args: [readerScript, site, url, '--capture-all-images',
      ...(process.env.ARTICLE_CAPTURE_PUBLIC_SCOPE === '1' ? ['--capture-visible-scope'] : [])],
      cwd: process.cwd(), timeoutMs: 240_000, maxBytes: 20 * 1024 * 1024, signal, terminationGraceMs: 9_000,
      env: { ...process.env, TMPDIR: temporaryDirectory,
        ARTICLE_READER_AGE_CONFIRM_URL: allowAgeConfirmation ? url : '' },
    });
  } catch { throw fail('READER_PROCESS_FAILED'); }
  if (result.timedOut) {
    let diagnostic;
    try { diagnostic = JSON.parse(result.stderr.trim().split('\n').at(-1)); } catch { /* no structured reader diagnostic */ }
    const error = fail(diagnostic?.code === 'READER_TIMEOUT' ? diagnostic.code : 'READER_TIMEOUT');
    if (readerStages.has(diagnostic?.stage)) error.stage = diagnostic.stage;
    throw error;
  }
  if (result.aborted) throw fail('READER_ABORTED');
  let output;
  try { output = JSON.parse((result.stdout.trim() || result.stderr.trim()).split('\n').at(-1)); }
  catch { throw fail('READER_INVALID_OUTPUT'); }
  if (result.code !== 0 || output.status !== 'extracted') {
    throw Object.assign(fail(output.code ?? 'PUBLIC_READ_FAILED'), { stage: output.stage });
  }
  return output;
}

// Replace the whole article directory so a failed rerun cannot leave an old success manifest.
async function publish(work, destination) {
  await assertPipelineLease();
  const backup = `${work}-previous`;
  let previous = false;
  try { await rename(destination, backup); previous = true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { await rename(work, destination); }
  catch (error) {
    if (previous) await rename(backup, destination);
    throw error;
  }
  if (previous) await rm(backup, { recursive: true, force: true });
}

export async function stagePublicCandidate({ site, url: inputUrl, root, reader = readPublic, signal, cwd = process.cwd() }) {
  await assertPipelineLease();
  if (!Object.hasOwn(hosts, site)) throw fail('UNSUPPORTED_SITE');
  let url;
  try { url = new URL(inputUrl); } catch { throw fail('INVALID_URL'); }
  if (url.protocol !== 'https:' || url.hostname !== hosts[site] || url.username || url.password || url.port || url.hash
    || url.pathname === '/') throw fail('URL_OUTSIDE_ALLOWED_ARTICLE_HOST');
  // Tracking queries do not identify a different article. Match report storage.
  url.search = '';

  const articleId = createHash('sha256').update(`${site}\n${url.href}`).digest('hex');
  root = resolve(root ?? stagingRootFor({ cwd }));
  let ageConfirmationAllowed = false;
  if (root === stagingRootFor({ pipeline: true, cwd })) {
    try {
      const policy = JSON.parse(await readFile(join(cwd, '.codex-runtime/pipeline/age-confirmation-allowlist.json'), 'utf8'));
      ageConfirmationAllowed = Array.isArray(policy.urls) && policy.urls.includes(url.href);
    } catch { /* missing or invalid runtime allowlist means no age confirmation */ }
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const destination = join(root, articleId);
  const lock = join(root, `.${articleId}.lock`);
  const pipelineRunId = process.env.ARTICLE_PIPELINE_RUN_ID ?? null;
  if (pipelineRunId && !/^[a-f0-9-]{36}$/.test(pipelineRunId)) throw fail('INVALID_PIPELINE_RUN_ID');
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') throw fail('STAGE_BUSY'); throw error; }
  let work;
  try {
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, pipelineRunId }), { mode: 0o600 });
    work = await mkdtemp(join(root, `.${articleId}-`));
    if (pipelineRunId) await writeFile(join(work, '.pipeline-owner.json'), JSON.stringify({ pipelineRunId }), { mode: 0o600 });
    const temporaryDirectory = join(work, '.capture-tmp');
    await mkdir(temporaryDirectory, { mode: 0o700 });
    let staged;
    try {
      const article = await reader({ site, url: url.href, temporaryDirectory, signal, allowAgeConfirmation: ageConfirmationAllowed });
      if (article.status !== 'extracted') throw Object.assign(fail(article.code ?? 'PUBLIC_READ_FAILED'), { stage: article.stage });
      if (article.site !== site || article.url !== url.href || !Array.isArray(article.blocks)
        || !article.blocks.every(text => typeof text === 'string')
        || !Number.isSafeInteger(article.imageCount) || article.imageCount < 0
        || !Array.isArray(article.imageCaptures) || article.imageCaptures.length !== article.imageCount)
        throw fail('READER_INVALID_OUTPUT');

      const images = [];
      const temporaryRoot = await realpath(temporaryDirectory);
      for (let ordinal = 0; ordinal < article.imageCount; ordinal++) {
        const capture = article.imageCaptures[ordinal];
        if (capture.ordinal !== ordinal) throw fail('READER_INVALID_OUTPUT');
        if (capture.status === 'unavailable') {
          images.push({ ordinal, captureStatus: 'unavailable', reason: { code: capture.code, stage: capture.stage },
            visuallyRead: false });
          continue;
        }
        if (!Array.isArray(capture.parts) || !capture.parts.length) throw fail('READER_INVALID_OUTPUT');
        const parts = [];
        for (const [index, part] of capture.parts.entries()) {
          const source = await realpath(part.path);
          const rel = relative(temporaryRoot, source);
          if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel) || !(await lstat(part.path)).isFile())
            throw fail('IMAGE_OUTSIDE_CAPTURE_DIRECTORY');
          const bytes = await readFile(source);
          if (!bytes.subarray(0, 8).equals(pngSignature)) throw fail('IMAGE_NOT_PNG');
          const file = `image-${String(ordinal).padStart(3, '0')}-${String(index).padStart(3, '0')}.png`;
          await writeFile(join(work, file), bytes, { mode: 0o600 });
          parts.push({ file, offset: part.offset, height: part.height });
        }
        images.push({ ordinal, captureStatus: 'captured', parts, visuallyRead: false, temporary: true,
          ...(capture.kind ? { kind: capture.kind } : {}) });
      }
      if (!article.blocks.length && !images.some(image => image.captureStatus === 'captured' && image.parts?.length))
        throw fail('PUBLIC_CONTENT_EMPTY');
      staged = { schemaVersion: 1, status: 'staged', articleId, site, url: url.href, resolvedUrl: article.resolvedUrl,
        observedAt: article.observedAt, stagedAt: new Date().toISOString(), boundaryConfirmed: true,
        title: article.title, blocks: article.blocks, priceLabels: article.priceLabels,
        imageCount: article.imageCount, images, coverage: article.coverage, omittedUnits: article.omittedUnits,
        omittedReasons: article.omittedReasons, evidence: article.evidence, ...(article.scopeCapture ? { scopeCapture: article.scopeCapture } : {}),
        ...(pipelineRunId ? { pipelineRunId } : {}) };
      await rm(temporaryDirectory, { recursive: true, force: true });
      await writeFile(join(work, 'article.json'), `${JSON.stringify(staged, null, 2)}\n`, { mode: 0o600 });
      await rm(join(work, '.pipeline-owner.json'), { force: true });
    } catch (error) {
      await rm(work, { recursive: true, force: true });
      await mkdir(work, { mode: 0o700 });
      const failure = { status: 'failed', articleId, site, url: url.href, observedAt: new Date().toISOString(),
        reason: { code: error.code ?? 'STAGE_FAILED', ...(readerStages.has(error.stage) ? { stage: error.stage } : {}) },
        ...(pipelineRunId ? { pipelineRunId } : {}) };
      await writeFile(join(work, 'failure.json'), `${JSON.stringify(failure, null, 2)}\n`, { mode: 0o600 });
      await publish(work, destination);
      return { ...failure, path: join(destination, 'failure.json') };
    }
    await publish(work, destination);
    return { status: 'staged', articleId, path: join(destination, 'article.json'), imageCount: staged.imageCount,
      capturedImageCount: staged.images.filter(image => image.captureStatus === 'captured').length,
      unavailableImageCount: staged.images.filter(image => image.captureStatus === 'unavailable').length,
      partCount: staged.images.flatMap(image => image.parts ?? []).length };
  } finally {
    if (work) await rm(work, { recursive: true, force: true });
    await rm(lock, { recursive: true, force: true });
  }
}
