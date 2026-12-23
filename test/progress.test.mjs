import test from 'node:test'
import assert from 'node:assert/strict'
import { summarize } from '../lab/progress.cjs'

const log = (iteration, reward, success, stage = 0, collision = 0.1) => `
################################################################################
                 \x1b[1m Learning iteration ${iteration}/1200 \x1b[0m
                 Mean intrinsic reward: 99.00
                           Mean reward: ${reward}
                       AO/success_rate: ${success}
                     AO/collision_rate: ${collision}
                   AO/curriculum_stage: ${stage}
                                   ETA: 01:00:00
`

test('extracts the current AO block and detects divergent reward and success', () => {
  const { signal, ...metrics } = summarize(log(2, -4, 0.5) + log(3, '-1.2e0', 0.2))
  assert.deepEqual(metrics, { iteration: 3, budget: 1200, meanReturn: -1.2, success: 0.2, collision: 0.1, stage: 0 })
  assert.match(signal, /回报上升.*成功率下降/)
  assert.match(summarize(log(1, 1, 0.2) + log(2, 2, 0.3, 0, 0.2)).signal, /碰撞率.*上升/)
})

test('partial leading and trailing blocks never share measurements', () => {
  assert.equal(summarize('loss 100\nMean reward: 12\n'), null)
  assert.equal(summarize(''), null)
  const fragment = summarize(' AO/success_rate: 0.40\r\nAO/collision_rate: 0.09')
  assert.equal(fragment.iteration, null)
  assert.equal(fragment.success, 0.4)
  const partial = summarize(log(2, 3, 0.9) + 'Learning iteration 3/1200\nMean reward: 5\nAO/success_rate: ')
  assert.equal(partial.iteration, 3)
  assert.equal(partial.meanReturn, 5)
  assert.equal(partial.success, null)
  assert.equal(partial.collision, null)
  assert.equal(partial.stage, null)
})

test('nonfinite and invalid rates stay unknown instead of becoming zeros', () => {
  const result = summarize(log(2, '-inf', 'nan', 3, 1.01))
  for (const key of ['meanReturn', 'success', 'collision', 'stage']) assert.equal(result[key], null)
  assert.match(result.signal, /非有限值/)
})

test('no regression inference across curriculum transitions, restarts or disconnected tails', () => {
  const start = log(10, 3, 0.9)
  for (const next of [log(11, 5, 0.1, 0.54), log(11, 5, 0.1, 1)]) {
    const result = summarize(start + next)
    assert.match(result.signal, /课程阶段/)
    assert.doesNotMatch(result.signal, /成功率下降/)
  }
  for (const step of [0, 15]) assert.match(summarize(start + log(step, 5, 0.1)).signal, /不连续/)
  const dropped = summarize(start + 'client_loop: send disconnect: Broken pipe\n')
  assert.match(dropped.signal, /连接已中断/)
  assert.equal(dropped.iteration, 10)
})
