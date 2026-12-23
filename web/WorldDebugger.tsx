import { useState, type PointerEvent } from 'react'
import { Eye, Gauge, Play, RotateCcw, SlidersHorizontal } from 'lucide-react'
import { Fields, Tool } from './kit'
import { type SpectatorState } from './runtimeModel'
import { type Projection, type Recording, type Scalar, type SourceGraph, type SourceNode } from './sourceModel'
import './world-debugger.css'

type Values = Record<string, unknown>
type Inputs = Record<string, Scalar>
type Frame = Recording['frames'][number]
type Pair = readonly [number, number]
type Pose = { point: Pair; yaw?: number; label: string; id?: string; color?: string }
type Scene = {
  local?: boolean; ball?: Pair; ballSource?: string; target?: Pair; receiver?: Pair
  field?: Pair; robot?: Pose; peers?: Pose[]; arena?: boolean
}
type Field = { id: string; label: string; type: string; value?: Scalar; unit?: string
  min?: number; max?: number; step?: number; choices?: Scalar[] }
type Draft = Record<string, string | boolean>
type Score = { label: string; value: unknown; selected?: boolean }

const localBall = ['ball_x', 'ball_y'] as const
const fieldBall = ['ball_field_x', 'ball_field_y'] as const
const receiver = ['receiver_x', 'receiver_y'] as const
const targetPoint = ['target_x', 'target_y'] as const
const visibility = ['visible', 'known', 'detected']
const numeric = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const record = (value: unknown): Values | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Values : undefined
const point = (x: unknown, y: unknown): Pair | undefined => numeric(x) && numeric(y) ? [x, y] : undefined
const arrayPoint = (value: unknown) => Array.isArray(value) ? point(value[0], value[1]) : undefined
const positive = (n: unknown): n is number => numeric(n) && n > 0
const pairAt = (v: Values | undefined, [x, y]: readonly [string, string]) => point(v?.[x], v?.[y])
const angle = (v: unknown) => numeric(v) ? v : undefined
const format = (value: unknown) => value === undefined ? '未记录' : value === null ? 'null'
  : typeof value === 'object' ? JSON.stringify(value) : String(value)
const metres = (value: number) => `${value.toFixed(2)} m`
const drafted = (values: Draft, key: string) => Object.hasOwn(values, key) ? values[key] : undefined

function transformToField(ball: Pair, self: Pair, yaw: number): Pair {
  const c = Math.cos(yaw), s = Math.sin(yaw)
  return [self[0] + c * ball[0] - s * ball[1], self[1] + s * ball[0] + c * ball[1]]
}

function inputScene(values: Values | undefined, fieldCoords: boolean, localCoords: boolean): Scene | undefined {
  if (!values || (!fieldCoords && !localCoords)) return
  const ball = pairAt(values, fieldCoords ? fieldBall : localBall)
  const seen = !visibility.some(key => values[key] === false)
  const half = positive(values.goal_line_x) ? values.goal_line_x : positive(values.length) ? values.length / 2 : undefined
  return { local: !fieldCoords, ball, ballSource: seen ? undefined : '不可见',
    field: fieldCoords && half && positive(values.width) ? [half * 2, values.width] : undefined,
    receiver: fieldCoords ? pairAt(values, receiver) : undefined,
    target: fieldCoords ? pairAt(values, targetPoint) : undefined,
    robot: fieldCoords ? undefined : { point: [0, 0], yaw: 0, label: '机身' } }
}

function observedScene(observation: Values | undefined): Scene | undefined {
  if (!observation) return
  const self = record(observation.self), nativeBall = record(observation.ball)
  if (self && nativeBall && Array.isArray(observation.field)) {
    const own = point(self.x, self.y), yaw = angle(self.yaw)
    const local = nativeBall.valid === true ? point(nativeBall.x, nativeBall.y) : undefined
    const team = record(observation.team_ball)
    const world = local && own && yaw !== undefined ? transformToField(local, own, yaw) : undefined
    const teamBall = team?.valid === true ? point(team.x_field, team.y_field) : undefined
    const peers = Array.isArray(observation.teammates) ? observation.teammates.flatMap(value => {
      const peer = record(value), position = peer?.valid === true ? point(peer.x, peer.y) : undefined
      return position ? [{ point: position, yaw: angle(peer?.yaw), label: format(peer?.id) }] : []
    }) : undefined
    return { ball: world ?? teamBall, ballSource: world ? (nativeBall.visible === true ? '相机' : '记忆') : teamBall ? '队友' : '未知',
      robot: own ? { point: own, yaw, label: format(observation.player_id) } : undefined,
      field: arrayPoint(observation.field), peers }
  }
  // The Python Pilot record supplies a normalized pose and camera-relative ball.
  const own = point(observation.x, observation.y), yaw = angle(observation.heading)
  if (!own || yaw === undefined || typeof observation.source !== 'string') return
  const local = observation.source === 'camera' ? point(observation.bx, observation.by) : undefined
  return { ball: local ? transformToField(local, own, yaw) : undefined,
    ballSource: local ? '相机' : '未知', robot: { point: own, yaw, label: format(observation.player) } }
}

function Pitch({ scene, move }: { scene: Scene; move?: (value: Pair) => void }) {
  const [dragScale, setDragScale] = useState<number>()
  const [bx, by] = scene.field ?? [0, 0]
  const bounds = scene.field && bx > 0 && by > 0 ? scene.field : undefined
  const points = [scene.ball, scene.robot?.point, scene.receiver, scene.target, ...(scene.peers ?? []).map(p => p.point)]
  const maxX = Math.max(bounds ? bx / 2 : scene.local ? 4 : 5, ...points.flatMap(p => p ? [Math.abs(p[0])] : []))
  const maxY = Math.max(bounds ? by / 2 : scene.local ? 2 : 3, ...points.flatMap(p => p ? [Math.abs(p[1])] : []))
  const scale = dragScale ?? Math.min(132 / maxX, 65 / maxY)
  const locate = ([x, y]: Pair): Pair => [150 + x * scale, 79 - y * scale]
  const [left, top] = bounds ? locate([-bx / 2, by / 2]) : [14, 12]
  const [right, bottom] = bounds ? locate([bx / 2, -by / 2]) : [286, 146]
  const update = (event: PointerEvent<SVGSVGElement>) => {
    const svg = event.currentTarget, transform = svg.getScreenCTM()
    if (!move || !transform || !svg.hasPointerCapture(event.pointerId)) return
    const p = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse())
    const x = Math.max(11, Math.min(289, p.x)), y = Math.max(10, Math.min(148, p.y))
    move([+((x - 150) / scale).toFixed(2), +((79 - y) / scale).toFixed(2)])
  }
  const avatar = (pose: Pose, r: number, fill: string) => {
    const [x, y] = locate(pose.point)
    return <g key={pose.id ?? pose.label} transform={`translate(${x} ${y})`} fill={pose.color ?? fill}>
      <circle r={r} stroke="#eafbf4" strokeWidth="1.3"/>
      {pose.yaw !== undefined && <path d={`M${r + 2} -3l5 3-5 3z`} fill="#eafbf4"
        transform={`rotate(${-pose.yaw * 180 / Math.PI})`}/>}
      <text textAnchor="middle" y={3} fill="#fff">{pose.label}</text>
    </g>
  }
  const ball = scene.ball && locate(scene.ball)
  const receiverPos = scene.receiver && locate(scene.receiver)
  const targetPos = scene.target && locate(scene.target)
  return <svg viewBox="0 0 300 158" className={`pitch world-pitch${move ? ' editable' : ''}`}
    role="img" aria-label={scene.arena ? '仿真真值球场' : scene.local ? '机身坐标球场' : '场地坐标球场'}
    onPointerDown={event => {
      if (!move || event.button !== 0) return
      setDragScale(scale)
      event.currentTarget.setPointerCapture(event.pointerId)
      update(event)
    }} onPointerMove={update} onLostPointerCapture={() => setDragScale(undefined)}>
    <rect width="300" height="158" fill="#2f5147"/>
    {Array.from({ length: 5 }, (_, i) => <rect key={i} x={i * 60} width="30" height="158" fill="#54816b" opacity=".19"/>)}
    <g fill="none" stroke="#def7e9" opacity=".48" strokeWidth="1.15">
      <rect x={left} y={top} width={Math.max(0, right - left)} height={Math.max(0, bottom - top)}/>
      {!scene.local && <><path d={`M150 ${top}V${bottom}`}/><circle cx="150" cy="79" r={Math.min(20, Math.max(0, bx ? scale * bx * .13 : 20))}/></>}
      {scene.local && <path d="M150 131V22m-3 5 3-5 3 5M36 79H273m-5-3 5 3-5 3"/>}
    </g>
    {scene.peers?.map(p => avatar(p, 6, '#286560'))}
    {scene.robot && avatar(scene.robot, 9, '#2868bb')}
    {receiverPos && avatar({ point: scene.receiver!, label: '接' }, 8, '#4d7050')}
    {targetPos && <path transform={`translate(${targetPos.join(' ')})`} d="M-5 -5h10v10h-10z" fill="none" stroke="#c4f6b0" strokeWidth="1.6"/>}
    {ball && <g transform={`translate(${ball.join(' ')})`} opacity={scene.ballSource === '不可见' ? '.5' : 1}>
      <circle r="10" fill="#f3ac60" opacity=".3"/><circle r="5" fill="#ffb451" stroke="#fff8e8" strokeWidth="1.6"/>
    </g>}
    <text x="16" y="151" fill="#e5f8ec">{scene.arena ? '场地 +X →' : scene.local ? '机身 +X →' : '进攻 +X →'}</text>
  </svg>
}

function beginning(field: Field): Scalar {
  return field.value ?? field.choices?.[0] ??
    (field.type === 'bool' ? false : field.type === 'str' ? '' : Math.min(field.max ?? Infinity, Math.max(field.min ?? -Infinity, 0)))
}

function fromDraft(field: Field, draft: string | boolean | undefined): Scalar | undefined {
  if (draft === undefined) return beginning(field)
  if (field.choices?.length) return field.choices[Number(draft)]
  if (field.type === 'bool') return typeof draft === 'boolean' ? draft : undefined
  if (field.type === 'str') return String(draft)
  if (draft === '' || typeof draft === 'boolean') return
  const value = Number(draft)
  if (numeric(value) && (field.type !== 'int' || Number.isSafeInteger(value)) &&
      value >= (field.min ?? -Infinity) && value <= (field.max ?? Infinity)) return value
}

function editValue(field: Field, value: unknown): string | boolean | undefined {
  if (field.choices?.length) {
    const index = field.choices.indexOf(value as Scalar)
    return index >= 0 ? String(index) : undefined
  }
  if (field.type === 'bool' && typeof value === 'boolean') return value
  if (field.type === 'str' && typeof value === 'string' || numeric(value) && ['int', 'float'].includes(field.type))
    return String(value)
}

function ValueEditor({ field, draft, update }: { field: Field; draft?: string | boolean; update: (v: string | boolean) => void }) {
  const value = draft ?? editValue(field, beginning(field))
  if (field.choices?.length) return <label className="select"><select aria-label={field.label}
    value={String(value)} onChange={e => update(e.target.value)}>
    {field.choices.map((choice, i) => <option value={i} key={i}>{String(choice)}</option>)}
  </select></label>
  if (field.type === 'bool') return <input className="world-check" type="checkbox" aria-label={field.label}
    checked={value === true} onChange={e => update(e.target.checked)}/>
  return <input type={field.type === 'str' ? 'text' : 'number'} aria-label={field.label}
    value={String(value ?? '')} min={field.min} max={field.max}
    step={field.type === 'int' ? 1 : field.step ?? 'any'} aria-invalid={fromDraft(field, draft) === undefined || undefined}
    onChange={e => update(e.target.value)}/>
}

function scoreRows(info: Values | undefined): Score[] {
  if (!info) return []
  const positioning: Score[] = Array.isArray(info.scores) ? info.scores.map((value, i) =>
    ({ label: `站位 ${i + 1}`, value, selected: info.selected === i })) : []
  const receivers: Score[] = Array.isArray(info.receiver_evaluations)
    ? info.receiver_evaluations.flatMap((item, i) => {
      const evaluation = record(item)
      return Array.isArray(evaluation?.candidates) ? evaluation.candidates.flatMap(candidate => {
        const c = record(candidate)
        return c && Object.hasOwn(c, 'score') ? [{ label: `接球 #${format(c.id)} · ${i + 1}`,
          value: c.score, selected: evaluation.selected === c.id }] : []
      }) : []
    }) : []
  return [...positioning, ...receivers]
}

function Spectator({ state }: { state: SpectatorState }) {
  const frame = state.phase === 'live' ? state.frame : undefined
  const scene: Scene | undefined = frame && {
    arena: true, ball: arrayPoint(frame.ball?.position), peers: frame.seats.flatMap(seat => {
      const position = arrayPoint(seat.position)
      return position ? [{ point: position, yaw: seat.yaw, label: String(seat.player ?? '?'), id: seat.id,
        color: seat.id.startsWith('red_') ? '#b5464b' : seat.id.startsWith('blue_') ? '#2868bb' : '#286560' }] : []
    })
  }
  return <Fields title="仿真真值 · 实时">
    {scene && frame ? <>
      <Pitch scene={scene}/>
      <div className="world-debug-readings"><code>{frame.simTime.toFixed(2)} s</code>
        <span>{frame.seats.length} 台机器人</span></div>
    </> : <div className="world-debug-muted" role="status">
      {state.phase === 'error' ? state.detail : '正在连接'}
    </div>}
  </Fields>
}

export function WorldDebugger({ mode, graph, catalog, frame, target, spectator, blocked, runManual }: {
  mode: Projection['mode']; graph: SourceGraph; catalog?: SourceNode[]; frame?: Frame; target: string
  spectator?: SpectatorState; blocked: boolean; runManual: (value: Inputs) => void
}) {
  const [draft, setDraft] = useState<Draft>({})
  const [tab, setTab] = useState<'manual' | 'frame'>()
  const definition = catalog?.find(node => node.id === graph.id)
  const projectEntry = graph.nodes.find(n => n.id === 'entry' && n.kind === 'Entry')
  const canEdit = mode === 'python' && !!projectEntry
  const manual = canEdit && (tab ?? (frame && target !== 'offline' ? 'frame' : 'manual')) === 'manual'
  const entryPins = projectEntry?.outputs.filter(pin => pin.type !== 'exec')
  const fields: Field[] = (entryPins ?? []).flatMap(pin => {
    const type = /^(['"]?)(int|float|bool|str)\1$/.exec(pin.type)?.[2]
    return type ? [{ ...pin, ...definition?.params.find(p => p.id === pin.id), type }] : []
  })
  const supported = entryPins?.length === fields.length
  const valuePairs = fields.map(field => [field.id, fromDraft(field, drafted(draft, field.id))] as const)
  const effective = Object.fromEntries(valuePairs)
  const valid = supported && valuePairs.every(([, value]) => value !== undefined)
  const canRun = valid && !blocked
  const hasPair = (keys: readonly [string, string]) =>
    keys.every(key => fields.some(f => f.id === key && ['int', 'float'].includes(f.type)))
  const fieldCoords = hasPair(fieldBall) || hasPair(receiver)
  const localCoords = hasPair(localBall)
  const entry = frame?.events.find(event => event.graph === graph.id && event.node === 'entry' && !event.unmatched)
  const rootEntry = frame?.events.find(event => event.node === 'entry' && !event.unmatched)
  const entryValues = record(entry?.values)
  const recordedInputs = record(entryValues?.inputs)
  const envelope = record(frame?.result)
  const observation = record(envelope?.observation)
  const scene = manual ? inputScene(effective, fieldCoords, localCoords)
    : observedScene(observation) ?? inputScene(recordedInputs, fieldCoords, localCoords)
  const dragKeys = fieldCoords ? fieldBall : localBall
  const drag = manual && !blocked && hasPair(dragKeys) ? (value: Pair) => {
    const edits = dragKeys.flatMap((key, i) => {
      const field = fields.find(f => f.id === key)!
      const candidate = field.type === 'int' ? Math.round(value[i]) : value[i]
      const edit = editValue(field, Math.min(field.max ?? Infinity, Math.max(field.min ?? -Infinity, candidate)))
      return edit === undefined ? [] : [[key, edit] as const]
    })
    setDraft(prev => ({ ...prev, ...Object.fromEntries(edits) }))
  } : undefined
  const output = mode === 'python' && rootEntry && rootEntry !== entry
    ? entryValues?.output
    : observation && envelope && Object.hasOwn(envelope, 'output') ? envelope.output
      : mode === 'xml' && envelope && Object.hasOwn(envelope, 'selected_intent') ? envelope.selected_intent
        : frame?.result
  const nodeScores: Score[] = frame?.events.flatMap(event => {
    if (event.graph !== graph.id || event.unmatched || !graph.nodes.some(n => n.id === event.node && n.role === 'scorer')) return []
    const value = record(event.values)?.output
    return typeof value === 'number' ? [{ label: event.label, value }] : []
  }) ?? []
  const scores = [...(mode === 'xml' ? scoreRows(envelope) : []), ...nodeScores]

  function run() {
    if (!canRun) return
    runManual(Object.fromEntries(fields.flatMap(field => field.value !== undefined && !Object.hasOwn(draft, field.id)
      ? [] : [[field.id, effective[field.id] as Scalar]])))
  }
  function copyFrame() {
    if (!recordedInputs) return
    setDraft(Object.fromEntries(fields.flatMap(field => {
      const value = editValue(field, recordedInputs[field.id])
      return value === undefined ? [] : [[field.id, value]]
    })))
    setTab('manual')
  }

  return <div className="world-debugger">
    {spectator && spectator.phase !== 'idle' && <Spectator state={spectator}/>}
    {canEdit && <div className="world-debug-tabs" role="group" aria-label="调试输入来源">
      <button type="button" aria-pressed={manual} onClick={() => setTab('manual')}><SlidersHorizontal/>手动输入</button>
      <button type="button" aria-pressed={!manual} onClick={() => setTab('frame')}><Eye/>帧观察</button>
    </div>}
    {scene && <Fields title={scene.local ? '机身视野' : '场地观察'}>
      <Pitch key={String(scene.local)} scene={scene} move={drag}/>
      <div className="world-debug-readings">
        {scene.ball && <code>{metres(scene.ball[0])}, {metres(scene.ball[1])}</code>}
        {scene.ballSource && <span>{scene.ballSource}</span>}
      </div>
    </Fields>}
    {manual ? <Fields title="图入口" extra={<div className="world-debug-tools">
      <Tool title="重置手动输入" disabled={blocked || !Object.keys(draft).length} onClick={() => setDraft({})}><RotateCcw/></Tool>
      <Tool title="运行手动帧 · Offline" className="world-debug-run" disabled={!canRun} onClick={run}><Play/></Tool>
    </div>}>
      {supported ? <fieldset disabled={blocked}>
        {fields.map(field => <div key={field.id} className="world-debug-row">
          <span title={field.id}>{field.label}{field.unit && <small> · {field.unit}</small>}</span>
          <ValueEditor field={field} draft={drafted(draft, field.id)} update={value => setDraft(prev => ({ ...prev, [field.id]: value }))}/>
        </div>)}
        {!fields.length && <div className="world-debug-muted">无参数</div>}
      </fieldset> : <div className="world-debug-muted">入口包含不支持的参数类型</div>}
    </Fields> : <Fields title="帧观察" extra={frame ? <code>Tick {frame.tick}</code> : undefined}>
      {!frame ? <div className="world-debug-muted">等待运行或回放</div> : <>
        {observation && <div className="world-debug-row"><span>比赛状态</span><code>{format(observation.game_state ?? observation.phase)}</code></div>}
        {!!recordedInputs && Object.entries(recordedInputs).map(([id, value]) =>
          <div key={id} className="world-debug-row"><span>{id}</span><code title={format(value)}>{format(value)}</code></div>)}
        {canEdit && recordedInputs && <button type="button" className="world-debug-copy" disabled={blocked} onClick={copyFrame}>
          <SlidersHorizontal/>载入本帧的手动输入
        </button>}
        {observation && <details className="world-debug-data"><summary>原始观测</summary>
          <pre>{JSON.stringify(observation, null, 2)}</pre>
        </details>}
      </>}
    </Fields>}
    <Fields title="图输出" extra={frame ? <code>Tick {frame.tick}</code> : <Gauge size={14}/>}>
      {output === undefined ? <div className="world-debug-muted">未记录</div> :
        typeof output === 'object' && output !== null ? <pre className="world-debug-output">{JSON.stringify(output, null, 2)}</pre>
          : <code className="world-debug-value">{format(output)}</code>}
    </Fields>
    {!!scores.length && <Fields title="候选评分">
      {scores.map(({ label, value, selected }, i) => <div key={i} className="world-debug-row" data-selected={selected || undefined}>
        <span>{label}{selected && <small> · 已选</small>}</span><code>{value === null ? '无评分' : format(value)}</code>
      </div>)}
    </Fields>}
    {!!frame && (observation || output !== frame.result) && frame.result !== undefined &&
      <details className="world-debug-data world-debug-raw"><summary>原始帧结果</summary><pre>{JSON.stringify(frame.result, null, 2)}</pre></details>}
  </div>
}
