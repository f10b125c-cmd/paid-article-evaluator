import { verifyRemoteReports } from '../src/pipeline/sync.mjs';
try {
  const ids = process.argv.slice(2).filter(arg => arg.startsWith('--id=')).map(arg => arg.slice(5));
  if (!ids.length || ids.length > 1000) throw new Error('INVALID_SYNC_IDS');
  console.log(JSON.stringify(await verifyRemoteReports({ ids, local: process.argv.includes('--local') })));
} catch (error) {
  const raw = error.code ?? error.message;
  const code = /^[A-Z][A-Z0-9_:.-]{2,180}$/.test(raw ?? '') ? raw : 'SYNC_VERIFICATION_FAILED';
  console.error(JSON.stringify({ status: 'failed', code })); process.exitCode = 1;
}
