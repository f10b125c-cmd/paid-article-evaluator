import { runPipeline, safeFailure } from '../src/pipeline/manager.mjs';
const args = process.argv.slice(2);
try {
  if (!/^v24\./.test(process.version)) throw new Error('NODE_24_REQUIRED');
  if (args.some(arg => !/^--(?:once|max-articles=\d+|stop-after-synced=\d+)$/.test(arg))) throw new Error('INVALID_ARGUMENTS');
  const number = name => { const value = args.find(arg => arg.startsWith(`--${name}=`)); return value ? Number(value.split('=')[1]) : undefined; };
  const result = await runPipeline({ once: args.includes('--once'), maxArticles: number('max-articles'), stopAfterSynced: number('stop-after-synced') });
  console.log(JSON.stringify(result)); if (result.failure) process.exitCode = 1;
} catch (error) { console.error(JSON.stringify({ status: 'failed', code: safeFailure(error) })); process.exitCode = 1; }
