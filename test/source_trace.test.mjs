import assert from 'node:assert/strict'
import { test } from 'node:test'
import traceReader from '../vscode/source_trace.cjs'

const { readTrace, liveTrace } = traceReader
const hash = 'a'.repeat(64)
const node = (id, label, kind = 'Call', extra = {}) => ({ id, label, kind, outputs: [], ...extra })
const project = (mode, graphs) => ({ hash, mode, graphs })
const jsonl = (...lines) => lines.map(line => JSON.stringify(line)).join('\r\n')

test('Python trace preserves recorded calls, return value and exception without adding control events', () => {
  const latest = project('python', [{ id: 'attack', nodes: [
    node('entry', 'Attack', 'Entry'),
    node('call:14', 'Ball distance', 'Call', { function: 'distance' }),
    node('branch:14', 'If', 'Branch'),
    node('return:16', 'Return', 'Return')
  ] }])
  const input = { sourceHash: hash, result: null, events: [
    { graph: 'attack', node: 'entry', function: 'attack', line: 11, inputs: {}, output: null },
    { graph: 'attack', node: 'call:14', function: 'distance', line: 14, inputs: { x: 2 }, output: 2 },
    { graph: 'attack', node: 'call:14', function: 'missing', line: 14, inputs: {}, error: 'ValueError' }
  ] }
  const trace = readTrace(JSON.stringify(input, null, 2), latest)
  assert.equal(trace.hash, hash)
  assert.equal(trace.verified, true)
  assert.equal(trace.frames.length, 1)
  assert.equal(trace.frames[0].result, null)
  assert.deepEqual(trace.frames[0].events.map(e => e.node), ['entry', 'call:14', ''])
  assert.deepEqual(trace.frames[0].events[1].values, { inputs: { x: 2 }, output: 2, line: 14 })
  assert.equal(trace.frames[0].events[2].unmatched, true)
  assert.match(trace.frames[0].events[2].error, /ValueError/)
})

test('Booster and ROS 2 frames keep tick and player order and require provenance for every frame', () => {
  const latest = project('booster', [{ id: 'Player.attack', nodes: [node('kick', 'Kick')] }])
  const known = { node: 'kick', values: { kick_power: 5 } }
  const missing = { node: 'missing', values: { distance: 2 } }
  const first = { graph: 'Player.attack', tick: 42, player: 2, sourceHash: hash, events: [known] }
  const second = { graph: 'Player.attack', tick: 42, player: 'striker', events: [known, missing] }
  const trace = readTrace(`\uFEFF${jsonl(first, second)}\r\n`, latest)
  assert.equal(trace.verified, false)
  assert.deepEqual(trace.frames.map(f => [f.tick, f.player]), [[42, '2'], [42, 'striker']])
  assert.deepEqual(trace.frames[1].events[0].values, known.values)
  assert.equal(trace.frames[1].events[1].unmatched, true)
  assert.deepEqual(trace.frames[1].events[1].values, missing.values)
  assert.equal(readTrace(JSON.stringify(first), latest).verified, true)
  assert.throws(() => readTrace(jsonl(first, { ...second, sourceHash: 'b'.repeat(64) }), latest),
    /第 2 行.*源码摘要与当前文件不符/)
  assert.throws(() => readTrace(JSON.stringify({ ...first, sourceHash: null }), latest), /摘要.*格式无效/)
})

test('T2 teacher uses unique action registrations, not UID, status or control node guesses', () => {
  const latest = project('xml', [
    { id: 'StrikerPlay', nodes: [
      node('0', 'ReactiveSequence', 'ReactiveSequence', { outputs: [{ type: 'exec' }] }),
      node('0.1', 'Chase4', 'Chase4'),
      node('0.2', 'Action \u00b7 ChasePolicy', 'Action'),
      node('0.3', 'CamTrackBall', 'CamTrackBall'),
      node('0.4', 'Repeat', 'Repeat'),
      node('0.5', 'SubTree \u00b7 Imported', 'SubTree')
    ] },
    { id: 'Other', nodes: [node('0', 'Repeat', 'Repeat')] }
  ])
  const header = { kind: 'header', schema: 'brain_teacher_v1', source: 'robocup_T2_native' }
  const command = { type: 'walk', vx: 0, vy: 0, w: -2, sequence: 13, return_code: 0 }
  const receipt = { skill: 'walk', seq: 13, phase: 'accepted', physical_success: null }
  const frame = (tick, leaves) => ({ kind: 'frame', tick, observation: { player_id: 2 }, commands: [command],
    skill_receipts: [receipt], post_bt: { leaves, truncated: false, selected_intent: { action: 'chase' } } })
  const leaves = [
    { name: 'ChasePolicy', uid: 205, status: 3 },
    { name: 'Chase4', uid: 206, status: 2 },
    { name: 'CamTrackBall', uid: 162, status: 2 },
    { name: 'Repeat', uid: 8, status: 1 },
    { name: 'Speak', uid: 26, status: 2 }
  ]
  const footer = { kind: 'footer', frames: 2, dropped: 0, write_failed: false }
  const trace = readTrace(jsonl(header, frame(100, leaves), frame(110, [
    { name: 'CamTrackBall', uid: 49, status: 2 }
  ]), footer), latest)
  assert.equal(trace.origin, 'brain_teacher_v1')
  assert.equal(trace.verified, false)
  const first = trace.frames[0]
  assert.deepEqual([first.tick, first.player], [100, '2'])
  assert.deepEqual(first.events.map(e => [e.node, e.status]), [
    ['0.2', 'FAILURE'], ['0.1', 'SUCCESS'], ['', 'SUCCESS'], ['', 'RUNNING'], ['', 'SUCCESS']
  ])
  assert.deepEqual(first.events[0].values, { uid: 205 })
  assert.match(first.events[2].error, /歧义/)
  assert.match(first.events[3].error, /多个/)
  assert.match(first.events[4].error, /找不到/)
  assert.deepEqual(first.result.selected_intent, { action: 'chase' })
  assert.equal(first.result.observation.player_id, 2)
  assert.deepEqual(first.result.commands, [command])
  assert.deepEqual(first.result.skill_receipts, [receipt])
  assert.equal(readTrace(jsonl({ ...header, sourceHash: hash }, frame(100, [])), latest).verified, true)
  const partial = readTrace(jsonl(header, frame(100, [])), latest)
  assert.deepEqual(partial.frames[0].events, [])
  assert.match(partial.frames[0].result.recording, /缺少/)
  const incomplete = readTrace(jsonl(header, frame(100, []), { ...footer, frames: 1, dropped: 2 }), latest)
  assert.match(incomplete.frames[0].result.recording, /丢失 2 帧/)
  assert.throws(() => readTrace(jsonl(header, frame(100, []), footer), latest), /帧数不符/)
})

test('invalid JSON or excess payload cannot become replayable frames', () => {
  const latest = project('python', [{ id: 'attack', nodes: [node('entry', 'Attack')] }])
  const record = { graph: 'attack', player: 1, tick: 0, events: [{ node: 'entry', values: {} }] }
  assert.throws(() => readTrace(`${JSON.stringify(record)}\n{invalid`, latest), /第 2 行.*有效的 JSON/)
  assert.throws(() => readTrace(JSON.stringify({ ...record, tick: -1 }), latest), /有效的 graph、tick 和 player/)
  assert.throws(() => readTrace(JSON.stringify({ ...record, events: Array(257).fill(record.events[0]) }), latest),
    /1 至 256 个事件/)
  const deep = Array.from({ length: 22 }).reduce(value => ({ inner: value }), null)
  assert.throws(() => readTrace(jsonl({ ...record, events: [{ node: 'entry', values: deep }] }), latest), /超过 20 层/)
  const invalidNumber = '{"graph":"attack","player":1,"tick":0,"events":[{"node":"entry","values":{"d":1e999}}]}'
  assert.throws(() => readTrace(invalidNumber, latest), /数值必须有限/)
  const large = 'x'.repeat(1024 * 1024)
  assert.throws(() => readTrace(jsonl({ ...record, events: [{ node: 'entry', values: { large } }] }), latest),
    /单条记录超过 1 MiB/)
})

test('RoboVerse matches exact native node addresses, including repeated registrations', () => {
  const latest = project('xml', [{ id: 'StrikerPlay', nodes: [
    node('0.0', 'Left chase', 'ChasePolicy'), node('0.1', 'Right chase', 'ChasePolicy')
  ] }])
  const header = { kind: 'header', schema: 'brain_teacher_v1', sourceHash: hash }
  const leaf = { name: 'ChasePolicy', uid: 7, status: 1 }
  const frame = { kind: 'frame', tick: 9, observation: { player_id: 2 },
    post_bt: { leaves: [leaf], bt_nodes: [{ ...leaf, graph: 'StrikerPlay', node: '0.1' }] } }
  const footer = { kind: 'footer', frames: 1, dropped: 0, write_failed: false }
  const live = liveTrace(latest, 'StrikerPlay', 'RoboVerse', true)
  for (const record of [header, frame, footer]) live.push(record)
  const [record] = live.snapshot().frames
  assert.deepEqual(record.events, [{ graph: 'StrikerPlay', node: '0.1', label: 'Right chase',
    values: { uid: 7, registration: 'ChasePolicy' }, status: 'RUNNING' }])
  assert.equal(live.matched, true)
  assert.deepEqual(readTrace(jsonl(header, frame, footer), latest).frames[0], record)
  assert.throws(() => readTrace(jsonl({ kind: 'header', schema: 'brain_teacher_v1' }, frame, footer), latest),
    /源码摘要/)
  assert.equal(readTrace(jsonl(header, { ...frame, post_bt: { ...frame.post_bt, bt_nodes: [] } }, footer),
    latest).frames[0].events.length, 0)
})

test('RoboVerse maps only recorded native Python branch choices', () => {
  const latest = project('python', [{ id: 'Match', nodes: [
    node('entry', 'Match', 'Entry'), node('branch:4', 'Ball in range', 'Branch'), node('call:5', 'Kick', 'Call')
  ] }])
  const header = { kind: 'header', schema: 'brain_teacher_v1', sourceHash: hash }
  const frame = { kind: 'frame', tick: 2, observation: { player_id: 2 }, post_bt: {
    leaves: [], graph_nodes: [{ graph: 'Match', node: 'branch:4', taken: false }] } }
  const live = liveTrace(latest, 'Match', 'RoboVerse')
  live.push(header)
  live.push(frame)
  assert.deepEqual(live.snapshot().frames[0].events, [{ graph: 'Match', node: 'branch:4',
    label: 'Ball in range', values: { taken: false } }])
  assert.equal(live.matched, true)
  assert.throws(() => live.push({ ...frame, post_bt: { leaves: [],
    graph_nodes: [{ graph: 'Different', node: 'branch:4', taken: true }] } }), /原生分支/)
  assert.throws(() => readTrace(jsonl(header, { ...frame, post_bt: { leaves: [] } }), latest), /分支记录/)
})
