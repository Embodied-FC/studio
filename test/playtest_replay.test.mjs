import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { registerPlaytestReplay } from '../vscode/playtest_replay.cjs'

function setup({ folder, time, launch }) {
  let run, opened = 0
  const errors = []
  registerPlaytestReplay({
    Uri: { file: fsPath => ({ scheme: 'file', fsPath }) },
    window: {
      showOpenDialog: async () => { opened++; return folder && [{ scheme: 'file', fsPath: folder }] },
      showInputBox: async ({ validateInput }) => {
        assert.equal(validateInput('0'), undefined)
        assert.ok(validateInput('-1'))
        return time
      },
      showErrorMessage: message => errors.push(message),
    },
    commands: { registerCommand: (id, callback) => {
      assert.equal(id, 'brainStudio.rerunPlaytestFromReplay')
      run = callback
      return { dispose() {} }
    } },
  }, { subscriptions: [] }, { launch })
  return { run, errors, opened: () => opened }
}

test('a frame from the embedded match can launch before its recorder closes', async () => {
  const matchDir = join(tmpdir(), 'still-recording')
  const options = []
  const { run, errors, opened } = setup({ launch: async args => options.push(args) })
  assert.equal(await run({ matchDir, simTime: 0 }), true)
  assert.deepEqual(options, [{ replayFrom: matchDir, replayTime: 0 }])
  assert.equal(opened(), 0)
  assert.deepEqual(errors, [])
})

test('the manual rerun command requires a completed recording and preserves fractional time', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'studio-rerun-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const options = []
  const { run, errors } = setup({ folder, time: '12.42', launch: async args => options.push(args) })
  assert.equal(await run(), false)
  assert.match(errors[0], /manifest\.json/)
  assert.deepEqual(options, [])
  await writeFile(join(folder, 'manifest.json'), '{}')
  assert.equal(await run(), true)
  assert.deepEqual(options, [{ replayFrom: folder, replayTime: 12.42 }])
})
