import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertPipelineLease } from '../operations/lease-guard.mjs';
import { wranglerCommand } from './wrangler-command.mjs';

function responseDiagnostics(stdout) {
  const starts = [...stdout.matchAll(/^\s*\[/gm)].map(match => match.index).reverse();
  let parsedArrayCount = 0, emptyArrayCount = 0, failedItemCount = 0, nonSuccessItemCount = 0;
  for (const start of starts) {
    try {
      const value = JSON.parse(stdout.slice(start));
      if (!Array.isArray(value)) continue;
      parsedArrayCount++;
      if (!value.length) emptyArrayCount++;
      failedItemCount += value.filter(item => item?.success === false).length;
      nonSuccessItemCount += value.filter(item => item?.success !== true).length;
    } catch { /* Record only shape/count information, never raw Wrangler output. */ }
  }
  return { stdoutBytes: Buffer.byteLength(stdout), lineCount: stdout.split('\n').length,
    arrayCandidateCount: starts.length, parsedArrayCount, emptyArrayCount, failedItemCount, nonSuccessItemCount };
}

export function classifyWranglerFailure(error) {
  const evidence = `${String(error?.stderr ?? '')}\n${String(error?.message ?? '')}`;
  if (error?.killed) return 'TIMEOUT';
  if (/10000|401|403|authentication|not logged in|oauth.{0,30}(?:expired|invalid)|CLOUDFLARE_API_TOKEN|wrangler\s+login/i.test(evidence))
    return 'AUTHENTICATION';
  if (/ENOTFOUND|getaddrinfo|DNS/i.test(evidence)) return 'DNS';
  if (/EPERM|EACCES/i.test(evidence)) return 'PERMISSION';
  if (error instanceof SyntaxError) return 'INVALID_RESPONSE';
  return 'REMOTE_COMMAND';
}

export function safeWranglerStderrTail(stderr, { maxBytes = 4096 } = {}) {
  const sanitized = String(stderr ?? '')
    .replace(/(["']?(?:CLOUDFLARE[_-]?API[_-]?TOKEN|CF[_-]?API[_-]?TOKEN|API[_-]?TOKEN|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|CLIENT[_-]?SECRET|SECRET(?:[_-]?ACCESS[_-]?KEY)?|PASSWORD|TOKEN)["']?\s*(?:=|:)\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1[REDACTED]')
    .replace(/((?:--api-token|--access-token|--auth-token)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/((?:authorization\s*:\s*)?bearer\s+)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]');
  const bytes = Buffer.from(sanitized);
  if (bytes.length <= maxBytes) return sanitized;
  return `[stderr末尾${maxBytes}バイト。前方を省略]\n${bytes.subarray(-maxBytes).toString('utf8')}`;
}

export function parseWranglerResponse(stdout) {
  // Wranglerのremote --fileは--json指定でもアップロード進捗を先に出す。
  // 最後までJSONとして解釈でき、全コマンドが成功した配列だけを採用する。
  const starts = [...stdout.matchAll(/^\s*\[/gm)].map(match => match.index).reverse();
  for (const start of starts) {
    try {
      const value = JSON.parse(stdout.slice(start));
      if (Array.isArray(value) && value.length && value.every(item => item.success === true)) return value;
    } catch { /* 進捗表示や内側の配列を結果として採用しない */ }
  }
  throw Object.assign(new SyntaxError('D1_INVALID_RESPONSE'), { diagnostics: responseDiagnostics(stdout) });
}

export async function executeD1(sql, { local = false, cwd = process.cwd() } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'article-d1-verify-'));
  try {
    const path = join(directory, 'query.sql'); await writeFile(path, sql, { mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      await assertPipelineLease({ cwd });
      try {
        const wrangler = await wranglerCommand(cwd);
        const stdout = await new Promise((done, reject) => execFile(wrangler.executable,
          [...wrangler.args, 'd1', 'execute', 'article-evaluator-db', local ? '--local' : '--remote',
            ...(/^\s*SELECT\b/i.test(sql) ? ['--command', sql] : ['--file', path]), '--json', '--yes'],
          { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 60_000 }, (error, output) => error ? reject(error) : done(output)));
        const results = parseWranglerResponse(stdout);
        return results.flatMap(result => result.results ?? []);
      } catch (error) {
        const code = classifyWranglerFailure(error);
        const stderrTail = safeWranglerStderrTail(error.stderr);
        const diagnostics = { ...(error.diagnostics ?? {}), ...(stderrTail ? { wranglerStderrTail: stderrTail } : {}) };
        if (attempt === 1 || code === 'AUTHENTICATION' && process.env.ARTICLE_PIPELINE_LEASE) {
          console.error(JSON.stringify({ code: `D1_COMMAND_FAILED:${code}`, diagnostics }));
          throw Object.assign(new Error(`D1_COMMAND_FAILED:${code}`), { code: `D1_COMMAND_FAILED:${code}`, diagnostics });
        }
        console.error('D1処理を5秒後に同じ方法で1回再試行します。');
        await new Promise(done => setTimeout(done, 5000));
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}
