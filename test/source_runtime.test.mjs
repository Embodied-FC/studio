import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import runtime from '../vscode/runtime.cjs'
import { readBindings } from '../vscode/source_bindings.cjs'
import { discoverPolicies, policyBinding, policySession, projectBinding, treeFolder } from '../vscode/t2_policies.cjs'
import targets from '../vscode/runtime_targets.cjs'
import transport from '../vscode/runtime_transport.cjs'
import sources from '../vscode/sources.cjs'
import traces from '../vscode/source_trace.cjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const env = process.env
const example = join(root, 'vscode/examples/python-source/striker.py')
const sdk = env.BRAIN_TEST_SDK || root
const python = env.SOURCE_IDE_PYTHON || 'python3'
const config = { t2NativeRoot: env.T2_NATIVE_ROOT, t2BtcppPrefix: env.T2_BRAIN_BTCPP_PREFIX, rosPython: env.BRAIN_ROS_PYTHON }

async function until(fn, timeout = 12000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const result = await fn()
    if (result) return result
    await delay(40)
  }
  throw Error('runtime condition timed out')
}

async function load(source, mode, scope = dirname(source)) {
  const input = { text: readFileSync(source, 'utf8'), mode }
  if (mode === 'booster') input.parameters = readFileSync(join(dirname(source), 'param.py'), 'utf8')
  const script = sdk === root ? join(root, 'vscode/inspect_source.py') : join(sdk, 'inspect_source.py')
  const inspect = request => JSON.parse(execFileSync(python, ['-B', script], {
    cwd: sdk, env: { ...process.env, PYTHONPATH: sdk }, input: JSON.stringify(request)
  }))
  const binding = mode === 'python' && policyBinding(scope, source)
  if (binding) input.nativePolicy = true
  let result = inspect(mode === 'python' ? { ...input, discover: true } : input)
  if (result.bindingNames?.length) {
    if (binding === projectBinding) assert.ok(result.bindingNames.every(name => /^node\.[A-Za-z]\w*_nodes$/.test(name)))
    else if (binding) assert.deepEqual(result.bindingNames, [binding])
    const bindings = await readBindings({ names: result.bindingNames, sourcePath: source, workspacePath: scope,
      documents: () => [], requireStub: Boolean(binding) })
    assert.ok(bindings.files.every(file => !file.runtimePath), `${source}: build the offline C++ node binding first`)
    input.bindings = bindings.texts
    input.binding_stubs = bindings.stubs
    result = inspect(input)
  }
  assert.ok(result.project, result.error)
  if (binding) assert.deepEqual(result.project.diagnostics, [], `${source}: projection diagnostics`)
  return { ...result.project, hash: sources.fingerprint({ ...input, standardDigest: result.project.standardDigest }), mode }
}

async function session(t, { source = example, mode = 'python', inputs, settings = config,
  graph, scope = dirname(source), confirm = true } = {}) {
  const project = await load(source, mode, scope)
  const window = {
    showInputBox: async ({ value }) => inputs ?? value,
    showWarningMessage: async (_, options, label) => confirm ? label : undefined,
    showOpenDialog: async () => [{ scheme: 'file', fsPath: env.T2_RUNTIME_TAPE }],
    showQuickPick: async choices => choices.find(item => item.session?.pid === api.choosePid) || choices[0]
  }
  const vscode = { workspace: { isTrusted: true, getConfiguration: () => ({ get: k => settings[k] }) }, window }
  const bind = runtime.createRuntime(vscode, { asAbsolutePath: rel => join(sdk, rel.replace(/^out\/?/, '')) }, new Set())
  const api = { project, states: [], data: { graph: graph || project.entry, target: 'offline' } }
  const view = bind({ mode, available: () => true, send(event) {
    if (event.event === 'runtimeState') {
      api.state = event
      api.states.push(event.phase)
    }
    if (event.event === 'traceLive') api.trace = event.trace
  }, resolve: async () => ({ project, source, scope, hostPython: python, verify() {} }) })
  t.after(() => view.dispose())
  return Object.assign(api, {
    start: (target, attach = false) => view.dispatch(attach ? 'runtimeAttach' : 'runtimeStart', { ...api.data, target }),
    dispatch: view.dispatch, stop: view.stop,
    wait(fn, timeout) {
      return until(() => {
        if (api.state?.phase === 'error') throw Error(api.state.detail)
        return fn(api)
      }, timeout)
    }
  })
}

test('standard library runs offline with a verified SDK fingerprint', async t => {
  const s = await session(t, { source: join(dirname(example), 'utility.py'), inputs: '{"distance":2,"clearance":1}' })
  assert.ok(s.project.standardDigest)
  await s.start('offline')
  await s.wait(a => a.state.phase === 'ended')
  assert.equal(s.trace.verified, true)
  assert.equal(s.trace.frames[0].result, 0.4375)
  assert.ok(s.trace.frames[0].events.every(e => !e.unmatched))
})

test('host launches saved graphs with nested calls, handles cancellation and validates targets', async t => {
  const s = await session(t, { inputs: JSON.stringify([false, true, true].map((visible, i) =>
    ({ visible, ball_x: i === 1 ? 2 : 0.1, ball_y: 0 }))) })
  assert.deepEqual((await s.dispatch('runtimeInfo')).targets.map(t => t.id), ['offline', 'booster', 'ros2'])
  await assert.rejects(s.start('booster'), /Player|3v3/)
  await assert.rejects(s.start('shell'), /运行目标/)
  await s.start('offline')
  await s.wait(a => a.state.phase === 'ended')
  assert.equal(s.trace.verified, true)
  assert.deepEqual(s.trace.frames.map(f => f.result), ['Search', 'Chase', 'Shoot'])
  assert.ok(s.trace.frames[1].events.some(e => e.graph === 'choose_action' && !e.unmatched))
  assert.deepEqual(s.states, ['starting', 'running', 'stopping', 'ended'])
  const cancelled = await session(t, { confirm: false })
  await cancelled.start('offline')
  assert.deepEqual(cancelled.states, ['starting', 'idle'])
})

test('real PID observer only sees matching programs, detach leaves owner running, exit unregisters it', async t => {
  const s = await session(t, { inputs: JSON.stringify(Array(50).fill({ ball_x: 2, ball_y: 0, visible: true })) })
  const observer = await session(t)
  await s.start('offline')
  await s.wait(a => a.trace)
  const pid = observer.choosePid = s.state.pid
  const spec = { hash: s.project.hash, graph: 'striker', target: 'offline' }
  assert.ok((await transport.running(spec)).some(c => c.session.pid === pid))
  assert.ok(!(await transport.running({ ...spec, hash: 'b'.repeat(64) })).some(c => c.session.pid === pid))
  await observer.start('offline', true)
  await observer.wait(a => a.trace)
  assert.equal(observer.state.pid, pid)
  assert.equal(observer.state.phase, 'attached')
  assert.equal(observer.trace.frames[0].result, 'Chase')
  assert.ok(observer.trace.frames[0].tick > 0, 'a late observer must not renumber the stream')
  await s.wait(a => a.trace.frames.some(f => f.tick === observer.trace.frames[0].tick))
  await observer.stop()
  const before = s.trace.frames.length
  await s.wait(a => a.trace.frames.length > before)
  assert.doesNotThrow(() => process.kill(pid, 0))
  await s.stop()
  assert.ok(!(await transport.running(spec)).some(c => c.session.pid === pid))
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('malformed manual frames never reach user functions, even after a valid first frame', async t => {
  for (const [bad, reason] of [['"visible":"false"', /Expected bool/],
    ['"visible":true,"visible":false', /Duplicate input field/]]) {
    const s = await session(t, { inputs: `[{"ball_x":2,"ball_y":0,"visible":true},{"ball_x":2,"ball_y":0,${bad}}]` })
    await s.start('offline')
    await until(() => s.state.phase === 'error')
    assert.match(s.state.detail, reason)
    assert.equal(s.trace, undefined)
  }
})

test('XML offers RoboVerse deployment and both editors reject old MuJoCo runtime requests', async t => {
  const s = await session(t, { source: join(dirname(example), 'tree.xml'), mode: 'xml' })
  const { targets: offered } = await s.dispatch('runtimeInfo')
  assert.equal(offered.some(t => t.id === 'mujoco'), false)
  for (const id of ['offline', 'roboverse']) {
    const capability = offered.find(t => t.id === id)
    assert.ok(capability?.launch && capability.attach, id)
  }
  for (const editor of [s, await session(t)]) {
    await assert.rejects(editor.start('mujoco'), /Offline.*RoboVerse/)
    await assert.rejects(editor.start('mujoco', true), /Offline.*RoboVerse/)
    assert.deepEqual(editor.states, [])
  }
})

test('runtime denies stale hashes, bad input and ambiguous T2 addresses', () => {
  const project = { mode: 'xml', hash: 'a'.repeat(64), graphs: [{ id: 'Play', nodes: [
    { id: '0', kind: 'ChasePolicy' }] }] }
  const bind = runtime.createRuntime(null, null, new Set())
  assert.throws(() => bind({ mode: 'json' }), /只支持源码蓝图/)
  assert.throws(() => targets.parseInputs('{"x":1e999}', 'offline'))
  const stream = traces.liveTrace(project, 'Play', 'Offline')
  stream.push({ kind: 'header', schema: 'brain_teacher_v1' })
  for (let tick = 0; tick < 160; tick++) stream.push({ kind: 'frame', tick, observation: { player_id: 2 },
    post_bt: { leaves: [{ name: 'ChasePolicy', uid: tick ? 2 : 1, status: 1 }] } })
  stream.push({ kind: 'footer', frames: 160, dropped: 0, write_failed: false })
  assert.equal(stream.snapshot().frames.length, 128)
  assert.ok(stream.snapshot().frames.every(f => f.events[0].unmatched))
  assert.equal(stream.matched, false)
  assert.throws(() => traces.liveTrace(project, 'Play', 'ROS 2').push({ sourceHash: 'b'.repeat(64) }), /摘要/)
})

test('a STOP in MainTree never lights up a same-named StrikerPlay leaf', () => {
  const project = { mode: 'xml', hash: 'a'.repeat(64), graphs: [{ id: 'StrikerPlay',
    nodes: [{ id: '0', kind: 'SetVelocity' }, { id: '1', kind: 'ChasePolicy' }] }] }
  const records = [
    { kind: 'header', schema: 'brain_teacher_v1', studioUniqueLeaves: ['ChasePolicy'] },
    { kind: 'frame', tick: 5, observation: { player_id: 2 },
      post_bt: { leaves: [{ name: 'SetVelocity', uid: 42, status: 2 }] } },
    { kind: 'footer', frames: 1, dropped: 0, write_failed: false }
  ]
  const live = traces.liveTrace(project, 'StrikerPlay', 'Offline')
  for (const record of records) live.push(record)
  assert.equal(live.matched, false)
  assert.ok(live.snapshot().frames[0].events[0].unmatched)
  assert.ok(traces.readTrace(records.map(r => JSON.stringify(r)).join('\n'), project).frames[0].events[0].unmatched)
})

const project = env.T2_RUNTIME_ROOT
const xml = project && join(treeFolder(project), 'subtrees/subtree_striker_play.xml')
const oldPolicyDir = 'tools/brain_studio/source'
const exampleDir = 'src/brain/test/graphs/examples'
const native = project && await discoverPolicies(project)
const legacyModules = ['leaves', 'striker', 'receiver']
const modules = project && (native?.policies ?? legacyModules.map(name => ({ name, source: `${oldPolicyDir}/${name}.py` })))
const policySource = (name, scope = project, layout = native) => scope && join(scope,
  layout?.policies.find(policy => policy.name === name)?.source ?? `${oldPolicyDir}/${name}.py`)
const primaryGraph = (name, scope = project, layout = native) =>
  policySource(name === 'NewDecide' && layout?.layout === 'domain' ? 'simple' : 'leaves', scope, layout)
const receiver = policySource('receiver')
test('T2 NewDecide runs its actual native node binding', { skip: !project }, async t => {
  const s = await session(t, { source: primaryGraph('NewDecide'), scope: project, graph: 'NewDecide' })
  await s.start('offline')
  await s.wait(a => a.state.phase === 'ended')
  assert.equal(s.trace.frames[0].events[0].values.inputs.chase_threshold, 1)
  assert.equal(s.trace.frames[0].result.decision, 'kick')
  assert.ok(s.trace.frames[0].events.every(e => !e.unmatched))
})
test('T2 source graphs run offline with generated C++ binding signatures', {
  skip: !project
}, async t => {
  const names = new Set()
  for (const module of modules) {
    const source = join(project, module.source)
    const { graphs } = await load(source, 'python', project)
    assert.ok(graphs.length, `${source}: expected a source graph`)
    for (const { id: graph } of graphs) {
      assert.ok(!names.has(graph), `duplicate graph: ${graph}`)
      names.add(graph)
      const examples = native?.layout === 'domain' ? exampleDir : 'tools/brain_studio/examples'
      const inputs = native ? readFileSync(join(project, examples, `${graph}.json`), 'utf8') : undefined
      const s = await session(t, { source, scope: project, graph, inputs })
      await s.start('offline')
      await s.wait(a => a.state.phase === 'ended')
      assert.ok(s.trace.verified, graph)
      if (inputs) assert.equal(s.trace.frames.length, JSON.parse(inputs).length, graph)
      for (const frame of s.trace.frames) {
        assert.equal(frame.events[0].graph, graph)
        assert.ok(frame.events.every(e => !e.unmatched), graph)
      }
    }
  }
  t.diagnostic(`${names.size} T2 graphs`)
})
test('T2 MainTree rejects unsaved policies even when edited during launch confirmation', {
  skip: !project || !existsSync(join(project, 'src/brain/cmake/policy_graphs.cmake'))
}, async () => {
  const workspace = { textDocuments: [] }
  const launch = () => policySession(workspace, project, 'a'.repeat(64))
  const session = await launch()
  workspace.textDocuments.push({ uri: { scheme: 'file', fsPath: receiver }, isDirty: true })
  await assert.rejects(session.verify(), /receiver\.py/)
  await assert.rejects(launch(), /receiver\.py/)
  workspace.textDocuments[0].isDirty = false
  await session.verify()
})
test('T2 roles match the selected subtree and can be overridden explicitly', {
  skip: !xml
}, async () => {
  for (const [graph, t2Role, expected] of [['GoalKeeperPlay', 'auto', 'goal_keeper'],
    ['StrikerPlay', 'auto', 'striker'], ['StrikerPlay', 'defender', 'defender']]) {
    const plan = await targets.launchPlan({ workspace: { getConfiguration: () => ({ get: key => ({ t2Role })[key] }) },
      window: { showOpenDialog: async () => [{ scheme: 'file', fsPath: 'input.jsonl' }],
        showWarningMessage: async (_, __, label) => label } }, { asAbsolutePath: () => sdk },
    { mode: 'xml', target: 'offline', graph: { id: graph }, source: xml, scope: project, hostPython: python })
    assert.equal(plan.command()[plan.command().indexOf('--role') + 1], expected)
  }
})
test('T2 production MainTree sends original teacher events through the host', {
  skip: !xml || !config.t2NativeRoot || !env.T2_RUNTIME_TAPE
}, async t => {
  const s = await session(t, { source: xml, scope: project, mode: 'xml', graph: 'StrikerPlay',
    settings: { ...config, t2ReplayGroundTruth: true } })
  await s.start('offline')
  await s.wait(a => a.state.phase === 'ended', 60000)
  assert.ok(s.trace.frames.some(f => f.events.some(e => e.label === 'ChasePolicy' && !e.unmatched)))
})
test('ROS 2 host observes T2 XML through a separate localhost-only publishing process', {
  skip: !xml || !config.rosPython || !env.T2_SOURCE_TRACE || env.ROS_LOCALHOST_ONLY !== '1' || !env.ROS_DOMAIN_ID
}, async t => {
  const s = await session(t, { source: xml, scope: project, mode: 'xml', graph: 'StrikerPlay' })
  await s.start('ros2')
  await s.wait(a => a.state.phase === 'running')
  await promisify(execFile)(config.rosPython, ['-B', '-m', 'adapters.t2.ros_trace',
    '--source', xml, '--entry', join(treeFolder(project), 'game.xml'), '--graph', 'StrikerPlay',
    '--teacher', env.T2_SOURCE_TRACE, '--domain', env.ROS_DOMAIN_ID], { cwd: sdk, timeout: 30000 })
  await s.wait(a => a.trace?.frames.some(f => f.events.some(e => !e.unmatched && e.label === 'ChasePolicy')))
  assert.equal(s.trace.verified, false)
  const pid = s.state.pid
  await s.stop()
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})
test('isolated Booster host drives the official 3v3 Agent', { skip: !env.BOOSTER_3V3_ROOT || !env.BRAIN_RUN_CONTAINER }, async t => {
  const s = await session(t, { source: join(env.BOOSTER_3V3_ROOT, 'src/player.py'), mode: 'booster' })
  await s.start('booster')
  await s.wait(a => a.state.phase === 'ended', 60000)
  assert.equal(s.trace.verified, true)
  assert.equal(s.trace.frames.length, 8)
  assert.ok(s.trace.frames.some(f => f.events.some(e => e.node === 'kick')))
})
