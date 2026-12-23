const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { read, save, terminal } = require('./store.cjs');

const run = promisify(execFile);
const command = async (name, args) => (await run(name, args, { timeout: 15000 })).stdout.trim();
const tag = job => `bs-${job.id}`;
const cluster = job => job.cluster ? [`--clusters=${job.cluster}`] : [];
const quote = arg => `'${arg.replaceAll("'", "'\\''")}'`;

async function submit(dir, job) {
  const { cwd, argv, resources = {} } = job.spec;
  const script = path.join(dir, 'job.sh');
  fs.writeFileSync(script, `#!/bin/sh\nexec ${argv.map(quote).join(' ')}\n`, { mode: 0o600 });
  const output = job.logPath.replaceAll('%', '%%');
  const args = ['--parsable', `--job-name=${tag(job)}`, `--chdir=${cwd}`,
    `--output=${output}`, `--error=${output}`, '--open-mode=append'];
  const options = { partition: 'partition', gpus: 'gpus', cpus: 'cpus-per-task', time: 'time' };
  for (const [key, option] of Object.entries(options)) {
    const value = resources[key];
    if (key === 'gpus' && value === 0) continue;
    if (value != null && value !== '') args.push(`--${option}=${value}`);
  }
  let reply;
  try {
    reply = await command('sbatch', [...args, script]);
  } catch (error) {
    // A timed out submission might already have reached the controller.
    const state = error.killed || error.signal ? 'unknown' : 'failed';
    return save(dir, job, { state, reason: error.message });
  }
  const match = /^(\d+)(?:;([\w.-]+))?$/.exec(reply);
  if (!match) return save(dir, job, { state: 'unknown', reason: `Unexpected sbatch reply: ${reply}` });
  return save(dir, job, { externalId: match[1], cluster: match[2] });
}

function status(raw, exit) {
  const code = raw.split(/[ +]/)[0];
  const result = /^(\d+):(\d+)$/.exec(exit || '');
  const exitCode = result ? Number(result[1]) : undefined;
  const signal = result && Number(result[2]);
  switch (code) {
    case 'PENDING': case 'CONFIGURING': case 'REQUEUED': case 'RESIZING':
      return { state: 'queued' };
    case 'RUNNING': case 'COMPLETING': case 'STAGE_OUT': case 'SUSPENDED':
      return { state: 'running', reason: code === 'RUNNING' ? undefined : raw };
    case 'CANCELLED':
      return { state: 'cancelled', exitCode, reason: raw };
    case 'COMPLETED':
      if (!exitCode && !signal) return { state: 'succeeded', exitCode: 0 };
      return { state: 'failed', exitCode, reason: `Slurm exit ${exit}` };
    case 'FAILED': case 'TIMEOUT': case 'BOOT_FAIL': case 'NODE_FAIL':
    case 'OUT_OF_MEMORY': case 'DEADLINE': case 'REVOKED':
      return { state: 'failed', exitCode, reason: raw };
    default:
      return { state: 'unknown', reason: raw };
  }
}

// A missing queue row is normal during the handoff to accounting. Never
// substitute a similarly numbered job or an individual step's exit status.
async function query(job) {
  const errors = [];
  const args = [...cluster(job), `--jobs=${job.externalId}`, '--noheader'];
  for (const [cmd, fields] of [
    ['squeue', ['--format=%i|%j|%T']],
    ['sacct', ['--parsable2', '--allocations', '--format=JobIDRaw,JobName%64,State%50,ExitCode']]
  ]) {
    try {
      const out = await command(cmd, [...args, ...fields]);
      for (const row of out.split('\n')) {
        const [id, name, state, exit] = row.trim().split('|').map(s => s.trim());
        if (id === job.externalId && name === tag(job) && state) return status(state, exit);
      }
    } catch (err) {
      errors.push(err.message);
    }
  }
  return { state: 'unknown', reason: errors.join('; ') || 'No matching squeue or sacct record' };
}

async function refresh(dir, job) {
  const result = await query(job);
  const latest = read(dir);
  if (terminal(latest)) return latest;
  if (latest.cancelRequested && ['queued', 'running'].includes(result.state)) result.state = 'cancelling';
  return save(dir, latest, { reason: undefined, ...result });
}

async function cancel(dir, job) {
  if (!job.externalId) throw new Error('No confirmed Slurm ID');
  await command('scancel', [...cluster(job), `--job-name=${tag(job)}`, job.externalId]);
  const latest = read(dir);
  if (terminal(latest)) return latest;
  return save(dir, latest, { state: 'cancelling', cancelRequested: true, reason: undefined });
}

module.exports = { submit, refresh, cancel };
