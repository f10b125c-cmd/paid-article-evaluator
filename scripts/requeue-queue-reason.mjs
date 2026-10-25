import { resolve } from 'node:path';
import { readJSON, atomicJSON } from '../src/operations/batches.mjs';
import { runLease } from '../src/operations/control.mjs';
import { requeueNeedsFix } from '../src/discovery/evaluation-queue.mjs';

const args = process.argv.slice(2);
const reasonArgs = args.filter(arg => arg.startsWith('--reason='));
const includeOpen = args.includes('--include-open');
if (reasonArgs.length !== 1 || args.length !== 1 + Number(includeOpen))
  throw new Error('USAGE: npm run queue:requeue -- --reason=STEP:EVIDENCE [--include-open]');
const evidence = reasonArgs[0].slice('--reason='.length);
const base = resolve('.app-data');
const lease = await runLease('status', { baseDir: base });
if (lease.lease && !lease.expired) throw new Error('PIPELINE_RUNNING_REQUEUE_AFTER_RUN');

const queuePath = resolve(base, 'discovery/evaluation-queue.json');
const queue = await readJSON(queuePath);
if (!queue || !Array.isArray(queue.items)) throw new Error('EVALUATION_QUEUE_MISSING');
const count = requeueNeedsFix(queue, evidence, new Date(), { includeOpen });
if (count === 0) throw new Error('NO_NEEDS_FIX_ARTICLES_FOR_REASON');
await atomicJSON(queuePath, queue);
console.log(`${evidence} の${includeOpen ? '「要修正」または保留中の' : '「要修正」'}${count}件を評価待ちへ戻しました（失敗回数を0にリセット）。`);
