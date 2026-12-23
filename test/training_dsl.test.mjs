import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { makeTrainingRuns } from '../vscode/training_runs.cjs'
import { makeTrainingTasks, projectTask } from '../vscode/training_tasks.cjs'

const studioPython = fileURLToPath(new URL('../lab/.venv/bin/python', import.meta.url))
const python = process.env.EFC_LAB_TEST_PYTHON || (existsSync(studioPython) ? studioPython : 'python3')
const detected = spawnSync(python, ['-I', '-B', '-c',
  'import importlib.util; assert importlib.util.find_spec("efc_lab.dsl_cli")'], { stdio: 'ignore' })
const requiresLab = { skip: detected.status !== 0 && 'requires EFC Lab with Python task DSL installed' }
const encode = value => Buffer.from(value, 'utf8')

function channel() {
  const handlers = new Set()
  return {
    event(handler) { handlers.add(handler); return { dispose: () => handlers.delete(handler) } },
    fire(value) { for (const handler of handlers) handler(value) },
  }
}

async function testHost(t, extra = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'efc-training-dsl-')))
  t.after(() => rm(base, { force: true, recursive: true }))
  const project = { path: join(base, '我的球队'), name: '测试队伍' }
  await mkdir(project.path)
  const change = channel(), save = channel(), close = channel()
  const create = channel(), disk = channel(), deleted = channel(), configuration = channel()
  const file = fsPath => ({ scheme: 'file', fsPath })
  const documents = []
  const preferences = new Map()
  const seen = []
  function coordinates(source) {
    const starts = [0, ...[...source.matchAll(/\r\n|\n|\r/g)].map(match => match.index + match[0].length)]
    return {
      offset: ({ line, character }) => starts[line] + character,
      position: offset => {
        const line = starts.findLastIndex(start => start <= offset)
        return { line, character: offset - starts[line] }
      },
    }
  }

  const vscode = {
    Uri: { file }, ViewColumn: { Beside: 2 },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }) } },
    Range: class {
      constructor(a, b, c, d) {
        this.start = typeof a === 'object' ? a : { line: a, character: b }
        this.end = typeof a === 'object' ? b : { line: c, character: d }
      }
    },
    WorkspaceEdit: class {
      replace(uri, range, text) { this.change = { uri, range, text } }
    },
    window: {
      showSaveDialog: async ({ defaultUri }) => defaultUri,
      showOpenDialog: async () => undefined,
      showTextDocument: async (uri, options) => seen.push({ uri, options }),
    },
    workspace: {
      isTrusted: true, textDocuments: documents,
      findFiles: async () => {
        const folder = join(project.path, 'tasks')
        if (!existsSync(folder)) return []
        return (await readdir(folder)).filter(path => path.endsWith('.py')).map(path => file(join(folder, path)))
      },
      createFileSystemWatcher() {
        return { dispose() {}, onDidCreate: create.event, onDidChange: disk.event, onDidDelete: deleted.event }
      },
      onDidChangeTextDocument: change.event, onDidSaveTextDocument: save.event,
      onDidCloseTextDocument: close.event, onDidChangeConfiguration: configuration.event,
      async openTextDocument(uri) {
        const prior = documents.find(doc => doc.uri.fsPath === uri.fsPath)
        if (prior) return prior
        const bytes = await readFile(uri.fsPath)
        const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))
        let source = new TextDecoder().decode(bytes)
        const doc = {
          uri, isDirty: false, version: 1,
          getText: () => source,
          positionAt: offset => coordinates(source).position(offset),
          async save() {
            await writeFile(uri.fsPath, `${bom ? '\uFEFF' : ''}${source}`)
            doc.isDirty = false
            save.fire(doc)
            return true
          },
          patch(text) {
            source = text
            doc.version++
            doc.isDirty = true
            change.fire({ document: doc, contentChanges: [{}] })
          },
        }
        documents.push(doc)
        return doc
      },
      async applyEdit({ change: { uri, range, text } }) {
        const doc = documents.find(item => item.uri === uri)
        const source = doc.getText()
        const coord = coordinates(source)
        doc.patch(source.slice(0, coord.offset(range.start)) + text + source.slice(coord.offset(range.end)))
        return true
      },
    },
  }
  const context = { workspaceState: {
    get: key => preferences.get(key), update: async (key, value) => preferences.set(key, value),
  } }
  const options = { vscode, context, project, key: 'test-project', python: () => python, ...extra }
  const createController = () => {
    const controller = makeTrainingTasks(options)
    t.after(() => controller.dispose())
    return controller
  }
  return { base, vscode, project, createController, seen, file }
}

test('native task selection, source jumps, precise Lab edits and save conflicts', requiresLab, async t => {
  let concurrentWrite
  const host = await testHost(t, { projectSource: async (...args) => {
    const result = await projectTask(...args)
    if (args[2].op === 'edit' && concurrentWrite) await concurrentWrite()
    return result
  } })
  const tasks = host.createController()
  await tasks.refresh()
  assert.deepEqual(tasks.state(), { status: 'empty', files: [] })
  await tasks.dispatch({ type: 'task.create', task: 't2/walk' })
  assert.equal(tasks.state().path, 'tasks/walk.py')
  const path = join(host.project.path, tasks.state().path)
  const original = await readFile(path, 'utf8')
  const commented = `\uFEFF# 🇨🇳 步态试验\r\n${original.replace('weight=3.0),', 'weight=3.0),  # 只改权重').replaceAll('\n', '\r\n')}`
  await writeFile(path, commented)
  await tasks.refresh()
  assert.equal(tasks.state().status, 'ready')
  const forward = () => tasks.state().graph.nodes.find(node => node.id === 'rewards/forward_progress')
  assert.equal(forward().params.weight, 3)
  await tasks.dispatch({ type: 'task.openSource', revision: tasks.state().revision, range: forward().param_ranges.weight })
  assert.equal(host.seen[0].uri.fsPath, path)
  assert.deepEqual(host.seen[0].options.selection.start, forward().param_ranges.weight.start)

  const beginEdit = value => ({
    type: 'task.edit', revision: tasks.state().revision,
    edits: [{ op: 'set', node: 'rewards/forward_progress', param: 'weight', value }],
  })
  const staleEdit = beginEdit(4.5)
  await tasks.dispatch(staleEdit)
  const changed = commented.replace('weight=3.0),  # 只改权重', 'weight=4.5),  # 只改权重')
  assert.equal(await readFile(path, 'utf8'), changed)
  assert.notEqual(tasks.state().revision, staleEdit.revision)
  assert.equal(forward().params.weight, 4.5)
  await assert.rejects(tasks.dispatch(staleEdit), /已变化/)

  // Lab edits a known revision without running the checked source. Concurrent disk writes
  // must win over the old projection, including when VS Code has not reloaded the file yet.
  concurrentWrite = () => writeFile(path, `${changed}# external\r\n`)
  await assert.rejects(tasks.dispatch(beginEdit(5.5)), /磁盘中.*变化/)
  assert.equal(await readFile(path, 'utf8'), `${changed}# external\r\n`)
  concurrentWrite = undefined

  const doc = host.vscode.workspace.textDocuments[0]
  doc.patch(`${changed.slice(1)}# native editor\r\n`)
  await tasks.refresh()
  assert.equal(tasks.state().dirty, true)
  await assert.rejects(tasks.getSelectedSource(tasks.state().revision), /先保存/)
  await tasks.dispatch({ type: 'task.save' })
  assert.equal(tasks.state().dirty, false)
  assert.equal((await tasks.getSelectedSource(tasks.state().revision)).bytes.toString('utf8'),
    `${changed}# native editor\r\n`)
  doc.patch(`${doc.getText()}raise AssertionError("do not execute")\r\n`)
  await tasks.refresh()
  assert.equal(tasks.state().status, 'invalid')
  assert.ok(tasks.state().diagnostics[0].range)

  const reopened = host.createController()
  await reopened.refresh()
  assert.equal(reopened.state().path, 'tasks/walk.py')
  assert.equal(reopened.state().status, 'invalid')
  const outside = join(host.base, 'outside.py')
  await writeFile(outside, original)
  host.vscode.window.showOpenDialog = async () => [host.file(outside)]
  await assert.rejects(reopened.dispatch({ type: 'task.select' }), /当前项目内/)
  if (process.platform !== 'win32') {
    const linked = join(host.project.path, 'tasks', 'linked.py')
    await symlink(outside, linked)
    host.vscode.window.showOpenDialog = async () => [host.file(linked)]
    await assert.rejects(reopened.dispatch({ type: 'task.select' }), /当前项目内/)
  }
  host.vscode.window.showOpenDialog = async () => undefined
  assert.equal(await reopened.dispatch({ type: 'task.select' }), false)
  await assert.rejects(reopened.dispatch({ type: 'task.create', task: 't2/walk' }), /已有文件/)
})

test('Lab PPO uses frozen project bytes and resumes after the source moves', { ...requiresLab, timeout: 60_000 }, async t => {
  const host = await testHost(t)
  const tasks = host.createController()
  await tasks.dispatch({ type: 'task.create', task: 't2/walk' })
  const revision = tasks.state().revision
  const source = await tasks.getSelectedSource(revision)
  const sourcePath = join(host.project.path, source.path)
  assert.deepEqual(source.bytes, await readFile(sourcePath))
  const runOptions = { root: join(host.base, 'storage'), project: host.project, python: () => python }
  const runs = makeTrainingRuns(runOptions)
  t.after(() => runs.stop())
  const options = { device: 'cpu', compute: 'local', steps: 4, envs: 1, workers: 1, seed: 13 }
  const pending = runs.dispatch({ type: 'train', taskRevision: revision, options }, source)
  // The project file may change while the job starts. Lab must use the captured bytes.
  await writeFile(sourcePath, encode('raise AssertionError("do not execute")\n'))
  await pending
  const first = runs.state().runs[0]
  assert.equal(first.train.status, 'succeeded', first.train.error || first.train.logs)
  assert.equal(first.taskSource.path, 'tasks/walk.py')
  assert.equal(first.canResume, true)
  assert.deepEqual(await readFile(join(first.path, 'task.py')), source.bytes)
  assert.ok(first.train.metrics.at(-1).steps >= 4)

  await rm(sourcePath)
  const reopened = makeTrainingRuns(runOptions)
  t.after(() => reopened.stop())
  await reopened.ready
  assert.equal(reopened.state().runs[0].canResume, true)
  await reopened.dispatch({ type: 'resume', runId: first.id, options: { steps: 4 } })
  const [next] = reopened.state().runs
  assert.equal(next.train.status, 'succeeded', next.train.error || next.train.logs)
  assert.equal(next.resumedFrom, first.id)
  assert.equal(next.taskSource.revision, first.taskSource.revision)
  assert.deepEqual(await readFile(join(next.path, 'task.json')), await readFile(join(first.path, 'task.json')))
  assert.ok(next.train.metrics[0].steps >= first.train.metrics.at(-1).steps)
  assert.ok(next.train.metrics.at(-1).steps >= next.train.metrics[0].steps + 4)
})
