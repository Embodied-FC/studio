import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: ['web/SourceTrace.tsx'], bundle: true, format: 'esm', write: false,
  loader: { '.css': 'empty' },
})
const { findTraceBreakpoint, sourceTraceTimeline } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`
)

const scorer = { graph: 'Decide', node: 'call:5', label: 'Pass score' }
const call = (value, fields = {}) => ({ ...scorer, status: 'SUCCESS', values: { output: value }, ...fields })
const frame = (tick, result, events = [], player = '2') => ({ tick, result, events, player })

test('timeline uses recorded seconds and actions without filling missing ball or score samples', () => {
  const timeline = sourceTraceTimeline([
    frame(100, { time_ns: 100_000_000, selected_intent: { action: 'chase' },
      scores: [3, null, 0], selected: 2, observation: { ball: { valid: true, x: 3, y: 4 } } }, [call(.25)]),
    frame(110, { time_ns: 200_000_000, selected_intent: { action: 'chase' },
      scores: [null], selected: 0, observation: { ball: { valid: false, x: 1, y: 2 } } }, [call('0.5')]),
    frame(120, { time_ns: 500_000_000, selected_intent: { action: 'shoot' },
      observation: { ball: { valid: true, x: 0, y: 0 } },
      receiver_evaluations: [{ selected: 2, candidates: [{ id: 1, score: 99 }, { id: 2, score: .42 }] }] }, [call(.75)]),
  ], [scorer])
  assert.equal(timeline.timed, true)
  assert.deepEqual(timeline.positions, [0, .25, 1])
  assert.deepEqual(timeline.distances, [5, undefined, 0])
  assert.deepEqual(timeline.ranges, [
    { start: 0, end: 1, action: 'chase' }, { start: 2, end: 2, action: 'shoot' },
  ])
  assert.deepEqual(timeline.scores.map(s => s.values), [
    [0, undefined, undefined], [.25, undefined, .75], [undefined, undefined, .42],
  ])
})

test('mixed players do not create a false trajectory, and Pilot estimates keep their own labels', () => {
  const pilot = frame(0, { output: 'Search', observation: { ms: 125, source: 'unknown', bx: 0, by: 0, shoot: .6 } })
  const decoded = sourceTraceTimeline([pilot])
  assert.equal(decoded.ranges[0].action, 'find')
  assert.deepEqual(decoded.distances, [undefined])
  assert.deepEqual(decoded.scores.map(s => [s.id, s.values]), [['estimate:shoot', [.6]]])
  const mixed = sourceTraceTimeline([pilot, frame(4, 0.1, [call(.8)], '3')], [scorer])
  assert.equal(mixed.timed, false)
  assert.deepEqual(mixed.positions, [0, 1])
  assert.deepEqual(mixed.distances, [])
  assert.deepEqual(mixed.ranges, [])
  assert.deepEqual(mixed.scores, [])
})

test('Starter Team uses recorded simulation time when ticks are evenly spaced but decisions are not', () => {
  const timing = sourceTraceTimeline([1, 1.25, 2].map((simTime, tick) => frame(tick, { simTime })))
  assert.equal(timing.timed, true)
  assert.deepEqual(timing.positions, [0, .25, 1])
  assert.deepEqual(timing.times, [1000, 1250, 2000])
})

test('offline Python uses only the entry call body coordinates or an explicit range', () => {
  const entry = inputs => ({ graph: 'Decide', node: 'entry', label: 'Decide', values: { inputs } })
  const samples = [
    frame(0, 'Chase', [entry({ ball_x: 3, ball_y: 4, visible: true })]),
    frame(1, 'Search', [entry({ ball_x: 3, ball_y: 4, visible: false })]),
    frame(2, 'Pass', [entry({ ball_field_x: 3, ball_field_y: 4, ball_range: 1.25 })]),
    frame(3, 'Pass', [entry({ ball_field_x: 3, ball_field_y: 4 })]),
  ]
  assert.deepEqual(sourceTraceTimeline(samples).distances, [5, undefined, 1.25, undefined])
})

test('a breakpoint matches its source address and typed recorded value, and resume skips the hit', () => {
  const captured = frame(12, { decision: 'pass' }, [
    call(false, { graph: 'OtherGraph' }), call(false, { unmatched: true }),
    call('false'), call(false), call(false),
  ])
  const breakpoint = { ...scorer, condition: { path: 'output', operator: 'eq', value: false } }
  assert.equal(findTraceBreakpoint(captured, 0, [breakpoint]).step, 3)
  assert.equal(findTraceBreakpoint(captured, 4, [breakpoint]).step, 4)
  assert.equal(findTraceBreakpoint(captured, 5, [breakpoint]), undefined)
  assert.equal(findTraceBreakpoint(captured, 0, [{ ...scorer, condition: {
    path: 'result.decision', operator: 'eq', value: 'pass',
  } }]).step, 2)
  assert.equal(findTraceBreakpoint(captured, 0, [{ ...scorer, condition: {
    path: 'inputs.missing', operator: 'ne', value: false,
  } }]), undefined)
  assert.equal(findTraceBreakpoint(captured, 0, [{ ...scorer, condition: {
    path: 'output', operator: 'gt', value: 0,
  } }]), undefined)
})
