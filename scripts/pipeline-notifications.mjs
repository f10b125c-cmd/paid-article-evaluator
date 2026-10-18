import { prepareHealthNotifications } from '../src/pipeline/health.mjs';
import { notificationAction } from '../src/pipeline/notifications.mjs';
const option = name => process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
try {
  if (['peek', 'claim'].includes(process.argv[2] ?? 'peek')) await prepareHealthNotifications();
  console.log(JSON.stringify(await notificationAction(process.argv[2] ?? 'peek', {
    id: option('id'), claimId: option('claim-id'), bodySha: option('body-sha'),
    confirmedDelivered: process.argv.includes('--confirmed-delivered'),
    confirmedNotDelivered: process.argv.includes('--confirmed-not-delivered'),
  })));
} catch (error) {
  const code = /^[A-Z][A-Z0-9_]{2,100}$/.test(error.message ?? '') ? error.message : 'NOTIFICATION_STATE_FAILED';
  console.error(JSON.stringify({ status: 'failed', code })); process.exitCode = 1;
}
