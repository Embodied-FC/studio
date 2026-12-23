import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { freezeSourceScenario } from '../lab/source_trace.cjs'
import { reward } from '../lab/recipe.cjs'
import { tasks, registry } from '../lab/skill_tasks.cjs'
import { experiments } from '../vscode/experiments.cjs'

const repo = fileURLToPath(new URL('../', import.meta.url))

test('experiment task registration checks names and preparation callbacks', () => {
  for (const id of ['score', 't2_ao']) assert.equal(tasks.task(id).id, id)
  assert.throws(() => tasks.task('__proto__'), /未注册/)
  assert.throws(() => registry([{ id: 'invalid' }]), /无效/)
  const definition = { id: 'custom', prepare() {} }
  assert.equal(registry([definition]).task(definition.id), definition)
  assert.throws(() => registry([definition, definition]), /重复/)
})

test('source experiment host imports and exports scenes, runs local scoring, and confirms AO with a derived target', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'brain-source-experiment-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'tick-2.scenario.json')
  const file = fsPath => ({ fsPath })
  const opened = []
  const choices = []
  const commands = new Map()
  const vscode = {
    FileType: { File: 1 },
    Uri: { file, joinPath: (uri, ...parts) => file(join(uri.fsPath, ...parts)) },
    commands: { registerCommand: (id, handler) => { commands.set(id, handler); return { dispose() {} } } },
    workspace: { isTrusted: true, getConfiguration: () => ({ get: key => ({
      jobRoot: dir, aoRoot: dir, aoPython: '/python-not-run', aoGait: '/gait-not-run'
    })[key] }), openTextDocument: async ({ fsPath }) => {
      const contents = await readFile(fsPath, 'utf8')
      return { getText: () => contents }
    }, fs: {
      stat: async ({ fsPath }) => ({ size: (await stat(fsPath)).size, type: 1 }),
      readFile: ({ fsPath }) => readFile(fsPath),
      writeFile: ({ fsPath }, bytes) => writeFile(fsPath, bytes)
    } },
    window: {
      showOpenDialog: async () => [file(path)],
      showSaveDialog: async options => options.defaultUri,
      showTextDocument: async uri => { opened.push({ path: uri.fsPath, content: await readFile(uri.fsPath, 'utf8') }) },
      showInformationMessage: async (_title, detail) => { choices.push(detail) }
    }
  }
  const act = experiments({ subscriptions: [], asAbsolutePath: p => join(repo, p.replace(/^out\//, '')) }, vscode)
  const frames = [1, 2].map(tick => ({ tick, player: '2', events: [], result: {
    output: 'Chase', observation: { ms: tick * 200, source: 'camera', phase: 'PLAY', bx: 3 - tick, by: 0 }
  } }))
  const scenario = freezeSourceScenario({ hash: '0'.repeat(64), verified: true, origin: 'MuJoCo' }, frames, 1)
  await act('export', { file: 'tick-2.scenario.json', contents: { ...scenario, project: { graphs: [] } } },
    file(join(dir, 'decision.py')))
  const restored = JSON.parse(await act('importExperiment', undefined, file(join(dir, 'decision.py'))))
  assert.equal('project' in restored, false)
  assert.deepEqual(restored.frames.map(f => f.tick), [1, 2])
  const job = await act('submitExperiment', { scenario: restored, task: 'score', backend: 'local' })
  for (let i = 0; i < 50; i++) {
    const [latest] = await act('experiments')
    if (['failed', 'succeeded'].includes(latest.state)) break
    await delay(50)
  }
  const [latest] = await act('experiments')
  assert.equal(latest.state, 'succeeded', await act('experimentLog', { id: job.id }))
  assert.match(await act('experimentLog', { id: job.id }), /计分意图（源码轨迹）chase/)
  await act('experimentFile', { id: job.id })
  assert.equal(dirname(dirname(opened[0].path)), dir)
  assert.deepEqual(JSON.parse(opened[0].content), restored)
  await writeFile(path, `\uFEFF${JSON.stringify(restored)}`)
  await commands.get('brainStudio.analyze')(file(path))
  assert.match(opened[1].content, /计分意图（源码轨迹）chase/)
  assert.ok((await act('experiments')).every(record => record.state === 'succeeded'))

  const options = { seed: 0, iterations: 1, environments: 1, reward }
  const train = input => act('submitExperiment', { scenario: input, task: 't2_ao', backend: 'local', options })
  assert.equal(await train(restored), null)
  assert.equal(choices[0].modal, true)
  await assert.rejects(train({ ...restored, frames: restored.frames.slice(1) }), /没有 1 m 外的可见目标/)
  for (const stop of [
    { sub_state: ' get_ready ' },
    { sub_state_type: ' pause ', sub_state: 'NONE' },
    { sub_state: 'stop' }
  ]) {
    const prepare = [3, 2].map((x, i) => ({ tick: i + 1, player: '2', events: [], result: {
      time_ns: (i + 1) * 100_000_000,
      observation: { game_state: ' play ', ...(i ? stop : {}), ball: { visible: true, valid: true, x, y: 0 } }
    } }))
    await assert.rejects(train(freezeSourceScenario({ origin: 'brain_teacher_v1' }, prepare, 1)), /没有 1 m 外的可见目标/)
  }
  assert.equal(choices.length, 1)
  assert.equal((await act('experiments')).length, 2)
})
