import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export const leaseDurationMs = 15 * 60_000;

// Pipeline children recheck the fencing token before committing local/D1 data.
// Standalone commands retain their existing behavior when no token is supplied.
export async function assertPipelineLease({ cwd = process.cwd(), env = process.env, now = Date.now() } = {}) {
  if (!env.ARTICLE_PIPELINE_LEASE) return;
  let expected, saved;
  try {
    expected = JSON.parse(env.ARTICLE_PIPELINE_LEASE);
    saved = JSON.parse(await readFile(resolve(cwd, '.app-data/operations/run-lease.json'), 'utf8'));
  } catch { throw new Error('RUN_LEASE_NOT_OWNED'); }
  if (typeof expected.owner !== 'string' || typeof expected.leaseId !== 'string'
    || saved.owner !== expected.owner || saved.leaseId !== expected.leaseId) throw new Error('RUN_LEASE_NOT_OWNED');
  const stamp = Date.parse(saved.heartbeatAt);
  if (!Number.isFinite(stamp) || now - stamp > leaseDurationMs) throw new Error('RUN_LEASE_EXPIRED_REACQUIRE_REQUIRED');
}
