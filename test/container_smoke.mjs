// Explicit Docker integration check; ordinary unit tests do not need a daemon.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import projects from '../vscode/projects.cjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const dir = await mkdtemp(join(tmpdir(), 'efc-container-'))
const platform = process.argv[2] ?? 'linux/amd64'
const context = { asAbsolutePath: path => join(root, 'vscode', path) }
const cli = join(root, 'cli/efc.cjs')
let builtTag
try {
  const cwd = await projects.writeProject(context, dir, `Check-${dir.split('-').at(-1)}`, 'team-container')
  await mkdir(join(cwd, 'nested'))
  await writeFile(join(cwd, 'nested/.env'), 'test fixture')
  await writeFile(join(cwd, 'ignore-me'), 'test fixture')
  await writeFile(join(cwd, '.dockerignore'), 'ignore-me\n!nested/.env\n')
  const args = [cli, 'package', '--platform', platform]
  const plan = JSON.parse(execFileSync(process.execPath, [...args, '--dry-run'], { cwd }))
  execFileSync(process.execPath, args, { cwd, stdio: 'inherit' })
  builtTag = plan.image.tag
  const run = ['run', '--rm', '--network=none', '--platform', platform]
  const output = execFileSync('docker', [...run, plan.image.tag], { encoding: 'utf8' })
  assert.match(output, /EFC container started/)
  execFileSync('docker', [...run, '--entrypoint', '/bin/sh', plan.image.tag, '-ec',
    'test -f /app/efc.yaml && test ! -e /app/nested/.env && test ! -e /app/ignore-me'])
  console.log(`${plan.image.tag}: ${output.trim()} Context exclusions verified.`)
  // A failed replacement must leave the last verified image runnable.
  const inspect = () => execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', plan.image.tag], { encoding: 'utf8' })
  const before = inspect()
  await writeFile(join(cwd, 'Dockerfile'), 'FROM ubuntu:24.04\nENTRYPOINT ["/bin/false"]\n')
  await writeFile(join(cwd, 'efc.yaml'), `version: 1
image:
  dockerfile: Dockerfile
  platform: ${platform}
  entrypoint: /bin/true
`)
  const failed = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' })
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /entrypoint.*expected/i)
  assert.equal(inspect(), before)
  console.log('Rejected mismatched entrypoint; previous image preserved.')
} finally {
  if (builtTag) spawnSync('docker', ['image', 'rm', builtTag], { stdio: 'ignore' })
  await rm(dir, { recursive: true, force: true })
}
