const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const validId = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
const terminal = job => ['succeeded', 'failed', 'cancelled'].includes(job.state);

function directory(root, id) {
  if (!path.isAbsolute(root) || !validId(id)) throw new Error('Invalid job root or ID');
  return path.join(root, id);
}

function read(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8'));
}

function save(dir, job, changes) {
  const next = { ...job, ...changes, updatedAt: new Date().toISOString() };
  const tmp = path.join(dir, `${randomUUID()}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, 'job.json'));
  return next;
}

module.exports = { directory, read, save, terminal, validId };
