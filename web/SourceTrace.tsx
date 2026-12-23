import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import {
  Activity, ArrowRight, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleDot,
  Eye, FastForward, Flag, FlaskConical, ListTree, Pause, Play, Radio, SlidersHorizontal, StepForward, X,
} from 'lucide-react'
import { Selector, Tool } from './kit'
import { color, key, pretty, show } from './format'
import type { Call, Recording } from './sourceModel'
import './source-trace.css'

type TraceFrame = Recording['frames'][number]
type TraceScalar = string | number | boolean | null
const operators = [['eq', '='], ['ne', '≠'], ['gt', '>'], ['gte', '≥'], ['lt', '<'], ['lte', '≤']] as const
export type SourceTraceCondition = {
  path: string; operator: typeof operators[number][0]; value: TraceScalar
}
type TraceNode = { graph: string; node: string; label: string }
export type SourceTraceBreakpoint = TraceNode & { condition?: SourceTraceCondition }
type Props = {
  trace: Recording; frames: Recording['frames']; index: number; step: number; player: string
  live: boolean; frozen: boolean; onFreeze?: () => void
  filter: (player: string) => void; seek: (index: number, step?: number) => void; close?: () => void
  onExperiment?: () => void
  breakpoints?: readonly SourceTraceBreakpoint[]; scorers?: readonly TraceNode[]
  onLocateBreakpoint?: (graph: string, node: string) => void
  onRemoveBreakpoint?: (graph: string, node: string) => void
  onChangeBreakpoint?: (graph: string, node: string, condition?: SourceTraceCondition) => void
}

const emptyNodes = [] as const
const fieldPath = /^[a-zA-Z_][\w-]*(?:\.(?:[a-zA-Z_][\w-]*|\d+))*$/
const record = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const scalar = (value: unknown): value is TraceScalar =>
  value === null || typeof value === 'string' || typeof value === 'boolean' || finite(value) !== undefined

function matchesCondition(frame: TraceFrame, call: Call, condition: SourceTraceCondition) {
  const { path, operator, value } = condition
  if (!fieldPath.test(path)) return false
  const fields = { ...record(call.values), values: call.values, status: call.status, result: frame.result,
    tick: frame.tick, player: frame.player }
  const actual = path.split('.').reduce<unknown>((object, field) =>
    object && typeof object === 'object' && Object.hasOwn(object, field)
      ? (object as Record<string, unknown>)[field] : undefined, fields)
  if (!scalar(actual)) return false
  if (operator === 'eq') return actual === value
  if (operator === 'ne') return actual !== value
  if (typeof actual !== 'number' || typeof value !== 'number') return false
  return operator === 'gt' ? actual > value : operator === 'gte' ? actual >= value
    : operator === 'lt' ? actual < value : actual <= value
}

export function findTraceBreakpoint(frame: TraceFrame, start: number, breakpoints: readonly SourceTraceBreakpoint[]) {
  if (!breakpoints.length) return
  const nodes = new Map(breakpoints.map(bp => [key(bp.graph, bp.node), bp]))
  for (let step = start; step < frame.events.length; step++) {
    const call = frame.events[step]
    if (call.unmatched) continue
    const bp = nodes.get(key(call.graph, call.node))
    if (bp && (!bp.condition || matchesCondition(frame, call, bp.condition))) return { step, breakpoint: bp }
  }
}

const knownActions = new Set(['find', 'search', 'chase', 'shoot', 'kick', 'pass', 'assist', 'retreat',
  'dribble', 'hold', 'stop', 'walk', 'walk_kick', 'vision_kick', 'guard', 'intercept', 'recovery',
  'ready', 'navigate', 'localize', 'no_selection', 'unmapped'])
const action = (value: unknown) => {
  if (typeof value !== 'string') return
  const id = value.trim().toLowerCase()
  return knownActions.has(id) ? id === 'search' ? 'find' : id : undefined
}
const distance = (x: unknown, y: unknown) => {
  const nx = finite(x), ny = finite(y)
  return nx === undefined || ny === undefined ? undefined : finite(Math.hypot(nx, ny))
}
const baseScores = [
  ['shoot', '射门', '#ff9663'], ['pass', '传球', '#c49bf7'], ['dribble', '带球', '#dab960'],
] as const
const seriesColors = ['#81acfb', '#65e4be', '#ffb184', '#c49bf7', '#f77c91', '#dac17e']
type Score = { id: string; label: string; tint: string; values: (number | undefined)[] }
type ActionRange = { start: number; end: number; action?: string }

export function sourceTraceTimeline(frames: readonly TraceFrame[], scorers: readonly TraceNode[] = []) {
  const times: (number | undefined)[] = [], distances: (number | undefined)[] = [], ranges: ActionRange[] = []
  const scores = new Map<string, Score>()
  const scorerNodes = new Map(scorers.map(n => [key(n.graph, n.node), n]))
  const samePlayer = frames.every(f => f.player === frames[0].player)
  function score(id: string, label: string, index: number, value: unknown, tint?: string) {
    const n = finite(value)
    if (n === undefined) return
    if (!scores.has(id)) {
      if (scores.size >= 6) return
      scores.set(id, { id, label, tint: tint ?? seriesColors[scores.size], values: Array(frames.length).fill(undefined) })
    }
    scores.get(id)!.values[index] = n
  }
  frames.forEach((frame, i) => {
    const result = record(frame.result), observation = record(result?.observation)
    const timeNs = finite(result?.time_ns), simTime = finite(result?.simTime)
    times.push(timeNs === undefined
      ? finite(observation?.ms) ?? (simTime === undefined ? undefined : finite(simTime * 1000))
      : timeNs / 1e6)
    if (!samePlayer) return
    const ball = record(observation?.ball)
    distances[i] = ball ? (ball.valid === true ? distance(ball.x, ball.y) : undefined)
      : observation?.source === 'unknown' ? undefined : distance(observation?.bx, observation?.by)
    if (!observation) {
      const entry = frame.events.find(call => call.node === 'entry' && !call.unmatched)
      const inputs = record(record(entry?.values)?.inputs)
      if (inputs && inputs.visible !== false && inputs.known !== false && inputs.detected !== false) {
        const range = finite(inputs.ball_range)
        distances[i] = distance(inputs.ball_x, inputs.ball_y) ?? (range !== undefined && range >= 0 ? range : undefined)
      }
    }
    const output = record(result?.output) ?? result
    const selected = record(result?.selected_intent)
    const booster = Array.isArray(result?.players)
      ? result.players.find(p => Array.isArray(p) && String(p[0]) === frame.player) : undefined
    const id = action(selected?.action ?? output?.action ?? output?.intent ?? output?.decision ??
      (typeof frame.result === 'string' ? frame.result : result?.output)) ??
      (typeof booster?.[1] === 'string' && booster[1] ? booster[1] : undefined)
    const last = ranges.at(-1)
    if (last && last.action === id) last.end = i
    else ranges.push({ start: i, end: i, action: id })
    if (Array.isArray(result?.scores) && Number.isSafeInteger(result.selected))
      score('position', '所选站位', i, result.scores[result.selected as number])
    if (Array.isArray(result?.receiver_evaluations)) for (const item of result.receiver_evaluations) {
      const evaluation = record(item)
      const candidate = Array.isArray(evaluation?.candidates)
        ? evaluation.candidates.map(record).find(c => c && c.id === evaluation.selected) : undefined
      score('receiver', '所选接应', i, candidate?.score)
    }
    for (const [id, text, tint] of baseScores) {
      score(`recorded:${id}`, text, i, record(output?.scores)?.[id], tint)
      // Pilot generates these estimates from its observation, distinct from a node's output.
      score(`estimate:${id}`, `${text}预估`, i, observation?.[id], tint)
    }
    if (scorerNodes.size) for (const call of frame.events) {
      if (call.unmatched) continue
      const id = key(call.graph, call.node), source = scorerNodes.get(id)
      if (source) score(id, source.label, i, record(call.values)?.output)
    }
  })
  const first = times[0], last = times.at(-1)
  const duration = first !== undefined && last !== undefined ? last - first : 0
  const timed = duration > 0 && times.every((t, i) => t !== undefined && (!i || t >= times[i - 1]!))
  const positions = times.map((time, i) => timed ? (time! - first!) / duration : i / Math.max(1, frames.length - 1))
  return { distances, ranges, scores: [...scores.values()], positions, times, timed, samePlayer }
}

// Work in normalized coordinates; a missing sample starts a new line.
function seriesPaths(series: readonly (number | undefined)[][], positions: number[]) {
  let low = Infinity, high = -Infinity
  for (const values of series) for (const v of values) {
    if (v !== undefined) { low = Math.min(low, v); high = Math.max(high, v) }
  }
  const scale = Math.max(Math.abs(low), Math.abs(high), 1)
  const span = high / scale - low / scale
  return series.map(values => {
    let previous = false
    return values.map((value, i) => {
      if (value === undefined) { previous = false; return '' }
      const x = Math.round(positions[i] * 1000), y = span ? Math.round(29 - 26 * (value / scale - low / scale) / span) : 16
      const point = `${previous ? 'L' : 'M'}${x} ${y}`
      previous = true
      return point + (values[i + 1] === undefined && values[i - 1] === undefined ? (x < 996 ? 'h4' : 'h-4') : '')
    }).join('')
  })
}

function plotX(positions: number[], i: number) {
  return i <= 0 ? 0 : i >= positions.length ? 1000 : (positions[i - 1] + positions[i]) * 500
}

function SourceLanes({ frames, timing, index, seek, live }: {
  frames: TraceFrame[]; timing: ReturnType<typeof sourceTraceTimeline>
  index: number; seek: (index: number) => void; live: boolean
}) {
  const { positions, distances, ranges, scores, times, timed, samePlayer } = timing
  const last = frames.length - 1, marks = Math.min(6, frames.length)
  const plot = useMemo(() => ({
    distance: seriesPaths([distances], positions)[0],
    scores: seriesPaths(scores.map(s => s.values), positions),
    bands: ranges.reduce((groups, band) => {
      if (!band.action) return groups
      const start = plotX(positions, band.start), end = plotX(positions, band.end + 1)
      const value = groups.get(band.action) ?? []
      value.push(`M${start} 0H${end}V24H${start}Z`)
      return groups.set(band.action, value)
    }, new Map<string, string[]>()),
  }), [timing])
  const current = ranges.find(band => index >= band.start && index <= band.end)?.action
  const onPointer = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    const rect = event.currentTarget.getBoundingClientRect()
    const position = (event.clientX - rect.left) / rect.width
    let lo = 0, hi = last
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (positions[mid] < position) lo = mid + 1
      else hi = mid
    }
    seek(lo && Math.abs(positions[lo - 1] - position) < Math.abs(positions[lo] - position) ? lo - 1 : lo)
  }
  return <div className={`lanes source-trace-lanes${live ? ' live' : ''}${scores.length ? ' has-scores' : ''}`}>
    <div className="lane-labels">
      <span>{timed ? '时间 (s)' : 'Tick'}</span>
      <span><Activity size={14}/>球距 <small>{distances[index] === undefined ? '—' : `${distances[index].toFixed(2)} m`}</small></span>
      {scores.length > 0 && <span className="source-score-label"><Activity size={14}/>评分</span>}
      <span className="source-action-label"><Flag size={13}/>动作</span>
    </div>
    <div className="tracks" onPointerDown={event => {
      if (live || !last) return
      event.currentTarget.setPointerCapture(event.pointerId)
      onPointer(event)
    }} onPointerMove={onPointer}>
      <div className="ruler" aria-hidden="true">{Array.from({ length: marks }, (_, i) => {
        const fraction = i / Math.max(1, marks - 1), sample = Math.round(last * fraction)
        return <span key={sample} style={{ left: `${(timed ? fraction : positions[sample]) * 100}%` }}>
          {timed ? ((times[last]! - times[0]!) * fraction / 1e3).toFixed(2) : frames[sample].tick}
        </span>
      })}</div>
      <div className="source-trace-plot">
        {plot.distance ? <svg viewBox="0 0 1000 32" preserveAspectRatio="none" role="img" aria-label="录制球距">
          <path d={plot.distance} fill="none" stroke="#81acfb" strokeWidth="1.7" vectorEffect="non-scaling-stroke"/>
        </svg> : <small>无球距记录</small>}
      </div>
      {scores.length > 0 && <div className="source-trace-plot">
        <svg viewBox="0 0 1000 32" preserveAspectRatio="none" role="img" aria-label="录制评分曲线">
          {scores.map((s, i) => <path key={s.id} d={plot.scores[i]} fill="none" stroke={s.tint}
            strokeWidth="1.5" vectorEffect="non-scaling-stroke"/>)}
        </svg>
        <div className="source-score-legend">{scores.map(s => <small key={s.id} title={s.label} style={{ color: s.tint }}>
          {s.label} {show(s.values[index])}
        </small>)}</div>
      </div>}
      <div className="bands source-action-bands" title={current ? pretty(current) : '无动作记录'}>
        {plot.bands.size ? <>
          <svg viewBox="0 0 1000 24" preserveAspectRatio="none" role="img" aria-label={`动作区间 · ${pretty(current ?? '')}`}>
            {[...plot.bands].map(([id, paths]) => <path key={id} d={paths.join('')} fill={color(id)} opacity=".3"/>)}
          </svg>
          {ranges.map(band => {
            const start = plotX(positions, band.start), width = plotX(positions, band.end + 1) - start
            return band.action && width >= 65 ? <span key={band.start} title={pretty(band.action)}
              style={{ left: `${start / 10}%`, width: `${width / 10}%`, '--band': color(band.action) } as CSSProperties}>
              <b>{pretty(band.action)}</b>
            </span> : null
          })}
        </> : <small>{samePlayer ? '无动作记录' : '全部球员'}</small>}
      </div>
      <b className="playhead" aria-hidden="true" style={{ left: `${positions[index] * 100}%` }}/>
    </div>
  </div>
}

function TraceEvents({ frame, step, seek, detailed }: {
  frame: TraceFrame; step: number; seek: (step: number) => void; detailed: boolean
}) {
  const selected = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [step, frame, detailed])
  return <div className={`trace-events${detailed ? ' trace-rows source-trace-rows' : ''}`}>
    {frame.events.map((call, i) => <button key={i} ref={i === step ? selected : null}
      className={`${call.unmatched ? 'unmatched' : ''} ${i === step ? 'selected' : ''}`}
      data-node={call.node} title={call.error || call.graph || call.label} aria-pressed={i === step}
      onClick={() => seek(i)}>
      <small>{i + 1}</small>
      {detailed && call.graph && <><small>{call.graph}</small><ArrowRight size={13}/></>}
      <b>{call.label}</b>
      {call.status && <code className={['FAILURE', 'ERROR'].includes(call.status) ? 'warn' : ''}>{call.status}</code>}
      {call.unmatched && <small>未定位</small>}
      {detailed && call.values !== undefined && <code className="trace-values">{JSON.stringify(call.values)}</code>}
    </button>)}
    {!frame.events.length && <small>此帧无调用记录</small>}
  </div>
}

function ConditionEditor({ breakpoint, change, dismiss }: {
  breakpoint: SourceTraceBreakpoint; change: (condition?: SourceTraceCondition) => void; dismiss: () => void
}) {
  const condition = breakpoint.condition
  const [path, setPath] = useState(condition?.path ?? '')
  const [operator, setOperator] = useState<SourceTraceCondition['operator']>(condition?.operator ?? 'eq')
  const [value, setValue] = useState(condition ? JSON.stringify(condition.value) : '')
  const [error, setError] = useState('')
  return <form className="source-condition" onSubmit={e => {
    e.preventDefault()
    const field = path.trim()
    if (!fieldPath.test(field)) { setError('字段路径无效'); return }
    let parsed: unknown
    try { parsed = JSON.parse(value) } catch { setError('请输入 JSON 标量，字符串需加引号'); return }
    if (!scalar(parsed) || (operator !== 'eq' && operator !== 'ne' && typeof parsed !== 'number')) {
      setError('比较值与运算符不匹配'); return
    }
    change({ path: field, operator, value: parsed })
    dismiss()
  }}>
    <input aria-label="断点字段" placeholder="inputs.distance" value={path} onChange={e => setPath(e.target.value)} autoFocus/>
    <Selector title="断点运算符" value={operator} options={operators.map(([op, symbol]) => [op, symbol])}
      onChange={op => setOperator(op as SourceTraceCondition['operator'])}/>
    <input aria-label="断点值" placeholder="0.65" value={value} onChange={e => setValue(e.target.value)}/>
    <button type="submit" aria-label="保存断点条件" title="保存断点条件"><Check/></button>
    {condition && <button className="source-clear-condition" type="button" onClick={() => { change(); dismiss() }}>清除条件</button>}
    <Tool title="取消编辑" onClick={dismiss}><X/></Tool>
    {error && <small role="alert" className="warn">{error}</small>}
  </form>
}

export function SourceTrace({ trace, frames, index, step, player, live, frozen, onFreeze, filter,
  seek, close, breakpoints = emptyNodes, scorers = emptyNodes, onLocateBreakpoint, onRemoveBreakpoint,
  onChangeBreakpoint, onExperiment }: Props) {
  const [tab, setTab] = useState<'timeline' | 'events' | 'breaks'>('timeline')
  const [mini, setMini] = useState(false)
  const [editing, setEditing] = useState('')
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [hit, setHit] = useState<SourceTraceBreakpoint>()
  const controls = useRef({ seek, breakpoints })
  const players = useMemo(() => [...new Set(trace.frames.map(f => f.player))], [trace])
  const timing = useMemo(() => sourceTraceTimeline(frames, scorers), [frames, scorers])
  const frame = frames[index]
  const nextStep = step + 1
  const hasStep = nextStep < (frame?.events.length ?? 0)
  const end = index >= frames.length - 1
  const replay = !live && !frozen && !onFreeze

  useEffect(() => { controls.current = { seek, breakpoints } }, [seek, breakpoints])
  useEffect(() => { setPlaying(false); setHit(undefined) }, [frames, replay])
  function stopAtBreakpoint(i: number, start: number) {
    const match = findTraceBreakpoint(frames[i], start, controls.current.breakpoints)
    if (!match) return false
    setPlaying(false)
    setHit(match.breakpoint)
    controls.current.seek(i, match.step)
    return true
  }
  useEffect(() => {
    if (!replay || !playing || end) return
    const elapsed = timing.timed ? timing.times[index + 1]! - timing.times[index]! : 125
    const timeout = window.setTimeout(() => {
      if (!stopAtBreakpoint(index + 1, 0)) {
        controls.current.seek(index + 1)
        if (index + 1 === frames.length - 1) setPlaying(false)
      }
    }, Math.min(2_147_483_647, Math.max(16, elapsed / speed)))
    return () => window.clearTimeout(timeout)
  }, [replay, playing, index, speed, frames, timing, end])

  if (!frame) return null
  function move(i: number, position?: number) {
    setPlaying(false)
    setHit(undefined)
    seek(i, position)
  }
  function play() {
    if (playing) { setPlaying(false); return }
    setHit(undefined)
    const restart = end && (step < 0 || !hasStep)
    const i = restart ? 0 : index
    if (stopAtBreakpoint(i, restart ? 0 : nextStep)) return
    if (restart || end) seek(i)
    if (i < frames.length - 1) setPlaying(true)
  }
  return <section className="dock source-trace" aria-label="调试台">
    <div className="dock-head">
      <div className="tabs" aria-label="调试视图">
        {([['timeline', '时间轴', Activity], ['events', '执行轨迹', ListTree], ['breaks', '断点', CircleDot]] as const)
          .map(([id, label, Glyph]) => <button type="button" key={id} aria-label={label} aria-pressed={tab === id && !mini}
            className={tab === id && !mini ? 'active' : ''} onClick={() => { setTab(id); setMini(false) }}>
            <Glyph/><span>{label}</span>{id === 'breaks' && breakpoints.length > 0 && <small>{breakpoints.length}</small>}
          </button>)}
      </div>
      <div className="transport">
        <Tool title="上一帧" disabled={live || !index} onClick={() => move(index - 1)}><ChevronLeft/></Tool>
        {replay && <Tool title={playing ? '暂停' : '播放'} disabled={frames.length < 2 && (!breakpoints.length || !frame.events.length)}
          className="playback" onClick={play}>{playing ? <Pause/> : <Play/>}</Tool>}
        {onFreeze && <Tool title={frozen ? '恢复实时视图' : '冻结实时视图'} onClick={onFreeze}>
          {frozen ? <Play/> : <Pause/>}
        </Tool>}
        <Tool title="下一帧" disabled={live || end} onClick={() => move(index + 1)}><ChevronRight/></Tool>
        <Tool title="单步节点" disabled={live || (!hasStep && end)} className="lit"
          onClick={() => hasStep ? move(index, nextStep) : move(index + 1, 0)}><StepForward/></Tool>
        <Tool title="最后一帧" className="skip-end" disabled={live || end} onClick={() => move(frames.length - 1)}><FastForward/></Tool>
        {replay && frames.length > 1 && <Selector title="播放速度" value={String(speed)} onChange={s => setSpeed(+s)}
          options={[.25, .5, 1, 2, 4].map(s => [String(s), `${s}×`])}/>}
        <Tool title={mini ? '展开调试台' : '收起调试台'} aria-expanded={!mini} onClick={() => setMini(!mini)}>
          {mini ? <ChevronUp/> : <ChevronDown/>}
        </Tool>
        {close && <Tool title="关闭轨迹" onClick={close}><X/></Tool>}
      </div>
      <div className="source-trace-meta">
        <span className={trace.verified ? 'health' : 'pending'} title={trace.origin}>
          {live && <Radio size={14}/>}{live ? '跟随' : frozen ? '视图已冻结' : '实录'} · {trace.verified ? '源码一致' : '版本未核验'}
        </span>
        {players.length > 1 ? <Selector value={player} title="球员" onChange={filter}
          options={[['', '全部球员'], ...players.map((id): [string, string] => [id, `#${id}`])]}/>
          : <small>{frame.player === 'Python' ? frame.player : `#${frame.player}`}</small>}
        <span className="tick">Tick <b>{frame.tick}</b></span>
        {onExperiment && <Tool title={live ? '冻结实时视图后创建实验' : '从当前帧创建实验'}
          disabled={live} onClick={() => { setPlaying(false); onExperiment() }}><FlaskConical size={15}/></Tool>}
        {hit && <span className="source-break-hit" role="status"><CircleDot size={13}/>断点暂停 · {hit.label}</span>}
      </div>
    </div>
    {!mini && <div className="source-trace-content">
      <div className="scrub">
        <input type="range" aria-label="轨迹帧" min={0} max={frames.length - 1} step={1}
          disabled={live || frames.length < 2} value={index} onChange={e => move(+e.target.value)}/>
        <small>{index + 1} / {frames.length}</small>
      </div>
      {tab === 'timeline' && <SourceLanes frames={frames} timing={timing} index={index} seek={move} live={live}/>}
      {tab !== 'breaks' ? <TraceEvents frame={frame} step={step} seek={i => move(index, i)} detailed={tab === 'events'}/>
        : <div className="trace-rows source-break-rows">
          {!breakpoints.length && <span className="empty-text"><CircleDot size={15}/>无断点</span>}
          {breakpoints.map(bp => {
            const id = key(bp.graph, bp.node)
            return <div key={id} className="source-break-entry">
              <div className="source-break-row">
                <button className="source-break-location" disabled={!onLocateBreakpoint} onClick={() => onLocateBreakpoint?.(bp.graph, bp.node)}>
                  <Eye size={15}/><small>{bp.graph}</small><ArrowRight size={13}/><b>{bp.label}</b>
                </button>
                {bp.condition && <code title={`${bp.condition.path} ${bp.condition.operator} ${JSON.stringify(bp.condition.value)}`}>
                  {bp.condition.path} {operators.find(([op]) => op === bp.condition?.operator)?.[1]} {JSON.stringify(bp.condition.value)}
                </code>}
                {onChangeBreakpoint && <Tool title="编辑断点条件" aria-expanded={editing === id}
                  onClick={() => setEditing(editing === id ? '' : id)}><SlidersHorizontal/></Tool>}
                {onRemoveBreakpoint && <Tool title="删除断点" onClick={() => onRemoveBreakpoint(bp.graph, bp.node)}><X/></Tool>}
              </div>
              {editing === id && onChangeBreakpoint && <ConditionEditor breakpoint={bp}
                change={condition => onChangeBreakpoint(bp.graph, bp.node, condition)} dismiss={() => setEditing('')}/>}
            </div>
          })}
        </div>}
    </div>}
  </section>
}
