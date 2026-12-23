import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import launchers from '../vscode/experimental_trainers.cjs'

const file = fsPath => ({ scheme: 'file', fsPath })

async function studio(t, { trainer, action, target, trusted = true, consent = false }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'efc-experiments-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'team with spaces')
  const installation = join(root, 'extension')
  const arena = join(root, 'arena')
  const python = join(root, 'Lab Python')
  const script = join(installation, 'out', 'trainers', trainer, 'train.py')
  for (const path of [
    script, join(arena, 'robocup_core', 'backends', 'mujoco', 'scene.py'),
    join(arena, 'robots', 't2', 'profile.py'), join(workspace, 'present', 'marker'),
  ]) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '')
  }
  await writeFile(python, '', { mode: 0o755 })
  const run = join(workspace, 'trained run')
  await mkdir(run)
  await writeFile(join(run, 'run.json'), '{}')
  const folder = { name: 'Test workspace', uri: file(workspace) }
  const state = { executed: [], errors: [], confirmations: [] }
  const settings = { skillPython: python, sourcePython: python, playtestArenaRoot: arena }
  const vscode = {
    commands: { registerCommand(name, execute) { state.command = name; state.invoke = execute; return { dispose() {} } } },
    window: {
      showQuickPick(items) { return items.find(item => [trainer, action].includes(item.id)) },
      showInputBox(options) { state.validate = options.validateInput; return target },
      showOpenDialog() { return [file(target === 'missing' ? join(workspace, 'present') : run)] },
      showWarningMessage(message, options, approve) {
        state.confirmations.push({ message, options })
        return consent ? approve : undefined
      },
      showErrorMessage(message) { state.errors.push(message) },
    },
    workspace: { isTrusted: trusted, workspaceFolders: [folder], getConfiguration: () => ({ get: key => settings[key] }) },
    Uri: { file },
    tasks: { taskExecutions: [], executeTask(task) { state.executed.push(task) } },
    Task: class { constructor(definition, scope, name, source, execution) { Object.assign(this, { definition, scope, name, source, execution }) } },
    ProcessExecution: class { constructor(python, args, options) { Object.assign(this, { python, args, options }) } },
    TaskRevealKind: { Always: 1 },
    TaskPanelKind: { Dedicated: 2 },
  }
  launchers.registerExperimentalTrainers(vscode, {
    subscriptions: [], asAbsolutePath: path => join(installation, path), extensionUri: file(installation),
  })
  await state.invoke()
  return { ...state, arena, python, run, script, workspace }
}

test('Decision training launches the installed script in an argument-safe task terminal', async t => {
  const result = await studio(t, { trainer: 'decision', action: 'train', target: 'output/my training $run' })
  assert.equal(result.command, 'brainStudio.training.experiment')
  const [task] = result.executed
  assert.deepEqual(result.errors, [])
  const path = join(result.workspace, 'output', 'my training $run')
  assert.equal(task.execution.python, result.python)
  assert.deepEqual(task.execution.args.slice(-4), [result.script, 'train', '--output', path])
  assert.deepEqual(task.execution.options, { cwd: result.workspace })
  assert.equal(task.presentationOptions.focus, true)
  assert.match(await result.validate('present'), /输出目录已存在/)
})

test('Team evaluation needs a run manifest and uses the chosen directory', async t => {
  const missing = await studio(t, { trainer: 'team', action: 'evaluate', target: 'missing' })
  assert.equal(missing.executed.length, 0)
  assert.match(missing.errors[0], /缺少 run.json/)
  const result = await studio(t, { trainer: 'team', action: 'evaluate' })
  assert.deepEqual(result.executed[0].execution.args.slice(-4), [result.script, 'evaluate', '--run', result.run])
  assert.equal(result.confirmations.length, 0)
})

test('End-to-end evaluation requires trust and passes the Lab/Arena configuration', async t => {
  const declined = await studio(t, { trainer: 'end-to-end', action: 'evaluate' })
  assert.equal(declined.executed.length, 0)
  assert.equal(declined.confirmations[0].options.detail, declined.run)
  const untrusted = await studio(t, { trainer: 'end-to-end', action: 'evaluate', trusted: false, consent: true })
  assert.equal(untrusted.executed.length, 0)
  assert.equal(untrusted.confirmations.length, 0)
  const result = await studio(t, { trainer: 'end-to-end', action: 'evaluate', consent: true })
  assert.deepEqual(result.executed[0].execution.options, { cwd: result.workspace, env: { EFC_ARENA_ROOT: result.arena } })
})
