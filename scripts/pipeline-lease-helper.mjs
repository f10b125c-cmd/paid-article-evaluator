import { join } from 'node:path';
import { runLease } from '../src/operations/control.mjs';

try {
  const [action, ...extra] = process.argv.slice(2);
  if (!['heartbeat', 'release'].includes(action) || extra.length) throw new Error('INVALID_LEASE_ACTION');
  const lease = JSON.parse(process.env.ARTICLE_PIPELINE_LEASE ?? 'null');
  if (typeof lease?.owner !== 'string' || typeof lease?.leaseId !== 'string') throw new Error('INVALID_RUN_LEASE_INPUT');
  await runLease(action, { owner: lease.owner, leaseId: lease.leaseId, baseDir: join(process.cwd(), '.app-data') });
} catch (error) {
  console.error(JSON.stringify({ code: /^[A-Z_0-9]+$/.test(error.message) ? error.message : 'LEASE_HELPER_FAILED' }));
  process.exitCode = 1;
}
