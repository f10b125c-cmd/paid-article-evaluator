import { runNightWorker, morningDelivery } from '../src/operations/control.mjs';

const option = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const [group, action] = process.argv.slice(2);
// leaseは既存の定期実行に残る旧コマンドの互換入口。UUID指定は引き継がない。
const result = ['worker', 'lease'].includes(group)
  ? await runNightWorker(action)
  : group === 'morning' ? await morningDelivery(action, { claimId: option('claim-id'),
    confirmedNotDelivered: process.argv.includes('--confirmed-not-delivered') })
    : (() => { throw new Error('INVALID_NIGHT_CONTROL_GROUP'); })();
console.log(JSON.stringify(result, null, 2));
