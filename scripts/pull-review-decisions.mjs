import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { canonicalArticleUrl } from '../src/discovery/model.mjs';
import { applyReviewDecision } from '../src/discovery/evaluation-queue.mjs';
import { assertPipelineLease } from '../src/operations/lease-guard.mjs';
import { wranglerCommand } from '../src/cloudflare/wrangler-command.mjs';

export function parseWranglerReviewRows(output) {
  const result = JSON.parse(output.trim());
  const rows = Array.isArray(result) ? result.flatMap(entry => entry?.results ?? []) : result?.results ?? [];
  const value = rows.find(row => typeof row?.value === 'string')?.value;
  if (!value) return {};
  const decisions = JSON.parse(value);
  return decisions && typeof decisions === 'object' && !Array.isArray(decisions) ? decisions : {};
}

const local = process.argv.includes('--local');
const queuePath = resolve('.app-data/discovery/evaluation-queue.json');
let queue;
try { queue = JSON.parse(await readFile(queuePath, 'utf8')); }
catch (error) { if (error.code === 'ENOENT') { console.log('評価キューがありません。'); process.exit(0); } throw error; }

const sql = "SELECT value FROM app_meta WHERE key = 'review_decisions';";
const wrangler = await wranglerCommand();
const childOutput = await new Promise((done, reject) => {
  const child = spawn(wrangler.executable, [...wrangler.args,
    'd1', 'execute', 'article-evaluator-db', local ? '--local' : '--remote', '--json', '--command', sql, '--yes',
  ], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', code => {
    if (code === 0) return done(stdout);
    const reason = /authentication|unauthorized|10000|401|403|token.*expired/i.test(stderr) ? 'AUTHENTICATION'
      : /ENOTFOUND|getaddrinfo|DNS/i.test(stderr) ? 'DNS' : /EPERM|EACCES/i.test(stderr) ? 'PERMISSION' : 'REMOTE_COMMAND';
    reject(new Error(`D1_COMMAND_FAILED:${reason}`));
  });
});
const decisions = parseWranglerReviewRows(childOutput);
const runAt = new Date().toISOString();
let applied = 0;
for (const [url, value] of Object.entries(decisions)) {
  const site = ['brain', 'note', 'tips'].find(candidate => canonicalArticleUrl(candidate, url) === url);
  if (!site || !value || !['needed', 'unneeded'].includes(value.decision)
    || typeof value.decidedAt !== 'string' || !Number.isFinite(Date.parse(value.decidedAt))) continue;
  const target = queue.items.find(item => item.url === url && item.site === site && ['pending', 'needs_review'].includes(item.status));
  if (!target) continue;
  applyReviewDecision(queue, url, value.decision, value.decidedAt || runAt);
  applied++;
}
if (applied) {
  const directory = resolve('.app-data/discovery');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${queuePath}.tmp-${process.pid}`;
  await assertPipelineLease();
  await writeFile(temporary, `${JSON.stringify(queue, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, queuePath);
}
console.log(`保留箱の判断を取り込みました: ${applied}件`);
