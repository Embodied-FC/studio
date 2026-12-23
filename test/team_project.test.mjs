import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadProject, prepareTask, readManifest, runTask } from '../cli/project.cjs'
import { registerTeamProjects } from '../vscode/team_project.cjs'

const cli = fileURLToPath(new URL('../cli/efc.cjs', import.meta.url))
const manifest = {
  version: 1,
  name: 'Test FC',
  components: { perception: '.', brain: 'robot app/record.cjs', motion: [], models: 'models', robot: 'robot app' },
  tasks: {
    build: { argv: ['node', 'record.cjs', 'literal $(not run); *'], cwd: 'robot app' },
    package: { argv: ['node', 'record.cjs', '--target={platform}'], cwd: 'robot app' },
    run: { argv: ['node', 'record.cjs', 'run'], cwd: 'robot app' },
    play: { argv: ['node', 'record.cjs', '--arena', '{arena}'], cwd: 'robot app' },
    deploy: { argv: ['node', 'record.cjs', '--robot', '{robot}'], cwd: 'robot app' },
  },
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'efc-team-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'robot app')
  await mkdir(cwd)
  const file = join(root, 'efc.yaml')
  await writeFile(file, JSON.stringify(manifest))
  await writeFile(join(cwd, 'record.cjs'), `const { writeFileSync } = require('node:fs')
const args = process.argv.slice(2)
writeFileSync('result.json', JSON.stringify({ cwd: process.cwd(), args }))
console.log('stdout')
console.error('stderr')
if (args[0] === 'run') process.exitCode = 23
`)
  return { cwd, root, file }
}

function command(cwd, ...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 5000 })
}

test('YAML schema enforces typed argv, allowed placeholders, root-relative paths and known keys', () => {
  const project = readManifest(`
version: 1
name: Test FC
components:
  brain: [src/brain, graphs]
  motion: src/motion
tasks:
  package:
    argv: [docker, buildx, build, '--platform={platform}', '.']
`)
  assert.deepEqual(project.components.brain, ['src/brain', 'graphs'])
  assert.deepEqual(project.tasks.package.argv, ['docker', 'buildx', 'build', '--platform={platform}', '.'])
  for (const [value, error] of [
    ['version: 2', /version/],
    ['version: 1\nversion: 1', /unique/],
    ['version: 1\nunknown: 1', /unknown field/],
    ['version: 1\ncomponents:\n  robot: ../elsewhere', /\.\./],
    ['version: 1\ncomponents:\n  robot: &alias [source]\n  motion: *alias', /alias/i],
    ['version: 1\ntasks:\n  build: {argv: "echo hi"}', /list of strings/],
    ['version: 1\ntasks:\n  build: {argv: [echo, 1]}', /list of strings/],
    ["version: 1\ntasks:\n  deploy: {argv: ['{robot}', go]}", /executable/],
    ['version: 1\ntasks:\n  package: {argv: [echo, amd64]}', /use \{platform\}/],
    ["version: 1\ntasks:\n  run: {argv: [echo, '{arena}']}", /unknown placeholder/],
  ]) assert.throws(() => readManifest(value), error)
})

test('CLI carries literal argv, cwd, stdout, stderr and exact task exit code', async t => {
  const { root, cwd, file } = await fixture(t)
  const runnable = command(cwd, 'build')
  assert.equal(runnable.status, 0, runnable.stderr)
  assert.equal(runnable.stdout.trim(), 'stdout')
  assert.equal(runnable.stderr.trim(), 'stderr')
  const result = join(cwd, 'result.json')
  const executed = JSON.parse(await readFile(result, 'utf8'))
  assert.equal(executed.cwd, (await prepareTask(await loadProject(root), 'build')).cwd)
  assert.deepEqual(executed.args, ['literal $(not run); *'])
  assert.equal(command(root, '--project', file, 'run').status, 23)
  assert.equal(command(root, 'publish').status, 2)
  assert.match(command(root, 'publish').stderr, /unavailable/)
  const packaged = command(root, 'package', '--platform', 'linux/amd64')
  assert.equal(packaged.status, 0, packaged.stderr)
  assert.deepEqual(JSON.parse(await readFile(result, 'utf8')).args, ['--target=linux/amd64'])
})

test('dry run and rejected inputs do not start a process', async t => {
  const { root, cwd } = await fixture(t)
  for (const [args, expected] of [
    [['package', '--platform', 'linux/arm64'], ['--target=linux/arm64']],
    [['play', '--arena', 'localhost:8080'], ['--arena', 'localhost:8080']],
    [['play', '--arena', '[::1]:8080'], ['--arena', '[::1]:8080']],
    [['deploy', '--robot', '192.168.10.102'], ['--robot', '192.168.10.102']],
  ]) {
    const resolved = command(root, ...args, '--dry-run')
    assert.equal(resolved.status, 0, resolved.stderr)
    assert.deepEqual(JSON.parse(resolved.stdout).argv, ['node', 'record.cjs', ...expected])
  }
  for (const args of [
    ['package', '--platform', 'darwin/arm64'], ['package'], ['play', '--arena', 'localhost:0'],
    ['play', '--arena', 'http://localhost:80'], ['deploy', '--robot', 'root@localhost'],
    ['deploy', '--robot', '127.0.0.1;echo'], ['build', '--robot', 'localhost'],
  ]) assert.equal(command(root, ...args).status, 2)
  await assert.rejects(readFile(join(cwd, 'result.json')), { code: 'ENOENT' })
})

test('project tasks cannot resolve cwd through a link outside the project', { skip: process.platform === 'win32' }, async t => {
  const { root, file } = await fixture(t)
  await symlink(tmpdir(), join(root, 'outside'), 'dir')
  await writeFile(file, 'version: 1\ntasks:\n  build: {argv: [echo, hi], cwd: outside}\n')
  await assert.rejects(prepareTask(await loadProject(root), 'build'), /outside the project/)
})

test('cancelling a running task terminates the process group and returns 130', {
  skip: process.platform === 'win32', timeout: 5000,
}, async t => {
  const { cwd } = await fixture(t)
  const controller = new AbortController()
  const childCode = "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"
  const parentCode = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], {stdio: 'inherit'}); setInterval(() => {}, 1000)`
  const result = await runTask({ cwd, argv: [process.execPath, '-e', parentCode] }, {
    stdio: ['ignore', 'pipe', 'pipe'], signal: controller.signal,
    onStdout: () => controller.abort(),
  })
  assert.deepEqual(result, { code: 130, signal: 'SIGINT', cancelled: true })
})

function fakeStudio(root) {
  const uri = fsPath => ({ fsPath, scheme: 'file', toString: () => pathToFileURL(fsPath).href })
  const folder = { name: 'test project', uri: uri(root) }
  const disposed = () => ({ dispose() {} })
  const calls = [], errors = [], logs = []
  const studio = {
    Uri: { file: uri, joinPath: (uriValue, name) => uri(join(uriValue.fsPath, name)) },
    commands: { registerCommand: (id, handler) => (calls[id] = handler, disposed()) },
    EventEmitter: class { fire() {} dispose() {} },
    ThemeIcon: class { constructor(icon) { this.icon = icon } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ProgressLocation: { Notification: 1 },
    workspace: {
      isTrusted: false, workspaceFolders: [folder],
      createFileSystemWatcher: () => ({ ...disposed(), onDidCreate: disposed, onDidDelete: disposed, onDidChange: disposed }),
      onDidChangeWorkspaceFolders: disposed, onDidGrantWorkspaceTrust: disposed,
    },
    window: {
      createOutputChannel: () => ({ ...disposed(), show() {}, append: x => logs.push(x), appendLine: x => logs.push(x) }),
      registerTreeDataProvider: (_, value) => (studio.tree = value, disposed()),
      showErrorMessage: message => errors.push(message),
      showInformationMessage: () => {},
      showQuickPick: async values => values[0],
      showInputBox: async () => '192.168.10.102',
      showWarningMessage: async () => undefined,
      withProgress: async (_, work) => work(undefined, { onCancellationRequested: disposed }),
    },
  }
  return { studio, folder, calls, errors, logs }
}

test('the activity host gates execution on trust, displays missing tasks and allows cancellation', async t => {
  const { root } = await fixture(t)
  const { studio, folder, calls, errors, logs } = fakeStudio(root)
  const context = { subscriptions: [] }
  let seen = 0, ready
  const started = new Promise(resolve => { ready = resolve })
  registerTeamProjects(studio, context, (task, options) => {
    seen++
    assert.deepEqual(task.argv, ['node', 'record.cjs', '--target=linux/arm64'])
    return new Promise(resolve => {
      options.signal.addEventListener('abort', () => resolve({ cancelled: true, code: 130, signal: 'SIGINT' }))
      ready()
    })
  })
  await calls['brainStudio.team.build']()
  assert.match(errors.pop(), /信任/)
  assert.equal(seen, 0)
  studio.workspace.isTrusted = true
  const [project] = await studio.tree.getChildren()
  const children = await studio.tree.getChildren(project)
  assert.deepEqual(children.slice(1, 6).map(item => studio.tree.getTreeItem(item).label),
    ['Perception', 'Brain', 'Motion', 'Models', 'Robot'])
  const tasks = await studio.tree.getChildren(children.at(-1))
  assert.equal(studio.tree.getTreeItem(tasks.at(-1)).description, '未配置')
  assert.equal(studio.tree.getTreeItem(tasks.at(-1)).command, undefined)
  await calls['brainStudio.team.publish']()
  assert.match(errors.pop(), /不可用/)
  await calls['brainStudio.team.deploy']()
  assert.equal(seen, 0)
  const run = calls['brainStudio.team.package']()
  await started
  await calls['brainStudio.team.build']()
  assert.match(errors.pop(), /已有进行中/)
  calls['brainStudio.teamCancel'](folder.uri.toString())
  await run
  assert.match(logs.join('\n'), /Package 已取消.*130/)
})

test('extension deactivation aborts and waits for a running team task', async t => {
  const { root } = await fixture(t)
  const { studio, calls } = fakeStudio(root)
  studio.workspace.isTrusted = true
  let start, finish, signal
  const started = new Promise(resolve => { start = resolve })
  const stopped = new Promise(resolve => { finish = resolve })
  const stopAll = registerTeamProjects(studio, { subscriptions: [] }, (_, options) => {
    signal = options.signal
    start()
    return stopped
  })
  const run = calls['brainStudio.team.run']()
  await started
  let finished = false
  const shutdown = stopAll().then(() => { finished = true })
  assert.equal(signal.aborted, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  finish({ cancelled: true, code: 130, signal: 'SIGINT' })
  await Promise.all([run, shutdown])
  assert.equal(finished, true)
})

test('image-backed package is available in the tree and defaults to its configured platform', async t => {
  const { root, file } = await fixture(t)
  await writeFile(file, `version: 1\nimage:\n  base: ubuntu:24.04\n  platform: linux/amd64\n  entrypoint: ./start.sh\n`)
  await writeFile(join(root, 'start.sh'), '#!/bin/sh\necho ready\n', { mode: 0o755 })
  const { studio, calls, errors } = fakeStudio(root)
  studio.workspace.isTrusted = true
  let platforms, selectedTask
  studio.window.showQuickPick = async values => { platforms = values; return values[0] }
  registerTeamProjects(studio, { subscriptions: [] }, async task => {
    selectedTask = task
    return { code: 0, cancelled: false }
  })
  const [project] = await studio.tree.getChildren()
  const tasks = await studio.tree.getChildren((await studio.tree.getChildren(project)).at(-1))
  const item = studio.tree.getTreeItem(tasks.find(task => task.id === 'package'))
  assert.equal(item.command.command, 'brainStudio.team.package')
  await calls['brainStudio.team.package']()
  assert.deepEqual(errors, [])
  assert.deepEqual(platforms, ['linux/amd64', 'linux/arm64'])
  assert.equal(selectedTask.image.platform, 'linux/amd64')
})
