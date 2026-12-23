'use strict'

const { startsRound, generationOf } = require('./index.cjs')
const reward = { progress_weight: 4, goal_weight: 80, collision_weight: -100, timeout_weight: -20 }

// AO resets below 1 m. Pick a preceding, visible navigation target in this play,
// never the origin placeholder in a lost-ball frame or a previous round.
function navigationStart(frames) {
  let previous, target = null
  for (const f of frames) {
    const reset = previous && startsRound(previous, f)
    if (reset || f.phase !== 'PLAY') target = null
    previous = { ...f, generation: generationOf(f) ?? (reset ? undefined : previous?.generation) }
    if (f.phase !== 'PLAY' || !Number.isSafeInteger(f.tick) || f.tick < 0) continue
    if (f.source !== 'camera' || !Number.isFinite(f.bx) || !Number.isFinite(f.by)) continue
    const distance = Math.hypot(f.bx, f.by)
    if (distance > 1 && Number.isFinite(distance)) target = { distance, bearing: Math.atan2(f.by, f.bx), tick: f.tick }
  }
  return target
}

function recipe(scenario, options, gait) {
  const target = navigationStart(scenario.frames)
  if (!target) throw Error('当前比赛片段没有 1 m 外的可见目标')
  const { seed, iterations, environments } = options
  if (![seed, iterations, environments].every(Number.isSafeInteger) || seed < 0 || iterations < 1 || environments < 1)
    throw Error('种子须为非负整数，更新次数和环境数须为正整数')
  if (!options.reward || Object.keys(options.reward).length !== Object.keys(reward).length ||
      Object.keys(reward).some(key => !Number.isFinite(options.reward[key]))) throw Error('AO 奖励配置无效')
  return { kind: 'brain.ao.v1', seed, iterations, environments, gait, target, reward: options.reward }
}
module.exports = { navigationStart, recipe, reward }
