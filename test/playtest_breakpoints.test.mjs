import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseCondition, createBreakpointController, persistBreakpointHit,
  registerPlaytestBreakpointCommands } from '../vscode/playtest_breakpoints.cjs'

const sourceHash = 'a'.repeat(64)
const target = { graph: 'shot_decision', node: 'branch:24', player: 'home_2', sourceHash }
const makeFrame = (values, fields = {}) => ({
  player: target.player, tick: 9, events: [{ ...target, values }], ...fields,
})
const set = (controller, expression = 'taken == true') =>
  controller.set({ ...target, condition: parseCondition(expression) })

test('condition comparisons accept only JSON scalars and bounded and conjunctions', () => {
  assert.deepEqual(parseCondition('values.inputs.distances.0 <= 1.5'),
    { path: 'values.inputs.distances.0', operator: 'lte', value: 1.5 })
  assert.deepEqual(parseCondition('result.role == "forward != defender"'),
    { path: 'result.role', operator: 'eq', value: 'forward != defender' })
  assert.deepEqual(parseCondition(String.raw`output.reason == "pass \"left\" and wait" and taken == true`), {
    all: [{ path: 'output.reason', operator: 'eq', value: 'pass "left" and wait' },
      { path: 'taken', operator: 'eq', value: true }],
  })
  for (const invalid of ['taken', 'taken == true && false', 'a[0] == 1', 'taken == Math.sin(0)',
    'taken == true and false', 'taken == true and ', 'taken == true or taken == false',
    '(taken == true) and taken == false', 'reason == "x"and taken == false',
    'taken == true and result.constructor.name != null', Array(9).fill('taken == true').join(' and '),
    'selected_action != false', 'selected_action < 0.5', 'ball_distance != "0.4"',
    'ball_distance != null', 'taken == true and selected_action != 5',
    'result.__proto__.foo == 1', 'result.constructor.name != null', 'result.prototype != 2',
    'taken != {}', 'taken == [1]', 'taken > "1"', 'value == 1e500', `value == "${'x'.repeat(513)}"`]) {
    assert.throws(() => parseCondition(invalid), { name: 'Error' }, invalid)
  }
})

test('combined decision aliases read a known distance and the blueprint intent from the matching graph entry', async () => {
  const controller = createBreakpointController({ pause: async () => ({ mode: 'paused', paused: true }) })
  const condition = parseCondition('ball_distance < 0.5 and selected_action != "Shoot"')
  const spec = { graph: 'select_play', node: 'branch:47', player: 'blue_2', sourceHash, condition }
  // Shape and values taken from a Starter Team decision with a real too_far branch.
  const frame = (distance, intent, { known = true, entryGraph = spec.graph, downstream = 'carry' } = {}) => ({
    player: spec.player, tick: 17,
    events: [
      { graph: entryGraph, node: 'entry', values: {
        inputs: { ball_known: known, ball_distance: distance },
        output: intent === undefined ? {} : { intent },
      } },
      { graph: spec.graph, node: spec.node, values: { taken: true } },
    ],
    result: { intent: downstream },
  })
  controller.set(spec)
  assert.equal(await controller.observe(frame(.5, 'too_far'), sourceHash), undefined)
  assert.equal(await controller.observe(frame(.4, 'shoot'), sourceHash), undefined)
  assert.equal(await controller.observe(frame(0, 'search', { known: false }), sourceHash), undefined)
  assert.equal(await controller.observe(frame(.4, undefined), sourceHash), undefined)
  assert.equal(await controller.observe(frame(.4, 'too_far', { entryGraph: 'other' }), sourceHash), undefined)
  const actual = frame(.46312013843915145, 'too_far')
  const hit = await controller.observe(actual, sourceHash)
  assert.deepEqual(hit.breakpoint.condition, condition)
  assert.deepEqual(hit.frame, actual)
  assert.equal(hit.step, 1)
})

test('ignores old source revisions, other seats, unresolved nodes and uncaptured values', async () => {
  let pauses = 0
  const controller = createBreakpointController({ pause: async () => {
    pauses++
    return { mode: 'paused', paused: true }
  } })
  set(controller, 'inputs.distances.0 <= 1.5')
  const values = { inputs: { distances: [1.5] } }
  const frame = makeFrame(values)
  assert.equal(await controller.observe(frame, 'b'.repeat(64)), undefined)
  assert.equal(await controller.observe({ ...frame, player: 'away_2' }, sourceHash), undefined)
  assert.equal(await controller.observe(makeFrame(values, {
    events: [{ ...frame.events[0], unmatched: true }, { ...frame.events[0], node: 'branch:42' }],
  }), sourceHash), undefined)
  assert.equal(await controller.observe(makeFrame({ inputs: { distances: ['1.5'] } }), sourceHash), undefined)
  assert.equal(await controller.observe(makeFrame({ inputs: Object.create({ distances: [0] }) }), sourceHash), undefined)
  const inputs = Object.defineProperty({}, 'distances', { get() { throw Error('getter invoked') } })
  assert.equal(await controller.observe(makeFrame({ inputs }), sourceHash), undefined)
  assert.equal(pauses, 0)
  assert.ok(await controller.observe(frame, sourceHash))
  assert.equal(pauses, 1)
})

test('snapshots the exact first matching decision, waits for clock acknowledgement and disarms', async () => {
  let resolvePause
  const reports = []
  const controller = createBreakpointController({
    pause: () => new Promise(resolve => { resolvePause = resolve }),
    onHit: hit => reports.push(hit),
  })
  set(controller)
  const frame = makeFrame({}, { events: [
    { graph: target.graph, node: target.node, values: { taken: false } },
    { graph: target.graph, node: target.node, values: { taken: true, branch: 'shoot' } },
    { graph: target.graph, node: target.node, values: { taken: true, branch: 'pass' } },
  ] })
  const pending = controller.observe(frame, sourceHash)
  frame.events[1].values.branch = 'edited in live buffer'
  assert.equal(await controller.observe(frame, sourceHash), undefined)
  assert.equal(reports.length, 0)
  assert.throws(() => set(controller), /确认断点暂停/)
  // Rebinding a trace must be allowed to disarm while awaiting the old hit's clock result.
  controller.clear()
  resolvePause({ mode: 'paused', paused: true, decision_ticks: 12, controlToken: 'sensitive-do-not-save' })
  const hit = await pending
  assert.equal(hit.step, 1)
  assert.equal(hit.frame.tick, 9)
  assert.equal(hit.frame.events[1].values.branch, 'shoot')
  assert.deepEqual(hit.clock, { mode: 'paused', paused: true, decision_ticks: 12 })
  assert.equal(controller.hit, hit)
  assert.equal(reports[0], hit)
  assert.equal(await controller.observe(frame, sourceHash), undefined)

  const dir = await mkdtemp(join(tmpdir(), 'efc-breakpoint-'))
  try {
    const file = await persistBreakpointHit(dir, hit)
    const text = await readFile(file, 'utf8')
    assert.equal(text.includes('sensitive-do-not-save'), false)
    assert.deepEqual(JSON.parse(text), hit)
    await persistBreakpointHit(dir, { ...hit, step: 2 })
    assert.deepEqual(await readdir(dir), ['breakpoint-hit.json'])
    assert.equal(JSON.parse(await readFile(file, 'utf8')).step, 2)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a rejected pause remains a hit without a paused state, and disposal suppresses routing', async () => {
  const frame = makeFrame({ taken: true })
  const controller = createBreakpointController({ pause: async () => ({ mode: 'running', paused: false }) })
  set(controller, 'missing != null')
  assert.equal(await controller.observe(frame, sourceHash), undefined)
  set(controller)
  const failed = await controller.observe(frame, sourceHash)
  assert.equal(failed.clock, undefined)
  assert.match(failed.pauseError, /未确认暂停/)
  assert.equal(failed.frame.events[0].values.taken, true)

  let resolve
  const disposing = createBreakpointController({
    pause: ({ signal }) => new Promise(done => { resolve = () => {
      assert.equal(signal.aborted, true)
      done({ mode: 'paused', paused: true })
    } }),
    onHit: () => assert.fail('a disposed session must not route a hit to the new session'),
  })
  set(disposing)
  const pending = disposing.observe(frame, sourceHash)
  disposing.dispose()
  resolve()
  assert.equal(await pending, undefined)
})

test('playtest commands arm the selected branch and can reopen the exact hit', async () => {
  const commands = new Map()
  const viewed = []
  const clock = { mode: 'paused', paused: true }
  const session = {
    mode: 'debug', traceHash: sourceHash, traceSeats: new Set(['home_1', target.player]),
    traceTargets: [{ graph: target.graph, node: target.node, line: 24, label: 'Decide shot' }],
    trace: { focusHit: hit => { viewed.push(hit); return true } },
    breakpoints: createBreakpointController({ pause: async () => clock }),
  }
  const vscode = {
    commands: { registerCommand: (id, callback) => commands.set(id, callback) },
    window: {
      createOutputChannel: () => ({ clear() {}, appendLine() {}, show() { assert.fail('source was focused') } }),
      showQuickPick: async entries => entries.at(-1),
      showInputBox: async options => options.value,
      showErrorMessage: error => assert.fail(error),
      setStatusBarMessage() {},
    },
  }
  registerPlaytestBreakpointCommands(vscode, { subscriptions: [] }, { getSession: () => session })
  await commands.get('brainStudio.playtestSetBreakpoint')()
  const hit = await session.breakpoints.observe(makeFrame({ taken: true }), sourceHash)
  assert.equal(hit.breakpoint.label, 'Decide shot')
  await commands.get('brainStudio.playtestShowBreakpointHit')()
  assert.deepEqual(viewed, [hit])
  await commands.get('brainStudio.playtestSetBreakpoint')()
  await commands.get('brainStudio.playtestClearBreakpoint')()
  assert.equal(await session.breakpoints.observe(makeFrame({ taken: true }), sourceHash), undefined)
  assert.equal(session.breakpoints.hit, hit)
})
