const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { read, save } = require('./store.cjs');

// Only this detached supervisor signals the process group it started. Clients
// never signal a persisted PID, even after a machine reboot or a stale heartbeat.
const dir = process.argv[2];
const job = read(dir);
const { argv, cwd } = job.spec;
const cancelled = () => fs.existsSync(path.join(dir, 'cancel'));
if (cancelled()) {
  save(dir, job, { state: 'cancelled' });
  process.exit(0);
}

const posix = process.platform !== 'win32';
const child = spawn(argv[0], argv.slice(1), { cwd, detached: posix, stdio: ['ignore', 1, 2] });
let stopping = false;
let force;
let escalated = false;
let leaderExit;
let watch;
let heartbeat;

function signal(name) {
  try {
    if (posix) return process.kill(-child.pid, name);
    return child.kill(name);
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    console.error(err.message);
    return undefined;
  }
}

function finish() {
  if (!leaderExit) return;
  // The group can outlive its leader. Keep polling until it is gone or the
  // kernel accepts SIGKILL for the group (orphaned zombies may linger).
  if (stopping && posix && !escalated && signal(0) !== false) return;
  clearInterval(heartbeat);
  clearInterval(watch);
  clearTimeout(force);
  const { code, signalName } = leaderExit;
  const state = stopping ? 'cancelled' : code === 0 ? 'succeeded' : 'failed';
  save(dir, job, {
    state, exitCode: code ?? undefined,
    reason: escalated ? 'SIGKILL' : signalName || (code ? `Exit ${code}` : undefined)
  });
}

child.once('spawn', () => {
  const update = () => save(dir, job, { state: stopping ? 'cancelling' : 'running' });
  update();
  heartbeat = setInterval(update, 5000);
  watch = setInterval(() => {
    if (stopping) return finish();
    if (cancelled()) {
      stopping = true;
      update();
      signal('SIGTERM');
      force = setTimeout(() => {
        escalated = signal('SIGKILL') === true;
        finish();
      }, 5000);
    }
  }, 250);
});

child.once('error', error => {
  console.error(error.message);
  save(dir, job, { state: 'failed', reason: error.message });
});
child.once('exit', (code, signalName) => {
  leaderExit = { code, signalName };
  finish();
});
