import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { wranglerCommand } from '../src/cloudflare/wrangler-command.mjs';

async function run(command, args) {
  const code = await new Promise((done, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env: process.env });
    child.on('error', reject); child.on('close', done);
  });
  if (code !== 0) throw new Error(`COMMAND_FAILED: ${command} (${code})`);
}
await run(process.execPath, [resolve('scripts/build-cloudflare.mjs')]);
const wrangler = await wranglerCommand();
await run(wrangler.executable, [...wrangler.args, 'deploy']);
