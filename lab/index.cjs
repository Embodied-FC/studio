'use strict'

const defaults = { approach: 1, retreat: -0.2, near: 0.5, handoff: 0.5, contact: 1, goal: 5 }
const labels = {
  approach: '接近 / m', retreat: '远离 / m', near: '球距 ≤ 0.5 m / s',
  handoff: '追球转进攻意图 / 次', contact: '触球 / 次', goal: '进球 / 次'
}
const keys = Object.keys(defaults)
const metrics = { meanReturn: '平均回报', contactRate: '触球率', goalRate: '进球率' }
const finite = Number.isFinite
const number = x => finite(x) ? String(Number(x.toFixed(4))) : '未知'
const text = x => String(x ?? '未知').replace(/[\r\n]+/g, ' ').replace(/[\\|`*_[\]<>]/g, '\\$&')

function createScenario(frames, index = frames.length - 1, reason = '') {
  if (!Array.isArray(frames) || !Number.isInteger(index) || index < 0 || index >= frames.length)
    throw Error('请选择回放中的有效帧')
  const selected = typeof reason === 'string' ? { reason } : reason
  const snapshot = structuredClone(frames.slice(0, index + 1))
  for (const key of ['intent', 'pilot', 'receipt']) {
    if (selected[key] !== undefined) snapshot[index][key] = structuredClone(selected[key])
  }
  return {
    kind: 'brain.scenario.v1', reason: selected.reason || '', frames: snapshot,
    baseline: { ...defaults }, proposed: { ...defaults, retreat: -1, near: 0, handoff: 0, contact: 2 },
    checkpoints: []
  }
}

function compareCheckpoints(rows = []) {
  if (!Array.isArray(rows)) throw Error('checkpoints 应为数组')
  const names = Object.keys(metrics)
  for (const [i, row] of rows.entries()) {
    if (!Number.isSafeInteger(row?.step) || row.step < 0 || (i && row.step <= rows[i - 1].step)
        || (row.episodes != null && (!Number.isSafeInteger(row.episodes) || row.episodes <= 0))
        || names.some(k => row[k] != null && (!finite(row[k]) || (k.endsWith('Rate') && (row[k] < 0 || row[k] > 1)))))
      throw Error(`无效的 checkpoints[${i}]：step 须递增，回报须为数字，率须在 0 到 1 之间`)
  }
  const delta = Object.fromEntries(names.map(k => [k, rows.length > 1 && finite(rows[0][k]) && finite(rows.at(-1)[k])
    ? rows.at(-1)[k] - rows[0][k] : null]))
  const flat = names.filter(k => k.endsWith('Rate') && delta[k] !== null && delta[k] <= 0)
  const signal = rows.length < 2 ? '至少需要两个检查点才能比较早期信号。'
    : delta.meanReturn > 0 && flat.length ? `回报上升，但${flat.map(k => metrics[k]).join('、')}未上升。请在同一评测条件下复核。`
      : Object.values(delta).every(x => x === null) ? '首尾检查点缺少可比指标。' : '仅比较首尾记录，未检验统计显著性或因果关系。'
  return { rows, delta, signal }
}

function generationOf(frame) {
  return frame.pilot?.generation ?? frame.generation
}

function startsRound(previous, frame) {
  const a = generationOf(previous), b = generationOf(frame)
  return frame.reset === true || (finite(frame.ms) && finite(previous.ms) && frame.ms < previous.ms) ||
    frame.tick <= previous.tick ||
    (a != null && b != null && a !== b) || frame.team !== previous.team || frame.player !== previous.player
}

function readScenario(scenario) {
  analyze(scenario)
  const { kind, reason, frames, baseline, proposed, checkpoints, source, intentSource, sourceTrace } = scenario
  return { kind, reason, frames, baseline, proposed, checkpoints, source, intentSource, sourceTrace }
}

const intentLabel = scenario => scenario.intentSource === 'source' ? '源码轨迹'
  : scenario.intentSource === 'blueprint' ? '蓝图' : '记录'

function analyze(scenario) {
  if (scenario?.kind !== 'brain.scenario.v1' || !Array.isArray(scenario.frames) || !scenario.frames.length)
    throw Error('需要包含至少一帧的 brain.scenario.v1')
  const { frames, baseline, proposed } = scenario
  if (scenario.reason != null && typeof scenario.reason !== 'string') throw Error('失败标记应为文本')
  for (const weights of [baseline, proposed]) {
    if (!weights || keys.some(k => !finite(weights[k])) || Object.keys(weights).some(k => !keys.includes(k)))
      throw Error(`baseline 和 proposed 必须分别提供有限数值权重：${keys.join(', ')}`)
  }
  const terms = Object.fromEntries(keys.map(k => [k, { label: labels[k], value: 0, samples: 0, baseline: 0, proposed: 0 }]))
  const diagnostics = { cameraFrames: 0, closest: null, closestTick: null, reversals: 0, resets: 0,
    missingTime: 0, missingPhase: 0 }
  const warnings = []
  let request = null, previous, direction = 0, totalA = 0, totalB = 0, scored = false
  const active = { contact: false, goal: false }
  const trajectory = frames.map((frame, i) => {
    if (!Number.isSafeInteger(frame?.tick) || frame.tick < 0 || (frame.ms != null && !finite(frame.ms)) ||
        frame.team !== frames[0].team || frame.player !== frames[0].player)
      throw Error(`frames[${i}] 缺少 tick、时间格式无效或混入了其他球员`)
    if (!finite(frame.ms)) diagnostics.missingTime++
    if (!frame.phase) diagnostics.missingPhase++
    const reset = i > 0 && startsRound(previous, frame)
    const generation = generationOf(frame) ?? (reset ? undefined : previous?.generation)
    if (reset) {
      diagnostics.resets++
      request = null
      active.contact = active.goal = false
    }
    const pilot = frame.pilot
    if (pilot?.skill && Number.isInteger(pilot.seq)) request = { skill: pilot.skill, seq: pilot.seq }
    const receipt = frame.receipt ?? pilot?.receipt ?? null
    const matched = request && receipt ? receipt.skill === request.skill && receipt.seq === request.seq : null
    const intent = frame.intent || frame.recorded || null
    const playing = frame.phase === 'PLAY'
    const distance = frame.source === 'camera' && finite(frame.bx) && finite(frame.by) ? Math.hypot(frame.bx, frame.by) : null
    if (distance !== null && playing) {
      diagnostics.cameraFrames++
      if (diagnostics.closest === null || distance < diagnostics.closest) {
        diagnostics.closest = distance
        diagnostics.closestTick = frame.tick
      }
    }
    // Never bridge blind intervals, restarts or stopped play with a progress reward.
    const continuous = i > 0 && !reset && playing && previous.phase === 'PLAY' &&
      finite(frame.ms) && finite(previous.ms) && frame.ms > previous.ms
    const measured = continuous && distance !== null && previous.distance !== null
    const progress = measured ? previous.distance - distance : null
    if (!measured) direction = 0
    if (progress !== null && Math.abs(progress) > 0.001) {
      if (direction > 0 && progress < 0) diagnostics.reversals++
      direction = Math.sign(progress)
    }
    const raw = {
      approach: measured ? Math.max(0, progress) : null,
      retreat: measured ? Math.max(0, -progress) : null,
      near: measured ? (previous.distance <= 0.5 ? (frame.ms - previous.ms) / 1000 : 0) : null,
      handoff: continuous && previous.intent && intent
        ? Number(previous.intent === 'chase' && ['shoot', 'pass', 'dribble'].includes(intent)) : null
    }
    for (const key of ['contact', 'goal']) {
      raw[key] = typeof frame[key] === 'boolean' ? Number(frame[key] && !active[key]) : null
      if (raw[key] !== null) active[key] = frame[key]
    }
    let a = 0, b = 0, observed = false
    for (const k of keys) {
      if (raw[k] === null) continue
      observed = true
      const term = terms[k]
      term.samples++
      term.value += raw[k]
      a += raw[k] * baseline[k]
      b += raw[k] * proposed[k]
    }
    totalA += a
    totalB += b
    scored ||= observed
    if (!finite(totalA) || !finite(totalB)) throw Error(`frames[${i}] 评分溢出`)
    previous = {
      tick: frame.tick, ms: frame.ms, team: frame.team, player: frame.player, phase: frame.phase, generation, source: frame.source, intent, distance,
      progress, request, receipt, matched, raw, baseline: observed ? a : null, proposed: observed ? b : null,
      totalBaseline: scored ? totalA : null, totalProposed: scored ? totalB : null
    }
    return previous
  })
  for (const k of keys) {
    const term = terms[k]
    if (!term.samples) {
      term.value = term.baseline = term.proposed = null
      warnings.push(`${labels[k]}：无可用记录，未计分。`)
    } else {
      term.baseline = term.value * baseline[k]
      term.proposed = term.value * proposed[k]
    }
  }
  const failure = { ...trajectory.at(-1), reason: scenario.reason || '未标注' }
  if (diagnostics.missingTime) warnings.push(`有 ${diagnostics.missingTime} 帧缺少时间戳，未跨这些帧计分。`)
  if (diagnostics.missingPhase) warnings.push(`有 ${diagnostics.missingPhase} 帧缺少比赛阶段，未作为 PLAY 记录。`)
  if (scenario.sourceTrace?.verified === false) warnings.push('轨迹未核验源码版本。')
  if (failure.receipt && !failure.matched) warnings.push('最新回执无法与当前请求配对，不能据此判定执行结果。')
  if (diagnostics.reversals && baseline.approach + baseline.retreat > 0)
    warnings.push('先接近后远离；基线对等距往返仍给正分，可能奖励反复靠近。')
  for (const k of ['contact', 'goal']) {
    if (terms[k].samples && terms[k].samples < frames.length) warnings.push(`${labels[k]}：仅 ${terms[k].samples}/${frames.length} 帧有记录，未记录区间结果未知。`)
  }
  return {
    failure, diagnostics, terms, baseline: scored ? totalA : null, proposed: scored ? totalB : null,
    delta: scored ? totalB - totalA : null, trajectory, checkpoints: compareCheckpoints(scenario.checkpoints), warnings
  }
}

function renderReport(scenario) {
  const result = analyze(scenario)
  const { failure: f, diagnostics: d, terms, trajectory, checkpoints, warnings } = result
  const command = r => r ? `${text(r.skill)} #${text(r.seq)}` : '未知'
  const lines = [
    '# 失败回放 · 离线奖励诊断', '',
    `标记：${text(f.reason)} · tick ${f.tick} · ${number(f.ms)} ms · ${trajectory.length} 帧 · ${text(f.phase)}`,
    `球距 ${number(f.distance)} m（${text(f.source)}） · 计分意图（${intentLabel(scenario)}）${text(f.intent)} · 请求 ${command(f.request)} · 回执 ${command(f.receipt)} ${text(f.receipt?.phase)}${f.matched ? '（已匹配）' : ''}`,
    '', '同一条已记录轨迹的离线重评分。未运行 AO 训练或重新仿真，分差不代表策略改善。', '',
    `基线 **${number(result.baseline)}** · 提案 **${number(result.proposed)}** · 差值 **${number(result.delta)}**`,
    '', '| 奖励项 | 观测量 | 有效样本 | 基线权重 | 基线分 | 提案权重 | 提案分 |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...keys.map(k => {
      const t = terms[k]
      return `| ${t.label} | ${number(t.value)} | ${t.samples} | ${number(scenario.baseline[k])} | ${number(t.baseline)} | ${number(scenario.proposed[k])} | ${number(t.proposed)} |`
    }),
    '', `PLAY 相机帧 ${d.cameraFrames} · 最近 ${number(d.closest)} m（tick ${number(d.closestTick)}） · 由近转远 ${d.reversals} 次 · 重置 ${d.resets} 次。`,
    '球距变化包含球自身运动；近球时间按区间起点累计。意图切换和技能回执不能证明触球或进球，事件仅按显式布尔记录的上升沿计数。',
    '', ...warnings.map(w => `- ${w}`), '', '## 早期检查点', '', checkpoints.signal
  ]
  if (checkpoints.rows.length) {
    lines.push('', '| step | 局数 | 平均回报 | 触球率 | 进球率 |', '|---|---:|---:|---:|---:|')
    const row = r => Object.keys(metrics).map(k => number(r[k])).join(' | ')
    for (const r of checkpoints.rows) lines.push(`| ${r.step} | ${number(r.episodes)} | ${row(r)} |`)
    lines.push(`| 首尾差 | | ${row(checkpoints.delta)} |`)
  }
  lines.push('', '## 轨迹', '', '| tick | ms | 意图 | 球距 m | 接近量 m | 基线累计 | 提案累计 |', '|---:|---:|---|---:|---:|---:|---:|')
  const stride = Math.ceil(trajectory.length / 20)
  for (const [i, r] of trajectory.entries()) {
    if (i % stride && i < trajectory.length - 3 && r.tick !== d.closestTick) continue
    lines.push(`| ${r.tick} | ${number(r.ms)} | ${text(r.intent)} | ${number(r.distance)} | ${number(r.progress)} | ${number(r.totalBaseline)} | ${number(r.totalProposed)} |`)
  }
  if (stride > 1) lines.push('', '表格节选；总分包含全部帧，JSON 保留逐帧明细。')
  return lines.join('\n') + '\n'
}

module.exports = { createScenario, readScenario, analyze, renderReport, startsRound, generationOf, intentLabel }
