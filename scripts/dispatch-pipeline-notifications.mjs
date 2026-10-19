import { realpath } from 'node:fs/promises';
import { dispatchPendingNotifications } from '../src/pipeline/notification-dispatch.mjs';
import { loadPipelineConfig } from '../src/pipeline/evaluate.mjs';

try {
  const cwd = await realpath(process.cwd());
  const result = await dispatchPendingNotifications({ cwd, config: await loadPipelineConfig(cwd) });
  console.log(JSON.stringify(result));
} catch (error) {
  const code = /^[A-Z][A-Z0-9_]{2,100}$/.test(error.code ?? error.message ?? '')
    ? (error.code ?? error.message) : 'NOTIFICATION_DISPATCH_FAILED';
  console.error(JSON.stringify({ status: 'failed', code })); process.exitCode = 1;
}
