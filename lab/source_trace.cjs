'use strict'

const { createScenario } = require('./index.cjs')
const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
const text = value => typeof value === 'string' && value.trim() ? value.trim() : undefined
const nonnegative = value => Number.isFinite(value) && value >= 0 ? value : undefined
const flag = value => typeof value === 'boolean' ? value : undefined
const stage = value => text(value)?.toUpperCase().replace(/[\s-]+/g, '_')
const stoppedStages = new Set(['PAUSE', 'STOP', 'GET_READY', 'SET'])
const intents = new Set(['find', 'search', 'chase', 'shoot', 'kick', 'pass', 'assist', 'retreat', 'dribble',
  'hold', 'stop', 'walk', 'walk_kick', 'vision_kick', 'guard', 'intercept', 'recovery', 'ready', 'navigate',
  'localize', 'no_selection', 'unmapped'])

function identity(frame) {
  const observation = record(record(frame.result).observation)
  return [observation.team ?? observation.team_id ?? null,
    String(observation.player ?? observation.player_id ?? frame.player)]
}

function sample(frame) {
  const result = record(frame.result), observation = record(result.observation)
  const ball = record(observation.ball)
  const measured = observation.source === 'camera' ||
    (observation.source === undefined && ball.visible === true && ball.valid === true)
  const [bx, by] = observation.source === 'camera' ? [observation.bx, observation.by] : [ball.x, ball.y]
  const camera = measured && Number.isFinite(bx) && Number.isFinite(by)
  const timeNs = nonnegative(result.time_ns)
  const output = record(result.output), selected = record(result.selected_intent)
  const action = [selected.action, output.action, output.intent, output.decision, result.action,
    result.intent, result.decision, result.output, frame.result].map(value => text(value)?.toLowerCase())
    .find(value => intents.has(value))
  const phase = stage(observation.phase) ?? stage(observation.game_state)
  const stopped = [observation.sub_state, observation.sub_state_type].some(value => stoppedStages.has(stage(value)))
  const commands = Array.isArray(result.commands) ? result.commands : undefined
  const receipts = Array.isArray(result.skill_receipts) ? result.skill_receipts : undefined
  const receipt = result.receipt ?? receipts?.at(-1)
  const command = Number.isSafeInteger(receipt?.seq)
    ? commands?.find(c => c?.sequence === receipt.seq && c?.type === receipt.skill) : undefined
  const skill = text(result.skill ?? command?.type)
  const seq = result.seq ?? command?.sequence
  const terminal = frame.events.findLast(call => !call.unmatched)?.label
  const [team, player] = identity(frame)
  return {
    tick: frame.tick, ms: nonnegative(observation.ms) ?? (timeNs === undefined ? null : timeNs / 1e6),
    team, player, phase: phase === 'PLAY' && stopped ? 'STOP' : phase,
    source: camera ? 'camera' : text(observation.source) === 'camera' ? 'unknown' : text(observation.source),
    bx: camera ? bx : undefined, by: camera ? by : undefined,
    intent: ({ search: 'find', kick: 'shoot' })[action] ?? action,
    generation: result.generation ?? observation.generation, reset: flag(result.reset ?? observation.reset),
    contact: flag(observation.contact ?? result.contact), goal: flag(observation.goal ?? result.goal),
    pilot: skill && Number.isSafeInteger(seq) ? { skill, seq } : undefined,
    receipt, commands, receipts, terminal
  }
}

function freezeSourceScenario(trace, frames, index) {
  const selected = frames[index]
  if (!selected) throw Error('请选择回放中的有效帧')
  const [team, player] = identity(selected)
  const prefix = frames.slice(0, index + 1).filter(frame => {
    const [otherTeam, otherPlayer] = identity(frame)
    return otherTeam === team && otherPlayer === player
  })
  return {
    ...createScenario(prefix.map(sample)),
    source: trace.origin, intentSource: 'source',
    sourceTrace: { hash: trace.hash, verified: trace.verified }
  }
}

module.exports = { freezeSourceScenario }
