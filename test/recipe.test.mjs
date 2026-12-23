import assert from 'node:assert/strict'
import test from 'node:test'
import { navigationStart, recipe, reward } from '../lab/recipe.cjs'
import { analyze, createScenario } from '../lab/index.cjs'

const start = { tick: 1, ms: 100, source: 'camera', phase: 'PLAY', bx: 2, by: 0, generation: 1 }
const lost = { ...start, tick: 2, ms: 200, source: 'unknown' }
const options = { seed: 0, environments: 8, iterations: 1, reward }

test('AO uses the latest usable PLAY target and does not inherit offline diagnostic weights', () => {
  const s = createScenario([start, { ...lost, source: 'camera', bx: 0, by: -3 },
    { ...start, tick: 3, ms: 300, bx: 1 }, { ...lost, tick: 4, ms: 400 }])
  const result = recipe(s, options, '/gait.pt')
  assert.deepEqual(result.target, { distance: 3, bearing: -Math.PI / 2, tick: 2 })
  assert.deepEqual(result.reward, reward)
  assert.equal(navigationStart([{ ...start, source: 'team' }, lost]), null)
  assert.equal(navigationStart([{ ...start, bx: 1 }]), null)
})

test('AO cannot look across a restart, new generation, clock rollback or stoppage', () => {
  for (const change of [{ generation: 2 }, { pilot: { generation: 2 } }, { ms: 0 }, { tick: 0 }, { reset: true }]) {
    const s = createScenario([start, { ...lost, ...change }])
    assert.equal(analyze(s).diagnostics.resets, 1)
    assert.equal(navigationStart(s.frames), null)
  }
  for (const change of [{ phase: 'STOP' }, { player: 3 }, { team: 4 }])
    assert.equal(navigationStart([start, { ...lost, ...change }, { ...lost, tick: 3, ms: 300 }]), null)
  const gap = [start, { ...lost, generation: undefined }, { ...lost, tick: 3, ms: 300, generation: 2 }]
  assert.equal(navigationStart(gap), null)
  assert.equal(analyze(createScenario(gap)).diagnostics.resets, 1)
})

test('AO rejects unknown targets and invalid job settings', () => {
  assert.throws(() => recipe(createScenario([lost]), options, '/gait.pt'), /可见目标/)
  for (const change of [{ seed: -1 }, { iterations: 0 }, { environments: 1.5 }, { reward: null },
    { reward: { ...reward, extra: 1 } }, { reward: { ...reward, goal_weight: NaN } }])
    assert.throws(() => recipe(createScenario([start]), { ...options, ...change }, '/gait.pt'))
})
