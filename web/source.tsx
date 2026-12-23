import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  Activity, AlertTriangle, CircleCheck, CircleDot, CodeXml, FileClock, FileCode2, FlaskConical, SlidersHorizontal,
  FilePlus2, Gauge, GripVertical, Plus, Radio, Redo2, RefreshCw, Save, Search, Square, Target, Trash2, Undo2, X
} from 'lucide-react'
import './source.css'
import { useGraphEditing } from './graphEditing'
import { CallDraft, draftId, newDraft, preview, wire, type Draft } from './CallDraft'
import { freezeSourceScenario } from '../lab/source_trace.cjs'
import { Experiment } from './Experiment'
import { AssetPanels, ProjectAssets, usePanels } from './Workbench'
import { WorldDebugger } from './WorldDebugger'
import { request, subscribe } from './host'
import { accents, Icon, LibraryGroup, Selector, Tool } from './kit'
import { SourceCanvas } from './SourceCanvas'
import { SourceInspector } from './SourceInspector'
import { SourceNodeIcon, sourceProvider, sourceProviders, sourceType, sourceTypes, sourceVisual } from './SourceNodeAppearance'
import { SourceTrace, type SourceTraceBreakpoint } from './SourceTrace'
import { SourceRuntime, type RuntimeRequest } from './SourceRuntime'
import { isNativeSource, type Patch, type Projection, type Recording, type Scalar, type SourceNode } from './sourceModel'
import { engaged, type RuntimeInfo, type RuntimeState,
  type SpectatorState, type TargetId } from './runtimeModel'

const modeLabel = { python: 'Python', xml: 'BehaviorTree.CPP', booster: 'Booster 3v3' }
type StreamKind = 'follow' | 'runtime' | 'playtest'
type PlaytestState = { id: number; phase: 'waiting' | 'following' | 'error' | 'stopped'; player?: string; error?: string }
type PlaytestHit = { sourceHash: string; frame: Recording['frames'][number]; step: number; pauseError?: string
  clock?: { paused: boolean; sim_time_s: number } }
export function SourceAsset() {
  const [properties, setProperties] = useState(false)
  const [compiled, setCompiled] = useState('')
  const [breakpoints, setBreakpoints] = useState<SourceTraceBreakpoint[]>([])
  const [project, setProject] = useState<Projection>()
  const [stale, setStale] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const { right, setLeft, setRight } = usePanels()
  const [query, setQuery] = useState('')
  const [typeFilter, setTypeFilter] = useState('')
  const [providerFilter, setProviderFilter] = useState('')
  const [tab, setTab] = useState('')
  const [selected, setSelected] = useState('')
  const [definition, setDefinition] = useState('')
  const [pendingDraft, setDraft] = useState<Draft>()
  const [focus, setFocus] = useState<{ id: string }>()
  const [trace, setTrace] = useState<Recording>()
  const [experiment, setExperiment] = useState<{ snapshot?: ReturnType<typeof freezeSourceScenario> }>()
  const [player, setPlayer] = useState('')
  const [cursor, setCursor] = useState(0)
  const [step, setStep] = useState(-1)
  const [stream, setStream] = useState<StreamKind>()
  const [frozen, setFrozen] = useState(false)
  const [runtimeTape, setRuntimeTape] = useState(false)
  const [playtest, setPlaytest] = useState<PlaytestState>()
  const [playtestHit, setPlaytestHit] = useState<PlaytestHit>()
  const [runtimeInfo, setRuntimeInfo] = useState<RuntimeInfo>()
  const [runtimeInfoError, setRuntimeInfoError] = useState('')
  const [runtime, setRuntime] = useState<RuntimeState>()
  const [spectator, setSpectator] = useState<SpectatorState>()
  const [runtimePending, setRuntimePending] = useState<RuntimeRequest | ''>('')
  const [target, setTarget] = useState<TargetId>('offline')
  const [attached, setAttached] = useState(false)
  const streamOwner = useRef<{ kind: StreamKind } | undefined>(undefined)
  const playtestState = useRef<PlaytestState | undefined>(undefined)
  const latestTrace = useRef<Recording | undefined>(undefined)
  const freezeRef = useRef(false)
  const targetTouched = useRef(false)
  const runtimeEvent = useRef(0)
  const runtimeJob = useRef<{ method: RuntimeRequest; observed: boolean; replied: boolean } | undefined>(undefined)
  const actionJob = useRef('')
  const token = useRef('')
  const graph = project?.graphs.find(g => g.id === tab) ?? project?.graphs.find(g => g.id === project.entry)
  const draft = pendingDraft && pendingDraft.graph === graph ? pendingDraft : undefined
  const canvasGraph = useMemo(() => draft ? preview(draft) : graph, [draft, graph])
  const catalog = (project?.catalog ?? []).filter(n => graph || sourceProvider(n) !== 'standard' || !n.shared)
  const runtimeEngaged = engaged(runtime)
  const live = !!stream && !frozen
  const active = right ?? (innerWidth >= 780 || (!graph && catalog.length > 0))
  const spec = catalog.find(n => n.id === definition) ?? (!graph && active ? catalog[0] : undefined)
  const selectedNode = graph?.nodes.find(n => n.id === selected)
  const node = spec ?? selectedNode
  const tape = trace?.hash === project?.hash && !stale ? trace : undefined
  const frames = useMemo(() => {
    const all = tape?.frames ?? []
    return player ? all.filter(f => f.player === player) : all
  }, [tape, player])
  const index = live ? frames.length - 1 : Math.min(cursor, frames.length - 1)
  const frame = frames[index]
  const selectedCall = frame?.events[step]
  const visible = frame?.events.slice(0, step < 0 ? undefined : step + 1) ?? []
  const current = selectedCall ?? (runtimeTape ? [...visible].reverse().find(e => !e.unmatched && e.graph === graph?.id) : undefined)
  const locked = stale || !!busy || runtimeEngaged || !!runtimePending
  const stamp = { version: project?.version, hash: project?.hash }
  useEffect(() => {
    if (!stale && project) {
      if (!draft) void request('locate', { ...stamp, graph: graph?.id, node: spec ? '' : selected, definition: spec?.id }).catch(() => {})
    }
  }, [graph?.id, selected, spec, stale, project?.version])
  function loadTape(next: Recording) {
    if (next.hash !== token.current) { setError('源码已改变，请重新加载对应的执行记录'); return }
    setTrace(next)
    setRuntimeTape(false)
    setCursor(0)
    setStep(-1)
    setPlayer('')
    setError('')
  }
  function streamStart(kind: StreamKind) {
    const owner = { kind }
    streamOwner.current = owner
    latestTrace.current = undefined
    freezeRef.current = false
    setFrozen(false)
    return owner
  }
  function streamStop(kind?: StreamKind) {
    if (!streamOwner.current || (kind && streamOwner.current.kind !== kind)) return
    streamOwner.current = undefined
    setStream(undefined)
    if (!freezeRef.current) setCursor(Number.MAX_SAFE_INTEGER)
    freezeRef.current = false
    setFrozen(false)
  }
  function receiveTrace(next: Recording) {
    const kind = streamOwner.current?.kind
    if (!kind || next.hash !== token.current) return
    if (!latestTrace.current && kind !== 'playtest') setPlayer('')
    if (!latestTrace.current && kind === 'playtest') {
      const incoming = next.frames.at(-1)?.events[0]?.graph
      if (incoming) setTab(incoming)
    }
    latestTrace.current = next
    if (freezeRef.current) return
    setTrace(next)
    setRuntimeTape(kind === 'runtime' || kind === 'playtest')
    setStep(-1)
    setStream(kind)
  }
  function setRuntimeState(next: RuntimeState) {
    if (!next.phase) return
    setRuntime(next)
    if (engaged(next)) {
      if (next.phase === 'attached' || next.mode === 'attach') setAttached(true)
      if (!streamOwner.current) streamStart('runtime')
    } else {
      streamStop('runtime')
    }
  }
  async function readRuntimeInfo() {
    const revision = runtimeEvent.current
    try {
      const info = await request<RuntimeInfo>('runtimeInfo')
      if (!info) return
      setRuntimeInfo(info)
      setRuntimeInfoError('')
      if (info.state && !runtimeJob.current && revision === runtimeEvent.current) {
        if (!targetTouched.current) {
          const preferred = info.targets?.find(t => t.id === info.state?.target)
          if (preferred) setTarget(preferred.id)
        }
        setRuntimeState(info.state)
      }
    } catch (e) { setRuntimeInfoError((e as Error).message) }
  }
  useEffect(() => {
    const off = [
      subscribe<{project: Projection}>('source', ({ project: next }) => {
        if (token.current !== next.hash) {
          setCompiled('')
          setBreakpoints([])
          setTrace(undefined)
          latestTrace.current = undefined
          setStep(-1)
          token.current = next.hash
        }
        setProject(next)
        setStale(false)
        setError('')
      }),
      subscribe('sourceStale', () => setStale(true)),
      subscribe<{graph: string; focusNode?: string}>('sourceGraph', msg => {
        open(msg.graph)
        if (msg.focusNode) setFocus({ id: msg.focusNode })
      }),
      subscribe<{error: string}>('sourceError', msg => { setStale(true); setError(msg.error) }),
      subscribe<{dirty: boolean; version: string}>('sourceDirty', msg => {
        setProject(old => old?.version === msg.version && old ? { ...old, dirty: msg.dirty } : old)
      }),
      subscribe<RuntimeState>('runtimeState', next => {
        runtimeEvent.current++
        const job = runtimeJob.current
        if (job) {
          job.observed = true
          if (job.replied) runtimeJob.current = undefined
          setRuntimePending('')
        }
        setRuntimeState(next)
      }),
      subscribe<SpectatorState>('spectatorState', setSpectator),
      subscribe<{trace: Recording}>('trace', msg => { if (!streamOwner.current) loadTape(msg.trace) }),
      subscribe<{trace: Recording}>('traceLive', msg => receiveTrace(msg.trace)),
      subscribe<{error?: string}>('traceStopped', msg => {
        if (streamOwner.current?.kind === 'playtest') return
        streamStop()
        if (msg.error) setError(msg.error)
      }),
      subscribe<PlaytestState>('playtestState', next => {
        const previous = playtestState.current
        if (next.phase === 'stopped') {
          if (previous?.id !== next.id) return
          playtestState.current = undefined
          setPlaytest(undefined)
          setPlaytestHit(undefined)
          streamStop('playtest')
          return
        }
        playtestState.current = next
        setPlaytest(next)
        if (previous?.id !== next.id) {
          streamStart('playtest')
          setTrace(undefined)
          setStream('playtest')
        }
        if (previous?.id !== next.id || previous.player !== next.player) {
          setPlayer(next.player ?? '')
          setPlaytestHit(undefined)
          freezeRef.current = false
          setFrozen(false)
          setStep(-1)
          if (latestTrace.current && next.phase !== 'error') receiveTrace(latestTrace.current)
        }
        if (next.phase === 'error') {
          latestTrace.current = undefined
          setTrace(undefined)
          setPlaytestHit(undefined)
        }
      }),
      subscribe<{id: number; trace: Recording}>('playtestTrace', ({ id, trace: next }) => {
        if (playtestState.current?.id === id && playtestState.current.phase !== 'error') receiveTrace(next)
      }),
      subscribe<{id: number; hit: PlaytestHit}>('playtestHit', ({ id, hit }) => {
        if (playtestState.current?.id !== id || hit.sourceHash !== token.current) return
        const sample = hit.frame.events[hit.step], current = latestTrace.current
        if (!current || !sample || sample.unmatched) return
        const rows = current.frames.filter(frame => frame.player === hit.frame.player)
        let index = rows.findIndex(frame => frame.tick === hit.frame.tick)
        if (index < 0) index = rows.push(hit.frame) - 1
        else rows[index] = hit.frame
        setTrace({ ...current, frames: rows })
        setPlayer(hit.frame.player)
        freezeRef.current = true
        setFrozen(true)
        setCursor(index)
        setStep(hit.step)
        setTab(sample.graph)
        setDefinition('')
        setSelected(sample.node)
        setProperties(true)
        setFocus({ id: sample.node })
        setRight(true)
        setPlaytestHit(hit)
      })
    ]
    request('inspect').catch(e => setError(e.message))
    void readRuntimeInfo()
    return () => off.forEach(dispose => dispose())
  }, [])

  async function act(method: string, data?: unknown) {
    if (actionJob.current) return false
    if (['followTrace', 'loadTrace'].includes(method) && (runtimeJob.current || streamOwner.current)) return false
    const owner = method === 'followTrace' ? streamStart('follow') : undefined
    actionJob.current = method
    setBusy(method)
    setError('')
    try {
      const result = await request<Recording | boolean | string | null>(method, data)
      if (method === 'compile' && typeof result === 'string') setCompiled(result)
      if (method === 'loadTrace' && result && typeof result === 'object') loadTape(result)
      if (owner && streamOwner.current === owner) {
        if (result) {
          if (!latestTrace.current) { setTrace(undefined); setPlayer(''); setStep(-1) }
          setStream('follow')
        } else streamStop('follow')
      }
      return true
    } catch (e) {
      if (owner && streamOwner.current === owner) streamStop('follow')
      setError((e as Error).message)
      return false
    } finally { actionJob.current = ''; setBusy('') }
  }
  async function runRuntime(method: RuntimeRequest, override?: {target: TargetId; inputs: Record<string, Scalar>}) {
    if (method === 'runtimeStop' ? runtimeJob.current?.method === 'runtimeStop'
      : (runtimeJob.current || streamOwner.current || actionJob.current || locked || !graph)) return
    const owner = method !== 'runtimeStop' ? streamStart('runtime') : undefined
    if (owner) setAttached(method === 'runtimeAttach')
    const job = { method, observed: false, replied: false }
    runtimeJob.current = job
    setRuntimePending(method)
    setError('')
    try {
      if (override) setTarget(override.target)
      await request(method, method === 'runtimeStop' ? undefined : { ...stamp, graph: graph!.id, target, ...override })
      job.replied = true
      if (runtimeJob.current === job && job.observed) runtimeJob.current = undefined
    } catch (e) {
      if (runtimeJob.current === job) {
        if (owner && streamOwner.current === owner && !job.observed) streamStop('runtime')
        setError((e as Error).message)
        runtimeJob.current = undefined
        setRuntimePending('')
      }
    }
  }
  function freeze(next: boolean) {
    freezeRef.current = next
    setFrozen(next)
    if (next) setCursor(index)
    else {
      setPlaytestHit(undefined)
      if (latestTrace.current) receiveTrace(latestTrace.current)
    }
  }
  function filterPlayer(id: string) {
    setPlayer(id)
    setStep(-1)
    if (!live) setCursor(0)
    const session = playtestState.current
    if (session && session.player !== id) void request('playtestSeat', { id: session.id, player: id }).catch(() => {})
  }
  const patch: Patch = edit => {
    if (locked) return
    void act('patch', { ...stamp, edit }).then(ok => {
      if (!ok) return
      if (edit.op === 'move') {
        const path = String(edit.node).split('.')
        const moved = Number(path.pop()) + (edit.direction === 'up' ? -1 : 1)
        setSelected([...path, moved].join('.'))
      }
      if (['insert','delete','branch','branch-delete','place','branch-condition','literal'].includes(String(edit.op))) pick('')
      if (edit.op === 'graph_add' || edit.op === 'graph_signature') open(String(edit.name))
      if (edit.op === 'graph_delete') open('')
      if (edit.op === 'place') setDraft(undefined)
      if (edit.op === 'replace') setDefinition('')
    })
  }
  function startDraft(id: string, site?: string, port?: string) {
    const fn = catalog.find(n => n.id === id)
    const next = graph && fn && newDraft(graph, fn, site, port)
    if (!next) return setError('没有可用的调用位置')
    setDraft(next)
    pick(draftId, true)
  }
  function cancelDraft() { setDraft(undefined); pick('') }
  const entryNode = project?.mode === 'python' && graph?.nodes.find(n => n.kind === 'Entry')
  const editing = useGraphEditing(project?.mode === 'python' ? graph : undefined, catalog, locked || !!draft, patch, setError, startDraft)
  useEffect(() => {
    function remove(event: KeyboardEvent) {
      if (locked || experiment || spec || !graph || event.defaultPrevented || event.repeat || event.isComposing ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          !['Delete', 'Backspace'].includes(event.key) || !(event.target instanceof HTMLElement) ||
          event.target.isContentEditable || event.target.closest('input,textarea,select,button,[role=dialog]')) return
      if (!draft && !selectedNode?.deletable) return
      event.preventDefault()
      if (draft) cancelDraft()
      else patch({ op: 'delete', graph: graph.id, node: selected })
    }
    window.addEventListener('keydown', remove)
    return () => window.removeEventListener('keydown', remove)
  })
  function pick(id: string, locate = false) {
    setProperties(!!id)
    setDefinition('')
    setSelected(id)
    setStep(-1)
    if (id) setRight(true)
    else if (innerWidth < 780) setRight(false)
    setFocus(locate && id ? { id } : undefined)
    if (innerWidth < 1020) setLeft(false)
  }
  function open(id: string) { setTab(id); pick('') }
  const canOpenDefinition = !stale && !busy
  function openDefinition(id: string, definition = false) {
    if (!canOpenDefinition) return
    void act('openDefinition', definition ? { ...stamp, definition: id } : { ...stamp, graph: graph?.id, node: id })
  }
  function openExternal(id: string) {
    if (stale) return
    const node = graph?.nodes.find(node => node.id === id)
    if (node?.pythonGraph || node?.externalRef)
      void act(node.pythonGraph ? 'openPythonGraph' : 'openSubtree',
        { ...stamp, graph: graph?.id, node: id, linksVersion: project?.graphLinksVersion })
  }
  function seek(i: number, position = -1) {
    if (live) freeze(true)
    setCursor(i)
    setStep(position)
    const call = frames[i]?.events[position]
    setDefinition('')
    setSelected(call?.node || '')
    if (call) {
      setProperties(true)
      if (!call.unmatched) { setTab(call.graph); setFocus({ id: call.node }) }
      setRight(true)
      if (innerWidth < 1020) setLeft(false)
    } else if (innerWidth < 780) setRight(false)
  }
  const diagnostics = project?.diagnostics || []
  const searchTerms = query.trim().toLowerCase().split(/\s+/)
  const filtered = (catalog.length ? catalog : graph?.nodes ?? []).filter(n => {
    const type = sourceType(n), provider = sourceProvider(n)
    if ((typeFilter && type !== typeFilter) || (providerFilter && provider !== providerFilter)) return false
    const text = [
      n.label, n.id, n.function, n.category, n.detail, n.binding, n.kind,
      type, sourceTypes[type].label, sourceVisual(n).label, provider, sourceProviders[provider],
      isNativeSource(n) ? 'C++' : '', n.shared ? `未导入 shared ${provider === 'project' ? '项目共享' : ''}` : '',
    ].join(' ').toLowerCase()
    return searchTerms.every(term => text.includes(term))
  })
  const manualFollow = stream === 'follow'
  const showRuntime = !!project
  const starterPolicy = project?.name === 'strategy.py' && graph?.id === 'select_play' ? graph : undefined
  const shotRange = starterPolicy?.nodes.find(item => item.function === 'within_shooting_range')
  const shotSpeed = starterPolicy?.nodes.find(item => item.function === 'shot')
  const groups = new Map<string, SourceNode[]>()
  for (const item of filtered) {
    const name = item.category || (item.provider === 'builtin' ? 'Flow' : item.kind)
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name)!.push(item)
  }
  const debug = !!graph && !properties && !draft
  const scorers = useMemo(() => project?.graphs.flatMap(g => g.nodes.filter(n => n.role === 'scorer')
    .map(n => ({ graph: g.id, node: n.id, label: n.label }))), [project])
  const isBreak = (g: string, id: string) => breakpoints.some(b => b.graph === g && b.node === id)
  function removeBreak(g: string, id: string) {
    setBreakpoints(prev => prev.filter(b => b.graph !== g || b.node !== id))
  }
  function toggleBreak(n: SourceNode) {
    if (!graph) return
    if (isBreak(graph.id, n.id)) removeBreak(graph.id, n.id)
    else setBreakpoints(prev => [...prev, { graph: graph.id, node: n.id, label: n.label }])
  }
  return <AssetPanels className={`source ${showRuntime ? 'with-runtime' : ''}`}
    showInspector={active} onToggleInspector={() => setDefinition('')}
    busy={stale || !!busy} tools={
      <div className="source-tools">
        <div className="file-tools">
          <Tool title="保存源码" disabled={locked || !project?.dirty} onClick={() => act('save', stamp)}>
            <Save/>{project?.dirty && <i className="dirty"/>}
          </Tool>
          <Tool title="查看源码" onClick={() => act('reveal', !stale && node ? { ...stamp, line: node.line } : {})}><CodeXml/></Tool>
          <Tool title="重新读取源码" disabled={!!busy} onClick={() => {
            void act('inspect'); void readRuntimeInfo()
          }}><RefreshCw/></Tool>
          {project?.mode !== 'booster' && <>
            <i className="divider"/>
            <Tool title="撤销" disabled={!!busy || runtimeEngaged || !!runtimePending} onClick={() => act('undo')}><Undo2/></Tool>
            <Tool title="重做" disabled={!!busy || runtimeEngaged || !!runtimePending} onClick={() => act('redo')}><Redo2/></Tool>
          </>}
        </div>
        <div className="spacer"/>
        {project && <span className="source-file" title={project.name}>{project.name}</span>}
        <Tool title="打开执行轨迹" className="compile" disabled={locked || !graph || !!stream} onClick={() => act('loadTrace')}>
          <FileClock/><span>回放</span>
        </Tool>
        <Tool title={manualFollow ? '停止跟随' : '跟随执行轨迹'} aria-pressed={manualFollow}
          disabled={!!busy || runtimeEngaged || !!runtimePending || (!manualFollow && (stale || !graph || !!playtest))}
          onClick={() => act(manualFollow ? 'stopTrace' : 'followTrace')}>{manualFollow ? <Square/> : <Radio/>}</Tool>
        <Tool title="实验工作台" onClick={() => setExperiment({})}><FlaskConical/></Tool>
      </div>
    } runtime={showRuntime && !draft && <>
      <Tool title={project.mode === 'python' ? '编译' : '校验'} className="compile" disabled={locked || !graph}
        onClick={() => { setCompiled(''); void act('compile', stamp) }}>
        <CircleCheck/><span>{busy === 'compile' ? '处理中' : project.mode === 'python' ? '编译' : '校验'}</span>
      </Tool>
      <SourceRuntime targets={runtimeInfo?.targets} state={runtime} selected={target}
        select={id => { targetTouched.current = true; setTarget(id) }}
        blocked={locked || !graph || !!stream} pending={runtimePending} attached={attached} run={runRuntime}/>
    </>} sidebar={<>
      <ProjectAssets create={<Tool title="新建 Python 蓝图" disabled={!!busy || runtimeEngaged || !!runtimePending}
        onClick={() => void act('createGraph')}><FilePlus2/></Tool>}>
        {project?.graphs.map(g => <button key={g.id} className={`asset ${g === graph ? 'selected' : ''}`}
          style={{ '--accent': accents[g.kind] } as CSSProperties} onClick={() => open(g.id)}>
          <Icon id={g.kind}/><span>{g.id}</span>
        </button>)}
      </ProjectAssets>
      <div className="section-head lib-title">{catalog.length ? '节点库' : '节点索引'}<small>{filtered.length}</small></div>
      <label className="search"><Search size={14}/><input aria-label="搜索节点" placeholder="搜索节点" value={query}
        onChange={e => setQuery(e.target.value)}/></label>
      <div className="source-library-filters">
        <Selector title="节点来源" value={providerFilter}
          options={[['', '全部来源'], ...Object.entries(sourceProviders)]} onChange={setProviderFilter}/>
        <Selector title="节点类型" value={typeFilter}
          options={[['', '全部类型'], ...Object.entries(sourceTypes).map(([id, visual]): [string, string] => [id, visual.label])]}
          onChange={setTypeFilter}/>
      </div>
      <div className="library-list">
        {!filtered.length && <p role="status">{query.trim() || typeFilter || providerFilter ? '无匹配节点' : '暂无节点'}</p>}
        {[...groups].map(([name, nodes]) =>
          <LibraryGroup key={name} name={name} count={nodes.length} forced={!!(query || typeFilter || providerFilter)}>
            {nodes.map(n => <div className={`source-library-row${node === n ? ' selected' : ''}`}
              data-provider={sourceProvider(n)} data-type={sourceType(n)} key={n.id}>
              <button className="asset" disabled={!!draft} {...editing.library(n.id)} title={[n.id, sourceVisual(n).label, n.binding].filter(Boolean).join(' · ')} onClick={() => {
                if (!catalog.length) return pick(n.id, true)
                setProperties(true)
                setDefinition(n.id)
                setStep(-1)
                setRight(true)
                if (innerWidth < 1020) setLeft(false)
              }}>
                {editing.draggable(n.id) && <GripVertical className="drag-grip" aria-hidden="true"/>}
                <SourceNodeIcon node={n}/><span>{n.label}</span>
                <small>{n.shared ? sourceProvider(n) === 'standard' ? '未导入' : '共享' : isNativeSource(n) ? 'C++' : `L${n.line}`}</small>
              </button>
              <Tool title="跳转到源码" disabled={!canOpenDefinition} onClick={() => openDefinition(n.id, !!catalog.length)}>
                <FileCode2/>
              </Tool>
            </div>)}
          </LibraryGroup>)}
      </div>
    </>} graphTools={<>
        {graph && <>
          <Icon id={graph.kind}/>
          <Selector title="蓝图" value={graph.id} options={project!.graphs.map(g => [g.id, g.id])} onChange={open}/>
          {entryNode && <Tool title="图签名与子图" disabled={!!draft}
            onClick={() => pick(entryNode.id, true)}><SlidersHorizontal/></Tool>}
          <Selector title="定位源码节点" value={selected && !spec && node ? selected : ''}
            options={[['', `节点 · ${graph.nodes.length}`], ...graph.nodes.map((n): [string, string] => [n.id, `${n.label} · L${n.line}`])]}
            onChange={id => pick(id, true)}/>
          {shotRange && <Tool title="定位射门距离参数" className="compile" disabled={!!draft || stale}
            onClick={() => pick(shotRange.id, true)}><Target/><span>射门距离</span></Tool>}
          {shotSpeed && <Tool title="定位射门球速参数" className="compile" disabled={!!draft || stale}
            onClick={() => pick(shotSpeed.id, true)}><Gauge/><span>射门球速</span></Tool>}
          {playtest && current && !current.unmatched && <Tool title="定位本帧执行节点" className="compile" disabled={!!draft || stale}
            onClick={() => {
              setTab(current.graph)
              setDefinition('')
              setSelected(current.node)
              setFocus({ id: current.node })
              setProperties(true)
              setRight(true)
            }}><Activity/><span>本帧节点</span></Tool>}
        </>}
        <div className="spacer"/>
        {spec && graph?.nodes.some(n => n.placement?.targets.includes(spec.id)) &&
          <Tool title={`放置草稿 ${spec.label}`} disabled={locked || !!draft} onClick={() => startDraft(spec.id)}><FilePlus2/></Tool>}
        {spec && editing.append?.includes(spec.id) && <Tool title={`在返回前插入 ${spec.label}`}
          disabled={locked} onClick={() => editing.insert(spec.id)}><Plus/></Tool>}
        {!spec && selectedNode?.deletable && graph && <Tool title="删除节点并接回首个输入" disabled={locked}
          onClick={() => patch({ op: 'delete', graph: graph.id, node: selectedNode.id })}><Trash2/></Tool>}
        {graph && <span className="total">{graph.nodes.length} 节点 · {graph.links.length} 连线</span>}
    </>} children={<>
      {showRuntime && runtimeInfoError && !error && <div className="source-error" role="alert">
        <AlertTriangle size={15}/><span>{runtimeInfoError}</span><button onClick={readRuntimeInfo}>重试</button>
      </div>}
      {error && <div className="source-error" role="alert"><AlertTriangle size={15}/><span>{error}</span>
        {!stale && <Tool title="关闭提示" onClick={() => setError('')}><X/></Tool>}
      </div>}
      {playtest?.error && <div className="source-error" role="alert"><AlertTriangle size={15}/><span>{playtest.error}</span></div>}
      {playtestHit && <div className="source-error" role={playtestHit.pauseError ? 'alert' : 'status'}>
        <CircleDot size={15}/><span>{playtestHit.clock?.paused ? '断点暂停已确认' : '命中比赛断点'} · {playtestHit.frame.player} · Tick {playtestHit.frame.tick}
          {playtestHit.clock?.paused && Number.isFinite(playtestHit.clock.sim_time_s) &&
            ` · 暂停时仿真 ${playtestHit.clock.sim_time_s.toFixed(2)} s`}
          {playtestHit.pauseError && ` · ${playtestHit.pauseError}`}</span>
      </div>}
      {runtime?.phase === 'error' && runtime.detail && !runtimePending && !error && <div className="source-error" role="alert">
        <AlertTriangle size={15}/><span>{runtime.detail}</span>
      </div>}
      {!!diagnostics.length && <details className="diagnostics" open={!graph}>
        <summary>源码诊断 · {diagnostics.length}</summary>
        {diagnostics.map((d, i) => <div key={i}>{d}</div>)}
      </details>}
      {canvasGraph ? <SourceCanvas key={JSON.stringify([canvasGraph.id, canvasGraph.nodes.map(n => n.id)])}
        graph={canvasGraph} selected={selected} focus={focus} drop={editing.canvas} highlight={editing.highlight}
        breakpoints={breakpoints.filter(b => b.graph === canvasGraph.id).map(b => b.node)}
        external={openExternal} openDefinition={canOpenDefinition && !draft ? openDefinition : undefined}
        visited={visible} current={current} pick={id => pick(draft ? draftId : id, !!id)} open={open}
        patch={draft ? edit => setDraft(wire(draft, edit)) : patch} locked={locked}/>
        : catalog.length ? <div className="definitions">
          {catalog.map(n => <button className="definition" key={n.id} aria-pressed={spec === n}
            style={{ '--accent': sourceVisual(n).accent } as CSSProperties}
            onClick={() => { setDefinition(n.id); setRight(true) }}>
            <span className="block-title"><SourceNodeIcon node={n}/><strong>{n.label}</strong><small>L{n.line}</small></span>
            {n.inputs.map(pin => {
              const p = n.params.find(param => param.id === pin.id)
              return <span className="row" key={pin.id}><span>{p?.label ?? pin.label}</span>
                <code>{p?.value !== undefined ? `${String(p.value)} ${p.unit ?? ''}` : pin.type}</code></span>
            })}
            <span className="row result"><span>result</span><code>{n.outputs[0].type}</code></span>
          </button>)}
        </div> : <div className="empty">
          <FileCode2 size={32}/>
          {project ? '未检测到可用蓝图' : error ? '无法解析源码' : '正在解析源码…'}
        </div>}
      {tape && !frame && <div className="source-error">
        <span>当前记录窗口中没有 #{player} 的调用</span>
        <button onClick={() => filterPlayer('')}>全部球员</button>
      </div>}
      {graph && !tape && <div className="empty-track"><Activity size={14}/>时间轴
        {playtest?.phase === 'waiting' && <span role="status">等待比赛中的首个策略决策</span>}
        <span>断点 · {breakpoints.length}</span>
        <Tool title="导入回放" disabled={locked || !!stream} onClick={() => act('loadTrace')}><FileClock/></Tool></div>}
      {tape && frame && <SourceTrace trace={tape} frames={frames} index={index} step={step} player={player}
        breakpoints={breakpoints} scorers={scorers} onRemoveBreakpoint={removeBreak}
        onExperiment={() => setExperiment({ snapshot: freezeSourceScenario(tape, frames, index) })}
        onLocateBreakpoint={(g, id) => { setTab(g); pick(id, true) }}
        onChangeBreakpoint={(g, id, condition) => setBreakpoints(prev => prev.map(b =>
          b.graph === g && b.node === id ? { ...b, condition } : b))}
        live={live} frozen={!!stream && frozen} filter={filterPlayer}
        seek={seek} onFreeze={stream ? () => freeze(!frozen) : undefined}
        close={runtimeEngaged || runtimePending || playtest ? undefined : () => {
          if (manualFollow) void act('stopTrace')
          setTrace(undefined)
          pick('')
        }}/>}
      {experiment && <Experiment snapshot={experiment.snapshot} close={() => setExperiment(undefined)}/>}
    </>} inspector={<>
      {draft && <CallDraft draft={draft} update={setDraft} cancel={cancelDraft} commit={patch} locked={locked}/>}
      {graph && !draft && <div className="tabs">
        <button className={debug ? 'active' : ''} onClick={() => setProperties(false)}><Activity/>调试器</button>
        <button className={!debug ? 'active' : ''} onClick={() => setProperties(true)}><SlidersHorizontal/>属性</button>
      </div>}
      {graph && project && <div className="world-panel" hidden={!debug}>
        <WorldDebugger key={JSON.stringify([project.hash, graph.id])} mode={project.mode} graph={graph}
          catalog={project.catalog} frame={frame} target={target} spectator={target === 'roboverse' ? spectator : undefined}
          blocked={locked || !!stream || !runtimeInfo?.targets?.some(t => t.id === 'offline' && t.launch)}
          runManual={inputs => runRuntime('runtimeStart', { target: 'offline', inputs })}/>
      </div>}
      {!debug && graph && selectedNode && !spec && (project?.mode !== 'python' ||
        ['Call', 'Entry', 'Graph'].includes(selectedNode.kind)) && <button className="break-toggle"
        aria-pressed={isBreak(graph.id, selectedNode.id)} onClick={() => toggleBreak(selectedNode)}>
        <CircleDot/>{isBreak(graph.id, selectedNode.id) ? '移除回放断点' : '添加回放断点'}</button>}
      {project && !debug && !draft && <SourceInspector project={project} graph={graph} node={node} definition={!!spec}
        locked={locked} patch={patch} open={open} call={current} selectedNode={selectedNode}
        openDefinition={canOpenDefinition ? openDefinition : undefined}
        external={openExternal}
        reveal={(line, parameter) => act('reveal', { ...stamp, line, parameter })}/>}
      {!debug && frame?.result !== undefined && <details className="source-result">
        <summary>帧结果 · {frame.tick}</summary>
        <pre>{JSON.stringify(frame.result, null, 2)}</pre>
      </details>}
    </>} status={<>
      <span className={stale ? 'pending' : 'health'}><i className="dot"/>
        {stale ? (error ? '检查源码' : '待刷新') : busy === 'patch' ? '写入中' : project?.dirty ? '未保存' : '已同步'}
      </span>
      {project && <span>{modeLabel[project.mode]}</span>}
      {compiled && !stale && <span className="health">{compiled}</span>}
      {project?.mode === 'booster' && <button onClick={() => act('reveal', { ...stamp, line: 1, parameter: true })}>
        <FileCode2/>{project.target}</button>}
      <div className="spacer"/>
      {live && tape && <span className="health"><Activity size={13}/>实时跟随</span>}
      {stream && frozen && <span className="pending">视图已冻结</span>}
      {tape && <span>{tape.origin}</span>}
      <span>{project?.hash.slice(0, 10)}</span>
    </>}/>
}
