import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import jobs from '../jobs/index.cjs';

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain jobs '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(root, id, state) {
  for (let i = 0; i < 150; i++) {
    const job = await jobs.refresh(root, id);
    if (job.state === state) return job;
    await sleep(40);
  }
  assert.fail(`Expected ${state}: ${JSON.stringify(await jobs.list(root))}`);
}

test('job survives submitter exit, writes both streams and persists nonzero exit', async t => {
  const root = workspace(t);
  const spec = {
    backend: 'local', cwd: root, name: 'disconnect',
    argv: [process.execPath, '-e', `
      setTimeout(() => process.exit(99), 8000);
      setInterval(() => {
        if (require('node:fs').existsSync('client-exited')) {
          console.log('stdout'); console.error('stderr'); process.exit(7);
        }
      }, 30);
    `]
  };
  const modulePath = fileURLToPath(new URL('../jobs/index.cjs', import.meta.url));
  const reply = execFileSync(process.execPath, ['-e', `
    const [modulePath, root, spec] = process.argv.slice(1);
    require(modulePath).submit(root, JSON.parse(spec)).then(job => console.log(job.id));
  `, modulePath, root, JSON.stringify(spec)], { timeout: 4000 });
  const id = reply.toString().trim();
  fs.writeFileSync(path.join(root, 'client-exited'), '');
  const job = await waitFor(root, id, 'failed');
  assert.equal(job.exitCode, 7);
  assert.deepEqual(job.spec, spec);
  assert.match(fs.readFileSync(job.logPath, 'utf8'), /stdout\nstderr/);
  assert.deepEqual(await jobs.list(root), [job]);
  assert.deepEqual(await jobs.cancel(root, id), job);
});

test('cancel live job through runner, reject invalid IDs, report spawn errors', async t => {
  const root = workspace(t);
  const spec = { backend: 'local', cwd: root, name: 'cancel', argv: [process.execPath, '-e', 'setTimeout(()=>{}, 8000)'] };
  const { id } = await jobs.submit(root, spec, { node: 'node' });
  await waitFor(root, id, 'running');
  await jobs.cancel(root, id);
  await waitFor(root, id, 'cancelled');
  await assert.rejects(jobs.cancel(root, '..'), /Invalid/);
  const missing = await jobs.submit(root, { ...spec, argv: [path.join(root, 'missing')] });
  assert.match((await waitFor(root, missing.id, 'failed')).reason, /ENOENT/);
  const ok = await jobs.submit(root, { ...spec, argv: [process.execPath, '-e', ''] });
  assert.equal((await waitFor(root, ok.id, 'succeeded')).exitCode, 0);
});

test('POSIX cancellation outlives a group leader when its worker ignores SIGTERM',
  { skip: process.platform === 'win32' }, async t => {
    const root = workspace(t);
    const worker = `
      process.on('SIGTERM', () => console.log('ignored'));
      console.log('ready');
      setInterval(() => console.log('worker running'), 40);
      setTimeout(() => process.exit(1), 12000);
    `;
    const leader = `
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'inherit' });
      process.on('SIGTERM', () => process.exit(0));
    `;
    const job = await jobs.submit(root, {
      backend: 'local', cwd: root, name: 'process group', argv: [process.execPath, '-e', leader]
    });
    const output = () => fs.readFileSync(job.logPath, 'utf8');
    for (let n = 0; n < 100 && !output().includes('ready'); n++) await sleep(40);
    assert.match(output(), /ready/);
    await jobs.cancel(root, job.id);
    for (let n = 0; n < 100 && !output().includes('ignored'); n++) await sleep(40);
    await sleep(200);
    assert.match(output(), /ignored\nworker running/);
    assert.equal((await jobs.refresh(root, job.id)).state, 'cancelling');
    await waitFor(root, job.id, 'cancelled');
    const atExit = output();
    await sleep(250);
    assert.equal(output(), atExit);
  });

test('Slurm uses literal argv and cluster, handles accounting gaps and confirms cancellation', async t => {
  const root = workspace(t);
  const original = process.env.PATH;
  t.after(() => { process.env.PATH = original; });
  // Only these four fixtures can be resolved. Never submit a real cluster job.
  for (const name of ['sbatch', 'squeue', 'sacct', 'scancel']) {
    fs.writeFileSync(path.join(root, name), `#!/bin/sh
cd "$(dirname "$0")" || exit 1
printf '%s\\n' "$@" > ${name}.args
if [ -f ${name}.error ]; then echo unavailable >&2; exit 1; fi
if [ -f ${name}.out ]; then cat ${name}.out; fi
`, { mode: 0o700 });
  }
  process.env.PATH = `${root}:/usr/bin:/bin`;
  const write = (file, text) => fs.writeFileSync(path.join(root, file), text);
  const args = cmd => fs.readFileSync(path.join(root, `${cmd}.args`), 'utf8').trim().split('\n');
  const literal = "a' b; $(touch injected)\n--time=0";
  const spec = {
    name: 'batch', backend: 'slurm', cwd: root, argv: ['/usr/bin/printf', '%s', literal],
    resources: { partition: 'compute', time: '01:30:00', gpus: 2, cpus: 8 }
  };
  write('sbatch.out', '123;test-cluster\n');
  const job = await jobs.submit(root, spec);
  const tag = `bs-${job.id}`;
  const refresh = () => jobs.refresh(root, job.id);
  assert.equal(job.externalId, '123');
  const submission = args('sbatch');
  for (const flag of ['--parsable', '--gpus=2', '--cpus-per-task=8', '--partition=compute',
    '--time=01:30:00', `--job-name=${tag}`, `--chdir=${root}`, `--output=${job.logPath}`])
    assert.ok(submission.includes(flag), flag);
  assert.equal(execFileSync('/bin/sh', [submission.at(-1)], { cwd: root }).toString(), literal);
  assert.equal(fs.existsSync(path.join(root, 'injected')), false);

  write('squeue.out', `123|${tag}|RUNNING`);
  assert.equal((await refresh()).state, 'running');
  assert.ok(args('squeue').includes('--clusters=test-cluster'));
  write('squeue.out', '123|reused-id|COMPLETED');
  write('sacct.out', `123.batch|${tag}|COMPLETED|0:0`);
  assert.equal((await refresh()).state, 'unknown');
  write('squeue.error', '');
  write('sacct.error', '');
  assert.match((await refresh()).reason, /unavailable/);
  write('scancel.error', '');
  await assert.rejects(jobs.cancel(root, job.id), /unavailable/);
  fs.unlinkSync(path.join(root, 'scancel.error'));
  assert.equal((await jobs.cancel(root, job.id)).state, 'cancelling');
  assert.deepEqual(args('scancel'), ['--clusters=test-cluster', `--job-name=${tag}`, '123']);
  fs.unlinkSync(path.join(root, 'sacct.error'));
  write('sacct.out', `123|${tag}|CANCELLED by 501|0:15`);
  assert.equal((await refresh()).state, 'cancelled');

  const completed = await jobs.submit(root, spec);
  write('sacct.out', `123|bs-${completed.id}|COMPLETED|0:0`);
  assert.equal((await jobs.refresh(root, completed.id)).state, 'succeeded');
  write('sbatch.out', 'not an ID');
  assert.equal((await jobs.submit(root, spec)).state, 'unknown');
  write('sbatch.error', '');
  assert.equal((await jobs.submit(root, spec)).state, 'failed');
});
