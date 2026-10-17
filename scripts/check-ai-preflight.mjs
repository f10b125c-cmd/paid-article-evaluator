import { readFile } from 'node:fs/promises';
import { checkAiReadiness } from '../src/ai/check-readiness.mjs';

try {
  // ローカル設定にキー本体は保存しない。このコマンドでAPIへ接続しない。
  const config = JSON.parse(await readFile('config/ai-free.local.json', 'utf8'));
  const keyAvailable = Boolean(process.env.GEMINI_API_KEY?.trim());
  const result = checkAiReadiness(config, { keyAvailable, now: new Date().toISOString() });
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'ready_for_connection_trial') process.exitCode = 1;
} catch {
  console.error(JSON.stringify({ status: 'not_ready', reasonCodes: ['AI_CONFIG_MISSING_OR_INVALID'], networkCalls: 0 }));
  process.exitCode = 1;
}
