import { mkdir, writeFile, realpath, copyFile, chmod, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { runCommand } from '../src/pipeline/command.mjs';
import { atomicJSON } from '../src/operations/batches.mjs';
import { buildLaunchAgent, launchdLabel, nextHourlyStart, registerLaunchAgent } from '../src/pipeline/launchd.mjs';
try {
  if (!/^v24\./.test(process.version) || process.platform !== 'darwin') throw new Error('MACOS_NODE24_REQUIRED');
  const args = process.argv.slice(2);
  if (args.length !== 1 || !['--dry-run', '--install'].includes(args[0])) throw new Error('INSTALL_OR_DRY_RUN_REQUIRED');
  const cwd = await realpath(process.cwd()), runtime = join(cwd, '.codex-runtime/pipeline');
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  const node = join(runtime, 'bin/node');
  await mkdir(dirname(node), { recursive: true, mode: 0o700 });
  try { await copyFile(process.execPath, node, constants.COPYFILE_EXCL); await chmod(node, 0o700); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const version = await runCommand({ executable: node, args: ['--version'], timeoutMs: 10_000 });
  if (version.code !== 0 || !/^v24\./.test(version.stdout.trim())) throw new Error('MANAGED_NODE24_UNAVAILABLE');
  const artifact = join(runtime, `${launchdLabel}.plist`);
  await writeFile(artifact, buildLaunchAgent({ cwd, node,
    path: `${dirname(node)}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` }), { mode: 0o600 });
  const lint = await runCommand({ executable: '/usr/bin/plutil', args: ['-lint', artifact], timeoutMs: 10_000 });
  if (lint.code !== 0) throw new Error('INVALID_LAUNCHD_PLIST');
  let enabledFrom = nextHourlyStart();
  if (args[0] === '--install') {
    const directory = join(homedir(), 'Library/LaunchAgents'), destination = join(directory, `${launchdLabel}.plist`);
    await mkdir(directory, { recursive: true });
    const result = await registerLaunchAgent({ artifact, destination, uid: process.getuid(), runner: runCommand,
      read: readFile, write: async (target, contents) => { await writeFile(target, contents, { mode: 0o600 }); await chmod(target, 0o600); },
      copy: async (source, target) => { await copyFile(source, target); await chmod(target, 0o600); } });
    if (result.alreadyRegistered) {
      let previous; try { previous = JSON.parse(await readFile(join(runtime, 'schedule.json'), 'utf8')); } catch { /* unconfirmed installation */ }
      if (!Number.isFinite(Date.parse(previous?.enabledFrom))) throw new Error('LAUNCHD_SCHEDULE_UNCONFIRMED');
      enabledFrom = previous.enabledFrom;
    } else await atomicJSON(join(runtime, 'schedule.json'), { version: 1, enabledFrom, label: launchdLabel, installedAt: new Date().toISOString(), node });
  }
  console.log(JSON.stringify({ status: args[0] === '--install' ? 'installed' : 'validated', enabledFrom, artifact }));
} catch (error) { console.error(JSON.stringify({ status: 'failed', code: /^[A-Z_0-9]+$/.test(error.message) ? error.message : 'LAUNCHD_INSTALL_FAILED' })); process.exitCode = 1; }
