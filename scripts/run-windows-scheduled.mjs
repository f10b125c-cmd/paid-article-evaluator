import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';

const cwd = process.cwd();
const kind = process.argv[2];
const command = kind === 'pipeline' ? 'pipeline-run.mjs'
  : ['notifications', 'retries'].includes(kind) ? 'dispatch-pipeline-notifications.mjs' : null;
if (!command) throw new Error('INVALID_SCHEDULED_TASK_KIND');
const directory = join(cwd, '.codex-runtime/pipeline/windows-scheduler');
await mkdir(directory, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const log = join(directory, `${kind}-${stamp}.log`);
const output = createWriteStream(log, { flags: 'a' });
try {
  process.loadEnvFile(join(cwd, '.env.local'));
  const child = spawn(process.execPath, [join(cwd, 'scripts', command)], {
    cwd, env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) stream.pipe(output, { end: false });
  child.once('error', error => {
    output.write(`SCHEDULED_PROCESS_START_FAILED:${error.code ?? 'UNKNOWN'}\n`);
    process.exitCode = 1;
  });
  child.once('close', code => { output.end(); process.exitCode = code ?? 1; });
} catch (error) {
  output.end(`SCHEDULED_STARTUP_FAILED:${error.code ?? 'UNKNOWN'}\n`);
  process.exitCode = 1;
}
