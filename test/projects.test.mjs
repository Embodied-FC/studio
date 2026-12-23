import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createProject, openInitialBlueprint, writeProject } from '../vscode/projects.cjs'
import { loadProject, prepareTask } from '../cli/project.cjs'

const vscodeRoot = fileURLToPath(new URL('../vscode/', import.meta.url))
const starterSnapshot = fileURLToPath(new URL('../templates/starter-team/', import.meta.url))
const studioLicense = new URL('../LICENSE', import.meta.url)
const context = { asAbsolutePath: path => path.startsWith('out/templates/starter-team/')
  ? join(starterSnapshot, path.slice('out/templates/starter-team/'.length))
  : join(vscodeRoot, path) }
const file = fsPath => ({ scheme: 'file', fsPath, path: fsPath })

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'efc-project-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('template files land in a new project and invalid or occupied paths stay untouched', async t => {
  const root = await temporary(t)
  for (const [template, files] of [
    ['team-container', ['README.md', 'efc.yaml', 'start.sh']],
    ['python-starter', ['README.md', 'main.py']],
    ['python-soccer', ['README.md', 'striker.py', 'tree.xml', 'utility.py']],
    ['cpp-soccer', ['README.md', 'decision.py', 'football.cpp', 'football_nodes.pyi']],
  ]) {
    const output = await writeProject(context, root, template, template)
    assert.deepEqual((await readdir(output)).sort(), ['.efc-studio.json', 'LICENSE', ...files])
    assert.deepEqual(await readFile(join(output, 'LICENSE')), await readFile(studioLicense))
    assert.equal(JSON.parse(await readFile(join(output, '.efc-studio.json'))).template, template)
  }
  const occupied = join(root, 'occupied')
  await mkdir(occupied)
  await writeFile(join(occupied, 'main.py'), 'my work')
  await assert.rejects(writeProject(context, root, 'occupied', 'python-starter'), /未覆盖/)
  assert.equal(await readFile(join(occupied, 'main.py'), 'utf8'), 'my work')
  assert.deepEqual(await readdir(occupied), ['main.py'])
  for (const invalid of ['..', '../escaped', 'a\\b', '/absolute', 'NUL.txt', 'trail.'])
    await assert.rejects(writeProject(context, root, invalid, 'python-starter'), /文件夹名称/)
})

test('team container template has a runnable entrypoint and prepares an image build', async t => {
  const root = await temporary(t)
  const output = await writeProject(context, root, 'team', 'team-container')
  const entry = join(output, 'start.sh')
  assert.ok((await stat(entry)).mode & 0o111)
  const result = spawnSync(entry, [], { cwd: output, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /EFC container started/)
  const project = await loadProject(output)
  assert.equal(project.image.platform, 'linux/arm64')
  const task = await prepareTask(project, 'package')
  assert.equal(task.image.platform, 'linux/arm64')
})

test('Starter Team keeps its source, config, and build script in their project paths', async t => {
  const root = await temporary(t)
  const output = await writeProject(context, root, 'new team', 'starter-team')
  for (const [source, installed] of [
    ['gitignore.template', '.gitignore'], ['LICENSE', 'LICENSE'], ['efc.yaml', 'efc.yaml'],
    ['config/five.yaml', 'config/five.yaml'],
    ['efc_starter_team/playtest.py', 'efc_starter_team/playtest.py'],
    ['efc_starter_team/strategy.py', 'efc_starter_team/strategy.py'],
    ['scripts/build_playtest.py', 'scripts/build_playtest.py'],
  ]) {
    assert.deepEqual(await readFile(join(output, installed)), await readFile(join(starterSnapshot, source)))
  }
  assert.equal(JSON.parse(await readFile(join(output, '.efc-studio.json'))).template, 'starter-team')
  assert.deepEqual((await readdir(output)).sort(),
    ['.efc-studio.json', '.gitignore', 'LICENSE', 'README.md', 'config', 'efc.yaml', 'efc_starter_team', 'pyproject.toml', 'scripts', 'tests'])
})

test('cancelling any step leaves the selected parent untouched', async t => {
  const root = await temporary(t)
  for (const stopAfter of [0, 1, 2]) {
    let steps = 0
    await createProject({
      window: {
        showQuickPick: async templates => steps++ === stopAfter ? undefined : templates[0],
        showInputBox: async () => steps++ === stopAfter ? undefined : 'scratch',
        showOpenDialog: async () => { ++steps; return undefined },
      },
      workspace: { workspaceFolders: [] },
    }, context)
    assert.equal(steps, stopAfter + 1)
    assert.deepEqual(await readdir(root), [])
  }
})

test('opening a created Starter Team uses its shooting blueprint once in a trusted workspace', async t => {
  const root = await temporary(t)
  let workspacePath
  const vscode = {
    window: {
      showQuickPick: async templates => {
        assert.equal(templates[0].id, 'starter-team')
        return templates[0]
      },
      showInputBox: async () => '新建球队',
      showOpenDialog: async () => [file(root)],
    },
    workspace: { isTrusted: true, workspaceFolders: [] },
    Uri: { file, joinPath: (uri, name) => file(join(uri.fsPath, name)) },
    commands: {
      executeCommand(command, uri, options) {
        assert.equal(command, 'vscode.openFolder')
        assert.deepEqual(options, { forceNewWindow: false, forceReuseWindow: true })
        workspacePath = uri.fsPath
      },
    },
    ViewColumn: { Active: 1 },
  }
  await createProject(vscode, context)
  const state = new Map(), commands = []
  const persistent = { workspaceState: { get: key => state.get(key), update: (key, value) => state.set(key, value) } }
  vscode.workspace.workspaceFolders = [{ uri: file(workspacePath) }]
  vscode.commands.executeCommand = (...args) => commands.push(args)
  vscode.workspace.isTrusted = false
  await openInitialBlueprint(vscode, persistent)
  assert.deepEqual(commands, [])
  vscode.workspace.isTrusted = true
  await openInitialBlueprint(vscode, persistent)
  await openInitialBlueprint(vscode, persistent)
  assert.deepEqual(commands,
    [['vscode.openWith', file(join(workspacePath, 'efc_starter_team', 'strategy.py')), 'brainStudio.source', 1]])
})
