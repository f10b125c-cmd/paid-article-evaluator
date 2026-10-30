import { runManualReevaluation } from '../src/pipeline/manual-reevaluation.mjs';

const args = process.argv.slice(2);
if (args.some(arg => arg !== '--execute')) throw new Error('INVALID_REEVALUATION_ARGUMENTS');
const execute = args.includes('--execute');
const result = await runManualReevaluation({ execute,
  onPlan: plan => { if (execute) console.log(JSON.stringify({ status: 'starting', ...plan })); } });
console.log(JSON.stringify(result));
if (result.status === 'sync_pending' || result.failed > 0) process.exitCode = 1;
