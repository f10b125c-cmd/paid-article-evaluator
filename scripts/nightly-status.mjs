import { executionStatus } from '../src/operations/execution.mjs';
console.log(JSON.stringify(await executionStatus(process.argv[2] ?? 'status', {
  reason: process.argv.find(a => a.startsWith('--reason='))?.slice('--reason='.length) ?? '',
}), null, 2));
