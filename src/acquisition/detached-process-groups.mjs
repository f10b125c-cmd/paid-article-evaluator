import childProcess from 'node:child_process';

// Playwright starts Chromium in a separate process group. Track those groups so
// a reader terminated during STAGE can still close the browser tree.
export function trackDetachedProcessGroups(module = childProcess) {
  const originalSpawn = module.spawn;
  const groups = new Set();
  const trackedSpawn = function (...args) {
    const child = Reflect.apply(originalSpawn, this, args);
    const options = args.at(-1);
    if (options?.detached && child?.pid) groups.add(child.pid);
    return child;
  };
  module.spawn = trackedSpawn;
  return {
    pids: groups,
    kill(signal = 'SIGKILL') {
      for (const pid of groups) {
        try { process.kill(process.platform === 'win32' ? pid : -pid, signal); }
        catch { /* the process group has already exited */ }
      }
    },
    restore() {
      if (module.spawn === trackedSpawn) module.spawn = originalSpawn;
    },
  };
}
