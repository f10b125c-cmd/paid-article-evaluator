import { access, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { loadPipelineConfig } from '../src/pipeline/evaluate.mjs';

const fail = code => { console.error(JSON.stringify({ status: 'failed', code })); process.exitCode = 1; };
const args = process.argv.slice(2);
if (process.platform !== 'win32' || !/^v24\./.test(process.version)) { fail('WINDOWS_NODE_24_REQUIRED'); }
else if (!['--dry-run', '--install', '--status', '--uninstall'].includes(args[0])
  || args.length !== (args[0] === '--install' && args[1] === '--mac-stopped' ? 2 : 1)) fail('INVALID_INSTALLER_MODE');
else {
  try {
    const cwd = await realpath(process.cwd()), mode = args[0].slice(2);
    if (mode !== 'status' && mode !== 'uninstall') {
      await access(join(cwd, '.app-data/discovery/evaluation-queue.json'), constants.R_OK);
      await access(join(cwd, '.app-data/reports'), constants.R_OK);
      await access(join(cwd, '.codex-runtime/pipeline/state.json'), constants.R_OK);
      await access(join(cwd, '.codex-runtime/pipeline/latest-run.json'), constants.R_OK);
      await access(join(cwd, '.codex-runtime/pipeline/runs'), constants.R_OK);
      await access(join(cwd, '.env.local'), constants.R_OK);
      await access(join(cwd, 'node_modules/wrangler/package.json'), constants.R_OK);
      process.loadEnvFile(join(cwd, '.env.local'));
      const config = await loadPipelineConfig(cwd);
      if (!process.env.ARTICLE_EVALUATOR_NOTIFICATION_THREAD_ID?.trim()) throw new Error('WINDOWS_NOTIFICATION_THREAD_REQUIRED');
      if (!config.codexBinary) throw new Error('CODEX_BINARY_REQUIRED');
      if (mode === 'install') {
        if (args[1] !== '--mac-stopped') throw new Error('MAC_SCHEDULER_STOP_ACK_REQUIRED');
        let lease = null;
        try { lease = JSON.parse(await readFile(join(cwd, '.app-data/operations/run-lease.json'), 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (lease) {
          const heartbeatAt = Date.parse(lease.heartbeatAt);
          if (!Number.isFinite(heartbeatAt)) throw new Error('PIPELINE_LEASE_STATUS_UNCONFIRMED');
          if (Date.now() - heartbeatAt <= 15 * 60_000) throw new Error('PIPELINE_LEASE_ACTIVE');
        }
      }
    }
    const script = join(cwd, 'scripts/windows-pipeline-tasks.ps1');
    if (mode === 'dry-run') {
      console.log(JSON.stringify({ status: 'validated', tasks: 3, schedule: 'hourly; notifications 06:10; retries 07:10-09:10', registration: false }));
    } else {
      let pendingSchedule;
      if (mode === 'install') {
        let schedule;
        try { schedule = JSON.parse(await readFile(join(cwd, '.codex-runtime/pipeline/schedule.json'), 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        const enabledFrom = Number.isFinite(Date.parse(schedule?.enabledFrom)) ? schedule.enabledFrom
          : new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000).toISOString();
        pendingSchedule = { ...(schedule ?? {}), version: 1, enabledFrom,
          label: 'ArticleEvaluator-Pipeline-Hourly', installedAt: new Date().toISOString(), node: process.execPath };
      }
      const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
        '-Mode', mode, '-ProjectPath', cwd, '-NodePath', process.execPath], { encoding: 'utf8', windowsHide: true });
      if (result.error || result.status !== 0) throw new Error('TASK_SCHEDULER_OPERATION_FAILED');
      if (pendingSchedule) {
        const schedulePath = join(cwd, '.codex-runtime/pipeline/schedule.json');
        await mkdir(dirname(schedulePath), { recursive: true });
        const temporary = `${schedulePath}.${randomUUID()}.tmp`;
        await writeFile(temporary, `${JSON.stringify(pendingSchedule, null, 2)}\n`);
        await rename(temporary, schedulePath);
      }
      if (result.stdout) process.stdout.write(result.stdout);
    }
  } catch (error) {
    const code = /^[A-Z0-9_]+$/.test(error.code ?? '') ? error.code : /^[A-Z0-9_]+$/.test(error.message ?? '') ? error.message : 'WINDOWS_INSTALLER_FAILED';
    fail(code);
  }
}
