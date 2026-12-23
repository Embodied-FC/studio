import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { hasTask, loadProject, prepareTask, readManifest } from '../cli/project.cjs'

const cli = fileURLToPath(new URL('../cli/efc.cjs', import.meta.url))
const validImage = {
  base: 'ubuntu:24.04', platform: 'linux/arm64', dependencies: ['ros2-jazzy'], entrypoint: './start.sh',
}
const manifest = { version: 1, name: 'Image Test FC', image: validImage }
const fakeDocker = `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const args = process.argv.slice(2)
const build = args[0] === 'buildx'
const file = build ? args[args.indexOf('--file') + 1] : undefined
const read = name => {
  try { return readFileSync(name, 'utf8') }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}
appendFileSync(process.env.EFC_TEST_LOG, JSON.stringify({
  args, cwd: process.cwd(), file, dockerfile: file && read(file), ignore: file && read(file + '.dockerignore'),
}) + '\\n')
if (build) {
  process.exitCode = Number(process.env.EFC_TEST_BUILD_EXIT || 0)
} else if (args[1] === 'inspect') {
  console.log(process.env.EFC_TEST_INSPECT)
} else if (args[1] === 'tag') {
  writeFileSync(process.env.EFC_TEST_FINAL_IMAGE, args[2])
}
`

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'efc-image-test-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'team project')
  const bin = join(home, 'bin')
  const staging = join(home, 'staging')
  await Promise.all([mkdir(root), mkdir(bin), mkdir(staging)])
  const file = join(root, 'efc.yaml')
  const log = join(home, 'docker.log')
  const finalImage = join(home, 'final-image')
  await Promise.all([
    writeFile(file, JSON.stringify(manifest)),
    writeFile(join(root, 'start.sh'), '#!/bin/sh\nexit 0\n'),
    writeFile(join(bin, 'docker'), fakeDocker, { mode: 0o755 }),
  ])
  return {
    root, file, staging, log, finalImage,
    exec(...args) {
      const overrides = typeof args.at(-1) === 'object' ? args.pop() : {}
      return spawnSync(process.execPath, [cli, ...args], {
        cwd: root, encoding: 'utf8', timeout: 10000,
        env: {
          ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: staging,
          EFC_TEST_LOG: log, EFC_TEST_FINAL_IMAGE: finalImage,
          EFC_TEST_INSPECT: JSON.stringify({
            os: 'linux', architecture: 'arm64', entrypoint: ['/app/start.sh'], workingDir: '/app',
          }),
          ...overrides,
        },
      })
    },
    async calls() {
      return (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    },
  }
}

test('image fields reject Dockerfile instruction injection, platform errors or ambiguous recipes', () => {
  for (const [image, error] of [
    [{ base: 'ubuntu:24.04\nRUN false' }, /image.base/],
    [{ base: 'ubuntu:24.04\n' }, /image.base/],
    [{ base: 'ubuntu:24.04 AS app' }, /image.base/],
    [{ platform: 'linux/arm/v7' }, /image.platform/],
    [{ entrypoint: '../start.sh' }, /image.entrypoint/],
    [{ entrypoint: '/start.sh' }, /image.entrypoint/],
    [{ entrypoint: 'a*/start.sh' }, /image.entrypoint/],
    [{ entrypoint: './start.sh\n' }, /image.entrypoint/],
    [{ dependencies: 'ros2-jazzy' }, /image.dependencies/],
    [{ dependencies: ['ros-rolling'] }, /image.dependencies/],
    [{ base: 'ubuntu:22.04' }, /ros2-jazzy requires/],
    [{ dockerfile: 'Dockerfile' }, /replaces/],
  ]) assert.throws(() => readManifest(JSON.stringify({ ...manifest, image: { ...validImage, ...image } })), error)
  assert.throws(() => readManifest(JSON.stringify({
    version: 1, image: { dockerfile: '../Dockerfile', platform: 'linux/arm64', entrypoint: '/start.sh' },
  })), /relative to the project/)
})

test('generated package is available, dry run builds nothing, and the platform can be overridden', async t => {
  const f = await fixture(t)
  assert.ok(hasTask(await loadProject(f.root), 'package'))
  const dry = f.exec('package', '--dry-run')
  assert.equal(dry.status, 0, dry.stderr)
  const plan = JSON.parse(dry.stdout)
  assert.deepEqual(plan.image, {
    tag: 'efc/image-test-fc:linux-arm64', platform: 'linux/arm64', entrypoint: '/app/start.sh',
  })
  assert.match(plan.dockerfile, /^FROM ubuntu:24\.04/m)
  assert.match(plan.dockerfile, /apt-get install .* ros-jazzy-ros-base/)
  assert.match(plan.dockerfile, /^ENTRYPOINT \["\/app\/start\.sh"\]$/m)
  assert.deepEqual(plan.argv.slice(0, 6), ['docker', 'buildx', 'build', '--load', '--platform', 'linux/arm64'])
  assert.equal(plan.verifyArgv.at(-1), '<temporary image tag>')
  assert.equal(plan.tagArgv.at(-1), plan.image.tag)
  const override = f.exec('package', '--platform', 'linux/amd64', '--dry-run')
  assert.equal(override.status, 0, override.stderr)
  assert.equal(JSON.parse(override.stdout).image.tag, 'efc/image-test-fc:linux-amd64')
  assert.deepEqual(await readdir(f.staging), [])
  await assert.rejects(stat(f.log), { code: 'ENOENT' })
})

test('generated build uses its own mandatory exclusions, then inspects the loaded tag and cleans up', {
  skip: process.platform === 'win32',
}, async t => {
  const f = await fixture(t)
  const customIgnore = 'custom-private.txt\n!**/.env\n!**/runs\n'
  await writeFile(join(f.root, '.dockerignore'), customIgnore)
  const out = f.exec('package')
  assert.equal(out.status, 0, out.stderr)
  const [built, inspected, tagged, removed] = await f.calls()
  assert.match(built.dockerfile, /^ENTRYPOINT \["\/app\/start\.sh"\]$/m)
  assert.ok(built.ignore.startsWith(customIgnore))
  const mandatory = built.ignore.split('# EFC Studio mandatory exclusions')[1].split('\n')
  for (const field of ['.git', '.env', '.venv', '*.key', 'runs'])
    assert.ok(mandatory.includes(`**/${field}`))
  assert.equal(await readFile(join(f.root, '.dockerignore'), 'utf8'), customIgnore)
  assert.deepEqual(inspected.args.slice(0, 2), ['image', 'inspect'])
  const buildTag = built.args[built.args.indexOf('--tag') + 1]
  assert.match(buildTag, /^efc\/image-test-fc:linux-arm64-verify-/)
  assert.equal(inspected.args.at(-1), buildTag)
  assert.deepEqual(tagged.args, ['image', 'tag', buildTag, 'efc/image-test-fc:linux-arm64'])
  assert.deepEqual(removed.args, ['image', 'rm', buildTag])
  assert.equal(await readFile(f.finalImage, 'utf8'), buildTag)
  await assert.rejects(stat(dirname(built.file)), { code: 'ENOENT' })
})

test('local Docker image verification rejects platform or entrypoint mismatch; build failure skips verification', {
  skip: process.platform === 'win32',
}, async t => {
  const f = await fixture(t)
  await writeFile(f.finalImage, 'existing working image')
  const image = { os: 'linux', architecture: 'arm64', entrypoint: ['/app/start.sh'], workingDir: '/app' }
  const wrongPlatform = f.exec('package', {
    EFC_TEST_INSPECT: JSON.stringify({ ...image, architecture: 'amd64' }),
  })
  assert.equal(wrongPlatform.status, 2)
  assert.match(wrongPlatform.stderr, /platform linux\/amd64; expected linux\/arm64/)
  const wrongEntrypoint = f.exec('package', {
    EFC_TEST_INSPECT: JSON.stringify({ ...image, entrypoint: ['/bin/sh', '-c', '/app/start.sh'] }),
  })
  assert.equal(wrongEntrypoint.status, 2)
  assert.match(wrongEntrypoint.stderr, /has entrypoint .*expected \/app\/start\.sh/)
  const failed = f.exec('package', { EFC_TEST_BUILD_EXIT: '23' })
  assert.equal(failed.status, 23, failed.stderr)
  assert.deepEqual((await f.calls()).map(call => call.args[1]),
    ['build', 'inspect', 'rm', 'build', 'inspect', 'rm', 'build', 'rm'])
  assert.equal(await readFile(f.finalImage, 'utf8'), 'existing working image')
  assert.deepEqual(await readdir(f.staging), [])
})

test('custom Dockerfile keeps its build context and validates the relative configured binary in the image', {
  skip: process.platform === 'win32',
}, async t => {
  const f = await fixture(t)
  const custom = join(f.root, 'robot image.dockerfile')
  const dockerfile = 'FROM ubuntu:24.04\nWORKDIR /robot\nENTRYPOINT ["./bin/player", "--headless"]\n'
  await writeFile(custom, dockerfile)
  await writeFile(f.file, JSON.stringify({ ...manifest, image: {
    dockerfile: 'robot image.dockerfile', platform: 'linux/amd64', entrypoint: '/robot/bin/player',
  } }))
  const out = f.exec('package', {
    EFC_TEST_INSPECT: JSON.stringify({
      os: 'linux', architecture: 'amd64', entrypoint: ['./bin/player', '--headless'], workingDir: '/robot',
    }),
  })
  assert.equal(out.status, 0, out.stderr)
  const [built] = await f.calls()
  assert.equal(built.dockerfile, dockerfile)
  assert.equal(built.file, join(built.cwd, 'robot image.dockerfile'))
  assert.equal(built.ignore, undefined)
  assert.deepEqual(await readdir(f.staging), [])
})

test('explicit package stays in control even if the image entrypoint is absent', async t => {
  const f = await fixture(t)
  await writeFile(f.file, JSON.stringify({
    ...manifest, image: { ...validImage, entrypoint: 'absent.sh' },
    tasks: { package: { argv: ['echo', '{platform}'] } },
  }))
  const project = await loadProject(f.root)
  await assert.rejects(prepareTask(project, 'package'), /requires --platform/)
  const task = await prepareTask(project, 'package', 'linux/amd64')
  assert.deepEqual(task, { cwd: project.root, argv: ['echo', 'linux/amd64'] })
})

test('entrypoint and custom Dockerfile symlinks cannot read files outside the project', {
  skip: process.platform === 'win32',
}, async t => {
  const f = await fixture(t)
  await writeFile(join(dirname(f.root), 'outside'), 'outside')
  await symlink(join(dirname(f.root), 'outside'), join(f.root, 'linked'))
  for (const image of [
    { ...validImage, entrypoint: './linked' },
    { dockerfile: './linked', platform: 'linux/arm64', entrypoint: '/app/start.sh' },
  ]) {
    await writeFile(f.file, JSON.stringify({ ...manifest, image }))
    await assert.rejects(prepareTask(await loadProject(f.root), 'package'), /resolves outside the project/)
  }
})

test('generated packaging refuses a linked .dockerignore before starting Docker', {
  skip: process.platform === 'win32',
}, async t => {
  const f = await fixture(t)
  const outside = join(dirname(f.root), 'outside-ignore')
  await writeFile(outside, 'external file')
  await symlink(outside, join(f.root, '.dockerignore'))
  const out = f.exec('package')
  assert.equal(out.status, 2)
  assert.match(out.stderr, /\.dockerignore must be a regular file/)
  await assert.rejects(stat(f.log), { code: 'ENOENT' })
})

test('project names without ASCII characters have distinct and stable image tags', async t => {
  const f = await fixture(t)
  const tag = async name => {
    await writeFile(f.file, JSON.stringify({ ...manifest, name }))
    return (await prepareTask(await loadProject(f.root), 'package')).image.tag
  }
  const red = await tag('红队')
  const blue = await tag('蓝队')
  assert.match(red, /^efc\/team-[0-9a-f]{10}:linux-arm64$/)
  assert.notEqual(red, blue)
  assert.equal(red, await tag('红队'))
})
