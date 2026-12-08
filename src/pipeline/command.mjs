import { spawn } from 'node:child_process';

export function terminateProcessTree(pid, signal = 'SIGTERM') {
  if (!Number.isSafeInteger(pid) || pid < 2) return;
  try {
    if (process.platform === 'win32') {
      const child = spawn('taskkill.exe', ['/PID', String(pid), '/T', ...(signal === 'SIGKILL' ? ['/F'] : [])],
        { windowsHide: true, stdio: 'ignore' });
      child.on('error', () => {});
    } else process.kill(-pid, signal);
  } catch { /* already stopped */ }
}

// Each child owns its process group so timeout also stops a browser/evaluator descendant.
export function runCommand({ executable, args = [], cwd = process.cwd(), env = process.env, input, timeoutMs,
  signal: abortSignal, maxBytes = 20 * 1024 * 1024, terminationGraceMs = 2_000, onSpawn, onExit }) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    if (abortSignal?.aborted) return resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false,
      outputLimit: false, aborted: true, elapsedMs: 0 });
    const child = spawn(executable, args, { cwd, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    onSpawn?.(child.pid);
    let stdout = '', stderr = '', bytes = 0, timedOut = false, outputLimit = false, aborted = false, stopping = false,
      settled = false, killTimer, hardStopTimer;
    const kill = signal => terminateProcessTree(child.pid, signal);
    const finish = (code, signal, { closeOutput = false } = {}) => {
      if (settled) return;
      settled = true;
      onExit?.(child.pid);
      clearTimeout(timer); clearTimeout(killTimer); clearTimeout(hardStopTimer);
      abortSignal?.removeEventListener('abort', onAbort);
      if (closeOutput) { child.stdout.destroy(); child.stderr.destroy(); }
      resolve({ code, signal, stdout, stderr, timedOut, outputLimit, aborted, elapsedMs: Date.now() - start });
    };
    const stop = () => {
      if (stopping) return;
      stopping = true; kill('SIGTERM');
      // Give wrappers such as STAGE time to forward TERM and let Playwright
      // close Chromium's separate process group before escalating.
      killTimer = setTimeout(() => kill('SIGKILL'), Math.max(1, terminationGraceMs));
      killTimer.unref();
      // Child `close` waits for every inherited stdio descriptor. A detached
      // grandchild can keep one open after the command itself has exited.
      hardStopTimer = setTimeout(() => finish(null, 'SIGKILL', { closeOutput: true }),
        Math.max(2_000, terminationGraceMs + 2_000));
      hardStopTimer.unref();
    };
    const onAbort = () => { aborted = true; stop(); };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    if (abortSignal?.aborted) onAbort();
    const timer = setTimeout(() => { timedOut = true; stop(); }, Math.max(1, timeoutMs));
    for (const [stream, key] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) stream.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > maxBytes) { if (!outputLimit) { outputLimit = true; stop(); } return; }
      if (key === 'stdout') stdout += chunk; else stderr += chunk;
    });
    child.once('error', error => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(killTimer); clearTimeout(hardStopTimer);
      abortSignal?.removeEventListener('abort', onAbort); reject(error);
    });
    child.once('exit', (code, signal) => {
      // A TERM-exited parent may leave descendants with ignored stdio behind.
      if (stopping) { kill('SIGKILL'); finish(code, signal, { closeOutput: true }); }
    });
    child.once('close', (code, signal) => finish(code, signal));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}
