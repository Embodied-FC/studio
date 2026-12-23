import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createScenario, readScenario, analyze, renderReport } from '../lab/index.cjs'
import { freezeSourceScenario } from '../lab/source_trace.cjs'
import { navigationStart } from '../lab/recipe.cjs'
import { readTrace } from '../vscode/source_trace.cjs'

const frame = (tick, bx, extra = {}) => ({
  team: 1, player: 2, tick, ms: tick * 100, source: 'camera', bx, by: 0, phase: 'PLAY', ...extra
})

test('scenario ticks must be nonnegative safe integers for export', () => {
  for (const tick of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => readScenario(createScenario([frame(tick, 2)])), /tick/)
})

test('failure snapshot ends at selection and preserves missing evidence and unpaired receipts', () => {
  const frames = Array.from({ length: 14 }, (_, i) => frame(i, 0, { source: 'unknown' }))
  const pilot = { generation: 2, skill: 'shoot', seq: 20, receipt: { skill: 'shoot', seq: 19, phase: 'succeeded' } }
  const s = createScenario(frames, 11, { reason: 'lost', intent: 'shoot', pilot })
  pilot.receipt.seq = 20
  frames[11].source = 'camera'
  const r = analyze(JSON.parse(JSON.stringify(s)))
  assert.equal(r.trajectory.length, 12)
  assert.equal(r.failure.ms, 1100)
  assert.equal(r.failure.reason, 'lost')
  assert.equal(r.failure.matched, false)
  assert.equal(r.failure.distance, null)
  assert.equal(r.terms.goal.value, null)
  assert.equal(r.terms.contact.value, null)
  assert.equal(r.baseline, null)
  assert.throws(() => createScenario(frames, frames.length))
})

test('unknown observations, paused play and resets cannot create fictitious progress', () => {
  const s = createScenario([
    frame(1, 5), frame(2, 0, { source: 'unknown' }), frame(3, 4), frame(4, null), frame(5, 3),
    frame(6, 1, { phase: 'STOP' }), frame(7, 2, { generation: 1 }), frame(8, 1, { generation: 2 }),
    frame(0, 0.6), frame(1, 0.4, { reset: true }), frame(2, 0.15)
  ])
  const r = analyze(s)
  assert.equal(r.diagnostics.resets, 3)
  assert.equal(r.terms.approach.samples, 1)
  assert.equal(r.terms.approach.value, 0.25)
  assert.equal(r.terms.near.value, 0.1)
  assert.equal(r.terms.retreat.value, 0)
})

test('uninterrupted event flags score once and weight edits can be reset without state leaking', () => {
  const s = createScenario([true, true, null, true, false, true].map((contact, i) => frame(i, 1, { contact })))
  const r = analyze(s)
  assert.equal(r.terms.contact.value, 2)
  assert.equal(r.terms.goal.value, null)
  assert.equal(r.delta, 2)
  s.proposed = { ...s.baseline }
  assert.equal(analyze(s).delta, 0)
  s.proposed.contact = '2'
  assert.throws(() => analyze(s), /proposed/)
})

test('checkpoint comparisons require ordered observations, no imputation of missing rates', () => {
  const s = createScenario([frame(1, 2)])
  s.checkpoints = [{ step: 1, meanReturn: -2 }, { step: 2, goalRate: 0.1, meanReturn: 2 }]
  assert.deepEqual(analyze(s).checkpoints.delta, { meanReturn: 4, contactRate: null, goalRate: null })
  s.checkpoints.reverse()
  assert.throws(() => analyze(s), /checkpoints/)
})

test('CLI example explains a rewarded round trip, matched skill failure and flat outcome rates', () => {
  const run = (...args) => execFileSync(process.execPath, ['lab/run.cjs', 'lab/example.scenario.json', ...args],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8' })
  const r = JSON.parse(run('--json'))
  assert.ok(Math.abs(r.baseline - 1.08) < 1e-12)
  assert.ok(Math.abs(r.proposed) < 1e-12)
  assert.equal(r.terms.handoff.value, 1)
  assert.equal(r.terms.contact.value, 0)
  assert.equal(r.failure.matched, true)
  assert.equal(r.diagnostics.reversals, 1)
  assert.match(r.checkpoints.signal, /未上升/)
  assert.match(run(), /等距往返/)
  assert.match(renderReport(createScenario([frame(3, 2)])), /未运行 AO 训练/)
})

test('T2 teacher turns visible body coordinates into AO, keeps receipts, and stops at selection', () => {
  const hash = 'a'.repeat(64)
  const projection = { hash, mode: 'xml', graphs: [{ id: 'MainTree',
    nodes: [{ id: '0', kind: 'Chase4', label: 'Chase4' }] }] }
  const nativeFrame = (tick, x, extra = {}) => ({ kind: 'frame', tick, time_ns: tick * 100_000_000,
    observation: { player_id: 2, team_id: 117, game_state: 'PLAY', sub_state: 'NONE',
      ball: { valid: true, visible: true, x, y: 0 }, ...extra },
    post_bt: { selected_intent: { action: 'chase' }, leaves: [{ name: 'Chase4', uid: 98, status: 2 }] } })
  const native = [
    { kind: 'header', schema: 'brain_teacher_v1', sourceHash: hash },
    nativeFrame(1, 4, { game_state: 'SET' }),
    nativeFrame(2, 2.5),
    nativeFrame(3, 6, { player_id: 3 }),
    { ...nativeFrame(4, 8, { ball: { valid: true, visible: false, x: 8, y: 0 } }),
      commands: [{ type: 'walk', sequence: 44 }],
      skill_receipts: [{ skill: 'walk', seq: 44, phase: 'accepted' }] },
    nativeFrame(5, 3, { sub_state: 'STOP' }),
    { kind: 'footer', frames: 5, dropped: 0, write_failed: false },
  ]
  const trace = readTrace(native.map(row => JSON.stringify(row)).join('\n'), projection)
  const scenario = freezeSourceScenario(trace, trace.frames, 3)
  assert.deepEqual(scenario.frames.map(({ tick, ms, bx }) => [tick, ms, bx]),
    [[1, 100, 4], [2, 200, 2.5], [4, 400, undefined]])
  assert.deepEqual(scenario.sourceTrace, { hash, verified: true })
  assert.deepEqual(navigationStart(scenario.frames), { tick: 2, distance: 2.5, bearing: 0 })
  assert.equal(scenario.frames.at(-1).terminal, 'Chase4')
  assert.equal(analyze(scenario).failure.matched, true)
  assert.equal(analyze(scenario).terms.contact.value, null)
  assert.equal(navigationStart(freezeSourceScenario(trace, trace.frames, 4).frames), null)
})

test('Pilot observations respect resets and offline function arguments never fabricate AO evidence', () => {
  const pilot = (tick, observation, output = 'Chase') => ({
    tick, player: 'Python', events: [], result: { observation, output }
  })
  const trace = { hash: 'b'.repeat(64), origin: 'MuJoCo', verified: false, frames: [
    pilot(1, { ms: 100, team: 1, generation: 1, phase: 'PLAY', source: 'camera', bx: 3, by: 4 }),
    pilot(2, { ms: 200, team: 1, generation: 2, phase: 'PLAY', source: 'unknown', bx: 0, by: 0 }, 'Search'),
  ] }
  const first = freezeSourceScenario(trace, trace.frames, 0)
  assert.deepEqual(navigationStart(first.frames), { tick: 1, distance: 5, bearing: Math.atan2(4, 3) })
  assert.match(analyze(first).warnings.join('\n'), /未核验源码版本/)
  assert.equal(navigationStart(freezeSourceScenario(trace, trace.frames, 1).frames), null)
  const offline = [{ tick: 0, player: 'Python', result: 'Chase', events: [
    { node: 'entry', values: { inputs: { ball_x: 3, ball_y: 4, visible: true } }, label: 'NewDecide' },
  ] }]
  const scenario = freezeSourceScenario({ ...trace, origin: 'Offline' }, offline, 0)
  const restored = readScenario({ ...JSON.parse(JSON.stringify(scenario)), project: { graphs: [] } })
  assert.equal('project' in restored, false)
  assert.equal(restored.frames[0].ms, null)
  assert.equal(navigationStart(restored.frames), null)
  const result = analyze(restored)
  assert.equal(result.baseline, null)
  assert.equal(result.failure.intent, 'chase')
  assert.match(result.warnings.join('\n'), /缺少时间戳.*\n.*缺少比赛阶段/)
})

test('T2 restart preparation cannot earn approach credit or supply an AO target', () => {
  const frames = [3, 2].map((x, i) => ({ tick: i + 1, player: '2', events: [], result: {
    time_ns: (i + 1) * 100_000_000,
    observation: { game_state: 'PLAY', sub_state: 'GET_READY',
      ball: { visible: true, valid: true, x, y: 0 } }
  } }))
  const scenario = freezeSourceScenario({ origin: 'brain_teacher_v1' }, frames, 1)
  assert.deepEqual(scenario.frames.map(frame => frame.phase), ['STOP', 'STOP'])
  assert.equal(analyze(scenario).terms.approach.value, null)
  assert.equal(analyze(scenario).baseline, null)
  assert.equal(navigationStart(scenario.frames), null)
})
