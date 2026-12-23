'use strict'

const { stripVTControlCharacters } = require('node:util')

const fields = new Map([
  ['Mean reward', 'meanReturn'],
  ['AO/success_rate', 'success'],
  ['AO/collision_rate', 'collision'],
  ['AO/curriculum_stage', 'stage']
])
const stages = ['静态目标', '移动目标', '移动目标和障碍物']

function block(iteration = null, budget = null) {
  return { iteration, budget, success: null, collision: null, stage: null, meanReturn: null }
}

function diagnosis(now, prev) {
  if (now.iteration === null) return '日志片段缺少迭代编号，无法比较趋势。'
  if (prev && (now.iteration !== prev.iteration + 1 || now.budget !== prev.budget))
    return '日志迭代不连续或训练预算已变，等待连续记录。'
  // The runner averages the stage over a rollout. A fractional value spans a curriculum change.
  if ([now, prev].some(row => row?.stage != null && !Number.isInteger(row.stage)))
    return '课程阶段切换中，等待同一阶段的完整记录。'
  if (prev && prev.stage !== now.stage)
    return prev.stage === null || now.stage === null ? '课程阶段信息不完整，暂不比较。'
      : `课程阶段已切换：${stages[prev.stage]} → ${stages[now.stage]}，暂不比较。`
  if (now.success === null || now.meanReturn === null) return '本轮回报或成功率尚未记录。'
  if (prev?.success == null || prev.meanReturn === null) return '等待下一轮记录以比较回报与成功率。'
  const prefix = now.stage === null ? '课程阶段未知；' : ''
  if (now.meanReturn > prev.meanReturn && now.success < prev.success)
    return prefix + '回报上升，但成功率下降。请复核奖励项与任务目标。'
  if (now.collision !== null && prev.collision !== null && now.collision > prev.collision)
    return prefix + '碰撞率较上一轮上升，关注避障表现。'
  return prefix + '已对比相邻两轮，持续观察成功率与碰撞率。'
}

function summarize(logText) {
  if (typeof logText !== 'string') return null
  let now = block(), prev = null, related = false, disconnected = false
  let invalid = new Set()
  for (const line of stripVTControlCharacters(logText).split(/[\r\n]+/)) {
    const header = line.match(/\bLearning iteration\s+(\d+)\s*\/\s*(\d+)\b/)
    if (header) {
      prev = now.iteration === null || disconnected || invalid.size ? null : now
      now = block(Number(header[1]), Number(header[2]))
      related = true
      disconnected = false
      invalid = new Set()
      continue
    }
    if (/broken pipe|connection (?:to .+ closed|reset by peer|timed out)|disconnected from/i.test(line))
      disconnected = true
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const key = fields.get(line.slice(0, colon).trim())
    if (!key) continue
    if (key !== 'meanReturn') related = true
    const token = line.slice(colon + 1).trim()
    if (!token) continue
    const value = Number(token)
    const valid = Number.isFinite(value) && (key === 'meanReturn' || (value >= 0 && value <= (key === 'stage' ? 2 : 1)))
    now[key] = valid ? value : null
    if (!valid) invalid.add(key)
  }
  if (!related) return null
  const signal = invalid.size ? '指标出现非有限值或超出范围，请检查训练日志。' : diagnosis(now, prev)
  return { ...now, signal: disconnected ? `日志连接已中断，显示最后记录。${signal}` : signal }
}

module.exports = { summarize }
