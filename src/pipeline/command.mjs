import { spawn } from 'node:child_process';

// Each child owns its process group so timeout also stops a browser/evaluator descendant.
export function runCommand({ executable, args = [], cwd = process.cwd(), env = process.env, input, timeoutMs,
  signal: abortSignal, maxBytes = 20 * 1024 * 1024 }) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    if (abortSignal?.aborted) return resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false,
      outputLimit: false, aborted: true, elapsedMs: 0 });
    const child = spawn(executable, args, { cwd, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', bytes = 0, timedOut = false, outputLimit = false, aborted = false, stopping = false, killTimer;
    const kill = signal => { try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, signal); } catch { /* already stopped */ } };
    const stop = () => {
      if (stopping) return;
      stopping = true; kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 2000);
      killTimer.unref();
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
    child.once('error', error => { clearTimeout(timer); clearTimeout(killTimer); abortSignal?.removeEventListener('abort', onAbort); reject(error); });
    child.once('close', (code, signal) => {
      // A TERM-exited parent may leave descendants with ignored stdio behind.
      if (stopping) kill('SIGKILL');
      clearTimeout(timer); clearTimeout(killTimer);
      abortSignal?.removeEventListener('abort', onAbort);
      resolve({ code, signal, stdout, stderr, timedOut, outputLimit, aborted, elapsedMs: Date.now() - start });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}
