const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { directory, read, save, terminal, validId } = require('./store.cjs');
const slurm = require('./slurm.cjs');

function validate({ name, backend, cwd, argv }) {
  if (typeof name !== 'string' || !name.trim() || !['local', 'slurm'].includes(backend))
    throw new Error('Expected a job name and a local or slurm backend');
  if (!path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory())
    throw new Error('Job cwd must be an absolute directory');
  if (!Array.isArray(argv) || !argv[0] ||
      !argv.every(arg => typeof arg === 'string' && !arg.includes('\0')))
    throw new Error('Expected argv with an executable and string arguments');
}

async function submit(root, spec, { node = process.versions.electron ? 'node' : process.execPath } = {}) {
  validate(spec);
  const id = randomUUID().replaceAll('-', '');
  const dir = directory(root, id);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  const logPath = path.join(dir, 'output.log');
  fs.writeFileSync(logPath, '', { mode: 0o600 });
  const job = save(dir, {
    id, name: spec.name, backend: spec.backend, spec, logPath,
    createdAt: new Date().toISOString(), state: 'queued'
  });
  if (spec.backend === 'slurm') return slurm.submit(dir, job);

  const fd = fs.openSync(logPath, 'a');
  try {
    const worker = spawn(node, [path.join(__dirname, 'runner.cjs'), dir], {
      detached: true, stdio: ['ignore', fd, fd], cwd: dir
    });
    await once(worker, 'spawn');
    worker.unref();
    return read(dir);
  } catch (error) {
    return save(dir, job, { state: 'failed', reason: error.message });
  } finally {
    fs.closeSync(fd);
  }
}

function snapshot(dir) {
  const job = read(dir);
  if (terminal(job)) return job;
  if (job.backend === 'local') {
    if (Date.now() - Date.parse(job.updatedAt) > 30000)
      return { ...job, state: 'unknown', reason: 'No local runner heartbeat for 30s' };
    if (fs.existsSync(path.join(dir, 'cancel'))) return { ...job, state: 'cancelling' };
  }
  return job;
}

async function list(root) {
  if (!path.isAbsolute(root)) throw new Error('Expected an absolute job root');
  if (!fs.existsSync(root)) return [];
  const jobs = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !validId(entry.name)) continue;
    const dir = directory(root, entry.name);
    if (fs.existsSync(path.join(dir, 'job.json'))) jobs.push(snapshot(dir));
  }
  return jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function refresh(root, id) {
  const dir = directory(root, id);
  const job = snapshot(dir);
  if (terminal(job) || job.backend === 'local' || !job.externalId) return job;
  return slurm.refresh(dir, job);
}

async function cancel(root, id) {
  const dir = directory(root, id);
  const job = snapshot(dir);
  if (terminal(job) || job.state === 'cancelling') return job;
  if (job.backend === 'slurm') return slurm.cancel(dir, job);
  fs.writeFileSync(path.join(dir, 'cancel'), '');
  return snapshot(dir);
}

module.exports = { submit, list, refresh, cancel, get: (root, id) => snapshot(directory(root, id)) };
