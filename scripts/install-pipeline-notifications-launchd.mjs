import { mkdir, writeFile, realpath, copyFile, chmod, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { runCommand } from '../src/pipeline/command.mjs';
import { buildNotificationLaunchAgent, buildNotificationRetryLaunchAgent, notificationLaunchdLabel,
  notificationRetryLaunchdLabel, registerLaunchAgent } from '../src/pipeline/launchd.mjs';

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
  const artifact = join(runtime, `${notificationLaunchdLabel}.plist`);
  const retryArtifact = join(runtime, `${notificationRetryLaunchdLabel}.plist`);
  const path = `${dirname(node)}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  await writeFile(artifact, buildNotificationLaunchAgent({ cwd, node, path }), { mode: 0o600 });
  await writeFile(retryArtifact, buildNotificationRetryLaunchAgent({ cwd, node, path }), { mode: 0o600 });
  for (const candidate of [artifact, retryArtifact]) {
    const lint = await runCommand({ executable: '/usr/bin/plutil', args: ['-lint', candidate], timeoutMs: 10_000 });
    if (lint.code !== 0) throw new Error('INVALID_LAUNCHD_PLIST');
  }
  if (args[0] === '--install') {
    const directory = join(homedir(), 'Library/LaunchAgents'), destination = join(directory, `${notificationLaunchdLabel}.plist`);
    const retryDestination = join(directory, `${notificationRetryLaunchdLabel}.plist`);
    await mkdir(directory, { recursive: true });
    await registerLaunchAgent({ artifact, destination, uid: process.getuid(), label: notificationLaunchdLabel,
      runner: runCommand, read: readFile,
      copy: async (source, target) => { await copyFile(source, target); await chmod(target, 0o600); } });
    await registerLaunchAgent({ artifact: retryArtifact, destination: retryDestination, uid: process.getuid(),
      label: notificationRetryLaunchdLabel,
      runner: runCommand, read: readFile,
      copy: async (source, target) => { await copyFile(source, target); await chmod(target, 0o600); } });
  }
  console.log(JSON.stringify({ status: args[0] === '--install' ? 'installed' : 'validated',
    label: notificationLaunchdLabel, schedule: 'daily 06:10 Asia/Tokyo', artifact,
    retryLabel: notificationRetryLaunchdLabel, retrySchedule: 'daily 07:10, 08:10, 09:10 Asia/Tokyo', retryArtifact }));
} catch (error) {
  console.error(JSON.stringify({ status: 'failed', code: /^[A-Z_0-9]+$/.test(error.message) ? error.message : 'LAUNCHD_INSTALL_FAILED' }));
  process.exitCode = 1;
}
