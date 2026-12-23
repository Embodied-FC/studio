import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import runtime from '../vscode/runtime.cjs'
import sources from '../vscode/sources.cjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const source = join(root, 'vscode/examples/python-source/striker.py')
const hostPython = process.env.SOURCE_IDE_PYTHON || 'python3'

test('world debugger bypasses the text prompt and runs one strictly typed Offline frame', async t => {
  const request = { mode: 'python', text: readFileSync(source, 'utf8') }
  const { project } = JSON.parse(execFileSync(hostPython, ['-B', 'vscode/inspect_source.py'], {
    cwd: root, env: { ...process.env, PYTHONPATH: root }, input: JSON.stringify(request)
  }))
  project.hash = sources.fingerprint({ ...request, standardDigest: project.standardDigest })
  const events = []
  let prompts = 0
  const vscode = { workspace: { isTrusted: true, getConfiguration: () => ({ get: () => undefined }) },
    window: {
      showInputBox: () => assert.fail('Inline input must not open the text prompt'),
      showWarningMessage: async (_, __, label) => { prompts++; return label }
    } }
  const bind = runtime.createRuntime(vscode, { asAbsolutePath: name => join(root, name.replace(/^out\/?/, '')) },
    new Set())
  const editor = bind({ mode: 'python', available: () => true, send: event => events.push(event),
    resolve: async () => ({ project, scope: root, source, hostPython, verify() {} }) })
  t.after(() => editor.dispose())
  const data = { graph: project.entry, target: 'offline', inputs: { ball_x: 0.1, ball_y: 0, visible: false } }

  await assert.rejects(editor.dispatch('runtimeAttach', data), /Offline/)
  await assert.rejects(editor.dispatch('runtimeStart', { ...data, target: 'mujoco' }), /Offline/)
  await assert.rejects(editor.dispatch('runtimeStart', { ...data, inputs: { ball_x: Infinity } }), /有限数值/)
  assert.equal(prompts, 0)
  async function finish() {
    for (let i = 0; i < 100 && editor.busy(); i++) await delay(40)
    assert.equal(editor.busy(), false)
  }
  await editor.dispatch('runtimeStart', data)
  await finish()
  assert.equal(prompts, 1)
  const frame = events.find(e => e.event === 'traceLive')?.trace.frames[0]
  assert.equal(frame?.result, 'Search')
  assert.equal(frame?.events[0].values.inputs.visible, false)

  events.length = 0
  await editor.dispatch('runtimeStart', { ...data, inputs: { ...data.inputs, visible: 'false' } })
  await finish()
  assert.match(events.find(e => e.phase === 'error')?.detail ?? '', /Expected bool/)
  assert.equal(events.some(e => e.event === 'traceLive'), false)
})
