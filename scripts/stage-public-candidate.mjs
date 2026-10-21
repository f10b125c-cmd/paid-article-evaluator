// Stage one article without updating the production queue, reading progress, reports, or D1.
import { stagePublicCandidate } from '../src/acquisition/stage-public-candidate.mjs';

const [site, url, ...extra] = process.argv.slice(2);
if (!site || !url || extra.length) {
  console.error(JSON.stringify({ status: 'failed', reason: { code: 'INVALID_ARGUMENTS',
    usage: 'npm run stage:public -- brain|note|tips https://<site>/<article-path>' } }));
  process.exitCode = 2;
} else {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on('SIGTERM', abort);
  process.on('SIGINT', abort);
  try {
    const result = await stagePublicCandidate({ site, url, signal: controller.signal });
    (result.status === 'staged' ? console.log : console.error)(JSON.stringify(result));
    if (result.status !== 'staged') process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ status: 'failed', reason: { code: error.code ?? 'STAGE_FAILED' } }));
    process.exitCode = 1;
  } finally {
    process.off('SIGTERM', abort);
    process.off('SIGINT', abort);
  }
}
