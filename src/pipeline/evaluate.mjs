import { access, readFile, writeFile, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify, isDeepStrictEqual } from 'node:util';
import { join, resolve, dirname, relative, isAbsolute, basename } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { validateAndBuildReport } from '../reports/codex-report.mjs';
import { listReports, loadReportStates } from '../reports/report-store.mjs';
import { evaluationCompletion } from '../reports/completion.mjs';
import { runCommand } from './command.mjs';
import { projectComparisonPromptData } from '../project/project-settings.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
export const pipelineError = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
const execFileAsync = promisify(execFile);

async function resolveCodexBinary(binary) {
  // Microsoft Store updates change the versioned WindowsApps directory.
  if (process.platform !== 'win32' || !/[\\/]WindowsApps[\\/]OpenAI\.Codex_/i.test(binary)) return binary;
  try { await access(binary); return binary; } catch { /* Find the current package below. */ }
  // Prefer the stable PATH shim when the configured Store path is stale.
  try {
    await execFileAsync('codex.exe', ['--version'], { windowsHide: true, timeout: 15000, maxBuffer: 65536 });
    return 'codex.exe';
  } catch { /* Fall back to locating the current Store package. */ }
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation'],
    { windowsHide: true, timeout: 15000 });
    const location = stdout.trim();
    if (!location) throw new Error('PACKAGE_NOT_FOUND');
    const current = join(location, 'app', 'resources', 'codex.exe');
    await access(current);
    return current;
  } catch { return binary; } // The startup check records the failure in the run.
}

export async function checkWindowsCodexBinary(binary) {
  if (process.platform !== 'win32') return;
  try {
    await execFileAsync(binary, ['--version'], { windowsHide: true, timeout: 15000, maxBuffer: 65536 });
  } catch (error) {
    throw pipelineError(error.code === 'ENOENT' ? 'CODEX_BINARY_NOT_FOUND' : 'CODEX_BINARY_UNAVAILABLE');
  }
}
export async function loadPipelineConfig(cwd = process.cwd()) {
  const config = JSON.parse(await readFile(join(cwd, 'config/pipeline.json'), 'utf8'));
  const configuredCodexBinary = process.env.ARTICLE_EVALUATOR_CODEX_BINARY?.trim()
    || (process.platform === 'win32' ? 'codex' : config.codexBinary);
  const codexBinary = await resolveCodexBinary(configuredCodexBinary);
  const notificationThreadId = process.env.ARTICLE_EVALUATOR_NOTIFICATION_THREAD_ID?.trim()
    || config.notificationThreadId;
  const windowsOwner = `pipeline-win-${hostname().replace(/[^a-zA-Z0-9_-]/g, '-')}`.slice(0, 100);
  Object.assign(config, {
    codexBinary,
    notificationThreadId,
    workerOwner: process.env.ARTICLE_PIPELINE_WORKER_OWNER?.trim()
      || (process.platform === 'win32' ? windowsOwner : config.workerOwner),
  });
  if (config.version !== 1 || config.model !== 'gpt-6-luna' || typeof config.codexBinary !== 'string'
    || !Number.isInteger(config.maxArticles) || config.maxArticles < 1 || config.maxArticles > 100
    || !Number.isInteger(config.maxRunMs) || config.maxRunMs < 1 || config.maxRunMs > 3_000_000
    || !Number.isInteger(config.syncReserveMs) || config.syncReserveMs < 1 || config.syncReserveMs >= config.maxRunMs
    || !Number.isInteger(config.evaluationTimeoutMs) || config.evaluationTimeoutMs < 1 || config.evaluationTimeoutMs > 600_000
    || config.attemptsPerStep !== 2 || config.maxStagedArticles !== 1
    || !/^[a-zA-Z0-9_-]{8,100}$/.test(config.workerOwner ?? '')
    || !Number.isInteger(config.heartbeatMs) || config.heartbeatMs < 1000 || config.heartbeatMs > 300_000
    || !Number.isInteger(config.watchdogStepMs) || config.watchdogStepMs < 60_000 || config.watchdogStepMs > 900_000
    || !Number.isInteger(config.watchdogArticleMs) || config.watchdogArticleMs < config.watchdogStepMs || config.watchdogArticleMs > 1_800_000
    || config.notificationMode !== 'luna_thread' || !/^[a-f0-9-]{36}$/.test(config.notificationThreadId ?? ''))
    throw pipelineError('INVALID_PIPELINE_CONFIG');
  return config;
}
export function evaluationIdentity(staged, { id, now = new Date() } = {}) {
  if (staged.status !== 'staged' || staged.boundaryConfirmed !== true || !Array.isArray(staged.blocks)
    || (!staged.blocks.length && !staged.images?.some(image => image.captureStatus === 'captured' && image.parts?.length)) || staged.imageCount > 100 || staged.images?.length !== staged.imageCount)
    throw pipelineError('STAGING_SCOPE_UNCONFIRMED');
  if (staged.coverage === 'scoped_visible_text_and_pixels' && (!staged.scopeCapture
    || !['brain', 'note', 'tips'].includes(staged.site) || staged.scopeCapture.site !== staged.site
    || staged.scopeCapture.originalCoverage !== 'partial_visible_text'
    || staged.scopeCapture.resolvedUnits !== staged.scopeCapture.originalOmittedUnits
    || staged.scopeCapture.resolvedUnits < 1
    || Object.values(staged.scopeCapture.originalOmittedReasons ?? {}).reduce((sum, count) => sum + count, 0) !== staged.scopeCapture.resolvedUnits
    || staged.omittedUnits !== 0
    || Object.keys(staged.scopeCapture.originalOmittedReasons ?? {}).some(code => !['fade_overlap', 'clipped_horizontal', 'clipped_vertical'].includes(code))
    || !staged.images.some(image => image.kind === 'visible_public_scope' && image.captureStatus === 'captured' && image.parts?.length)))
    throw pipelineError('STAGING_SCOPE_UNCONFIRMED');
  const priceValues = [...new Set((staged.priceLabels ?? []).map(value => {
    const match = value.match(/^[¥￥]\s*((?:\d{1,3}(?:,\d{3})+)|\d+)$/u);
    return match ? Number(match[1].replaceAll(',', '')) : NaN;
  }))];
  const price = priceValues.length === 1 && Number.isInteger(priceValues[0]) && priceValues[0] > 0 && priceValues[0] <= 1_000_000 ? priceValues[0] : null;
  const unread = staged.images.filter(image => image.captureStatus !== 'captured' || !image.parts?.length).length;
  return { formatVersion: 'codex-report-4', id: id ?? `${staged.site}-${staged.articleId.slice(0, 32)}`,
    article: { site: staged.site, title: staged.title.slice(0, 300), url: staged.url, author: null },
    evaluatedAt: now.toISOString(), source: { scopeStatus: ['scoped_visible_text', 'scoped_visible_text_and_pixels'].includes(staged.coverage) ? 'verified_public' : 'partial',
      offerType: 'single_article', priceJPY: price, currency: price === null ? null : 'JPY',
      priceObservedAt: price === null ? null : staged.observedAt, unreadImageCount: unread, mediaImpact: unread ? 'unknown' : 'none' },
    evaluationOrigin: 'codex', purchasedContentRead: false };
}
export function classifyEvaluationFailure(result) {
  const events = result.stdout.trim().split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  const errors = events.filter(event => event.type === 'error' || event.type === 'turn.failed');
  // Article/model text in successful event items is not evidence of an auth error.
  const text = result.stderr + (events.length ? errors.map(event => JSON.stringify(event.error ?? event.message ?? '')).join('\n') : result.stdout);
  if (result.timedOut) return 'EVALUATION_TIMEOUT';
  if (result.outputLimit) return 'EVALUATION_OUTPUT_LIMIT';
  if (/invalid.*schema|schema.*(?:invalid|unsupported|error)|regular expression|regex.*(?:complex|unsupported)/i.test(text)) return 'EVALUATION_SCHEMA_REJECTED';
  if (/model.*(?:not supported|not found|not available)|unsupported.*model/i.test(text)) return 'MODEL_UNAVAILABLE';
  if (/usage.limit|usage_limit|quota|rate.limit|rate_limit|too many requests|429/i.test(text)) return 'USAGE_LIMIT';
  if (/authentication|unauthorized|invalid.api.key|token.*expired|401|not logged in/i.test(text)) return 'AUTHENTICATION';
  return 'EVALUATION_FAILED';
}
function safeFailureDiagnostic(stderr) {
  return String(stderr ?? '')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/((?:authorization|cookie|api[_ -]?key|access[_ -]?token|refresh[_ -]?token)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|key|code|signature)=)[^&\s]+/gi, '$1[REDACTED]')
    .slice(-1200);
}
function restoreIdentity(input, expected) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw pipelineError('EVALUATION_OUTPUT_INVALID');
  const mismatches = [];
  for (const [key, value] of Object.entries(expected)) {
    if (!isDeepStrictEqual(input[key], value)) mismatches.push(key);
    // These fields come from the staged source and local policy. The model
    // evaluates content; it is not authoritative for article identity or scope.
    input[key] = structuredClone(value);
  }
  return mismatches;
}
export async function evaluateStaged({ stagedPath, cwd = process.cwd(), config, runner = runCommand, timeoutMs,
  stagingRoot, forceReevaluation = false }) {
  cwd = await realpath(cwd);
  config ??= await loadPipelineConfig(cwd);
  const path = await realpath(resolve(cwd, stagedPath));
  const root = await realpath(stagingRoot ?? join(cwd, '.codex-runtime/staging'));
  const rel = relative(root, path);
  if (rel.startsWith('..') || isAbsolute(rel) || basename(path) !== 'article.json') throw pipelineError('STAGING_OUTSIDE_ROOT');
  const stagedText = await readFile(path, 'utf8'), staged = JSON.parse(stagedText);
  if (basename(dirname(path)) !== staged.articleId || staged.articleId !== digest(`${staged.site}\n${staged.url}`)) throw pipelineError('STAGING_ID_MISMATCH');
  const stagedUrl = new URL(staged.url);
  if (stagedUrl.search || stagedUrl.hash) throw pipelineError('NON_CANONICAL_STAGED_URL');
  const found = (await listReports(join(cwd, '.app-data'))).find(report => report.article.url === staged.url);
  // Bind completion to the exact version seen before the model starts. A later
  // hash would authorize overwriting changes made while evaluation was running.
  const existingText = found ? await readFile(join(cwd, '.app-data/reports', `${found.id}.json`), 'utf8') : null;
  const existing = existingText === null ? null : JSON.parse(existingText);
  if (existing && (existing.id !== found.id || existing.article?.url !== staged.url)) throw pipelineError('REPORT_REVISION_STALE');
  const expectedSha256 = existingText === null ? undefined : digest(existingText);
  if (existing && evaluationCompletion(existing).complete && !forceReevaluation) {
    const state = (await loadReportStates([existing], join(cwd, '.app-data'))).get(existing.id);
    if (state.revisionInProgress) throw pipelineError('REPORT_REVISION_IN_PROGRESS');
    if (state.artifactsComplete) return { status: 'already_saved', id: existing.id, stagedPath: path };
    // Repair missing Markdown from the saved evaluation without another model call.
    const schema = JSON.parse(await readFile(join(cwd, 'config/evaluation-output.schema.json'), 'utf8'));
    const savedInput = Object.fromEntries(Object.keys(schema.properties).map(key => [key, existing[key]]));
    const incoming = join(cwd, '.codex-runtime/incoming');
    await mkdir(incoming, { recursive: true, mode: 0o700 });
    const inputPath = join(incoming, `${existing.id}.json`);
    await writeFile(inputPath, JSON.stringify(savedInput, null, 2) + '\n', { mode: 0o600 });
    return { status: 'evaluated', id: existing.id, inputPath, stagedPath: path, expectedSha256, repairOnly: true, publicComplete: true };
  }
  const identity = evaluationIdentity(staged, { id: existing?.id });
  // Scope and image completeness are source facts, so reject an incomplete
  // stage before spending model tokens, whether or not a report exists yet.
  if (identity.source.scopeStatus !== 'verified_public') throw pipelineError('PUBLIC_SCOPE_UNCONFIRMED');
  if (identity.source.unreadImageCount !== 0) throw pipelineError('PUBLIC_IMAGES_UNCONFIRMED');
  const imagePaths = [], imageInventory = [];
  for (const image of staged.images) {
    const attached = [];
    if (image.captureStatus === 'captured') for (const part of image.parts ?? []) {
      if (!/^image-\d{3}-\d{3}\.png$/.test(part.file)) throw pipelineError('INVALID_IMAGE_PATH');
      const imagePath = await realpath(join(dirname(path), part.file));
      if (dirname(imagePath) !== dirname(path)) throw pipelineError('INVALID_IMAGE_PATH');
      const bytes = await readFile(imagePath);
      if (!bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw pipelineError('IMAGE_NOT_PNG');
      imagePaths.push(imagePath); attached.push(imagePaths.length);
    }
    imageInventory.push({ ordinal: image.ordinal, attachedImageNumbers: attached, unavailable: !attached.length,
      ...(image.kind ? { kind: image.kind } : {}) });
  }
  const incoming = join(cwd, '.codex-runtime/incoming');
  const metricsDir = join(cwd, '.codex-runtime/pipeline/evaluations');
  await mkdir(incoming, { recursive: true, mode: 0o700 }); await mkdir(metricsDir, { recursive: true, mode: 0o700 });
  const [prompt, settings] = await Promise.all([
    readFile(join(cwd, 'config/evaluation-prompt.md'), 'utf8'),
    readFile(join(cwd, 'config/project-evaluation.json'), 'utf8').then(JSON.parse),
  ]);
  if ([...prompt].length > 8000) throw pipelineError('EVALUATION_PROMPT_TOO_LONG');
  const payload = { identity, images: imageInventory, blocks: staged.blocks.map((text, i) => ({ id: `B${i + 1}`, text })),
    omittedUnits: staged.omittedUnits, omittedReasons: staged.omittedReasons,
    projectComparisonSettings: projectComparisonPromptData(settings) };
  const comparisonInstruction = `\n\n登録済みの比較設定は以下のprojectComparisonSettingsです。knownKnowledgeDeclared=falseは未回答、trueかつ空配列は本人回答の「既知知識なし」です。learningGapsDeclaredも同様に扱います。F1はpriority=highestを現在の最優先課題として、next/futureと区別してください。F4とPO2は各登録項目と無料部分・有料部分の提供予定を照合し、理由に照合した項目名を示してください。既知知識に含まれる内容の繰り返しはF4で新規性を加点せず、学習課題の提供予定が確認できないPO2はtrueにしないでください。\n`;
  const input = `${prompt}${comparisonInstruction}\n<article_data>\n${JSON.stringify(payload)}\n</article_data>\n`;
  // Codex CLI writes inside its own sandbox. .codex-runtime may be a symlink
  // to Application Support, which the CLI cannot traverse for -o output files.
  const outputDirectory = await mkdtemp(join(tmpdir(), 'article-evaluator-codex-'));
  const output = join(outputDirectory, `${identity.id}-${randomUUID()}.json`);
  const args = ['exec', '--ephemeral', '--ignore-user-config', '-s', 'read-only', '-m', config.model,
    '-c', 'web_search="disabled"',
    '--disable', 'apps', '--disable', 'plugins', '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'memories',
    '--skip-git-repo-check', '-C', cwd, '--output-schema', join(cwd, 'config/evaluation-output.schema.json'), '-o', output, '--json',
    ...imagePaths.flatMap(file => ['-i', file]), '-'];
  let result, metrics;
  try {
    try {
      result = await runner({ executable: config.codexBinary, args, cwd, input,
        timeoutMs: Math.min(config.evaluationTimeoutMs, timeoutMs ?? config.evaluationTimeoutMs) });
    } catch (error) {
      if (error.code === 'ENOENT') throw pipelineError('CODEX_BINARY_NOT_FOUND');
      throw error;
    }
    const events = result.stdout.trim().split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    metrics = { model: config.model, cli: config.codexBinary, elapsedMs: result.elapsedMs, stageSha256: digest(stagedText),
      promptCharacters: [...prompt].length, attachedImages: imagePaths.length, stagedImageCount: staged.imageCount,
      sessionId: events.find(event => event.type === 'thread.started')?.thread_id ?? null,
      usage: events.find(event => event.type === 'turn.completed')?.usage ?? null,
      failureClass: result.code === 0 ? null : classifyEvaluationFailure(result),
      ...(result.code !== 0 && result.stderr ? { failureDiagnostic: safeFailureDiagnostic(result.stderr) } : {}),
      errors: events.filter(event => event.type === 'error' || event.type === 'turn.failed').map(event => {
        let message = event.message ?? event.error?.message ?? '';
        try { const parsed = JSON.parse(message); return { status: parsed.status ?? null, type: parsed.error?.type ?? parsed.type ?? null,
          code: parsed.error?.code ?? null, schemaError: /schema|pattern|regex/i.test(parsed.error?.message ?? '') }; }
        catch { return { code: /stream|disconnect|reconnect/i.test(message) ? 'STREAM_DISCONNECTED' : 'CLI_ERROR' }; }
      }) };
    await writeFile(join(metricsDir, `${identity.id}.json`), JSON.stringify(metrics, null, 2) + '\n', { mode: 0o600 });
    if (result.code !== 0 || result.timedOut || result.outputLimit) throw pipelineError(classifyEvaluationFailure(result));
    if (events.some(event => /command_execution|mcp_tool_call|web_search|tool_call/.test(`${event.type ?? ''} ${event.item?.type ?? ''}`)))
      throw pipelineError('EVALUATOR_USED_TOOLS');
    const evaluated = JSON.parse(await readFile(output, 'utf8'));
    metrics.identityMismatches = restoreIdentity(evaluated, identity);
    await writeFile(output, JSON.stringify(evaluated, null, 2) + '\n', { mode: 0o600 });
    await writeFile(join(metricsDir, `${identity.id}.json`), JSON.stringify(metrics, null, 2) + '\n', { mode: 0o600 });
    try { validateAndBuildReport(evaluated, settings); }
    catch (error) {
      // Keep one rejected evaluation per article for diagnosis; never print its content to logs.
      await writeFile(join(metricsDir, `${identity.id}-rejected.json`), JSON.stringify(evaluated, null, 2) + '\n', { mode: 0o600 });
      throw error;
    }
    const inputPath = join(incoming, `${identity.id}.json`);
    await rename(output, inputPath);
    return { status: 'evaluated', id: identity.id, inputPath, stagedPath: path, metrics, expectedSha256,
      publicComplete: evaluationCompletion(evaluated).complete };
  } catch (error) { if (metrics) error.metrics = metrics; throw error; }
  finally { await rm(outputDirectory, { recursive: true, force: true }); }
}
export async function saveEvaluated({ evaluation, cwd = process.cwd(), runner = runCommand, timeoutMs = 60_000,
  reevaluateComplete = false }) {
  cwd = await realpath(cwd);
  if (evaluation.status === 'already_saved') {
    await rm(dirname(evaluation.stagedPath), { recursive: true, force: true });
    return { status: 'already_saved', id: evaluation.id };
  }
  const result = await runner({ executable: process.execPath, cwd,
    args: [join(cwd, 'scripts/save-codex-report.mjs'), evaluation.inputPath,
      ...(evaluation.expectedSha256 ? [evaluation.repairOnly ? '--repair' : reevaluateComplete ? '--reevaluate-complete' : '--complete',
        `--expected-sha256=${evaluation.expectedSha256}`] : [])], timeoutMs });
  let saved; try { saved = JSON.parse((result.stdout.trim() || result.stderr.trim()).split('\n').at(-1)); }
  catch { throw pipelineError('SAVE_INVALID_RESPONSE'); }
  if (result.code !== 0) throw pipelineError(saved.code ?? 'SAVE_FAILED');
  await rm(dirname(evaluation.stagedPath), { recursive: true, force: true });
  return saved;
}
