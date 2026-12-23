import { useEffect, useMemo, useRef, type CSSProperties } from 'react'
import {
  Handle, Position, ReactFlowProvider, useReactFlow, useNodesInitialized,
  type Connection, type Edge, type Node, type NodeProps
} from '@xyflow/react'
import { ChevronRight, CornerDownRight, FileCode2, Workflow } from 'lucide-react'
import { NodeFrame, Tool } from './kit'
import { SourceNodeIcon, sourceVisual } from './SourceNodeAppearance'
import { FlowCanvas } from './FlowCanvas'
import { draftId } from './CallDraft'
import { arrange, type Call, type Patch, type SourceGraph, type SourceNode, type SourcePin } from './sourceModel'

const colors: Record<string, string> = {
  exec: '#dde3ee', float: '#66dec5', int: '#85c7fa', bool: '#fa88a2', str: '#e5ae7b'
}
const color = (type: string) => colors[type] || '#bfa2ff'
type Card = Node<{
  spec: SourceNode; connected: Set<string>; current: boolean; breakpoint: boolean; event?: Call; open: (id: string) => void
  external: (id: string) => void
  openDefinition?: (id: string) => void
}, 'source'>

function Pin({ pin, input, connected, value }: { pin: SourcePin; input?: boolean; connected: boolean; value?: unknown }) {
  const exec = pin.type === 'exec'
  return <div data-input={input && !exec ? pin.id : undefined} className={`pin ${input ? 'input' : 'output'} ${exec ? 'exec' : ''}`}
    style={{ '--pin': color(pin.type) } as CSSProperties} title={`${pin.label || pin.id}: ${pin.type}`}>
    <Handle id={pin.id} type={input ? 'target' : 'source'} position={input ? Position.Left : Position.Right}
      isConnectable={!exec && (!input || !!pin.sources?.length)} className={connected ? 'connected' : ''}/>
    <span>{pin.label}</span>
    {!exec && (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') &&
      <code title={String(value)}>{typeof value === 'number' ? +value.toFixed(3) : String(value)}</code>}
  </div>
}

function SourceCard({ data: { spec: n, connected, open, external, current, event,
  openDefinition, breakpoint }, selected }: NodeProps<Card>) {
  const values = event?.values as { inputs?: Record<string, unknown>; output?: unknown; taken?: boolean } | undefined
  const branch = n.kind === 'Branch' && typeof values?.taken === 'boolean' ? values.taken ? 'True' : 'False' : undefined
  return <NodeFrame className={`${selected ? 'picked' : ''} ${event ? 'executed' : ''} ${current ? 'current' : ''}`}
    accent={sourceVisual(n).accent} leading={breakpoint && <i className="break-marker" title="回放断点"/>} heading={<>
      <SourceNodeIcon node={n}/>
      <strong title={n.label}>{n.label}</strong><small>L{n.line}</small>
      <Tool title="跳转到源码" className="node-source nodrag nopan" disabled={!openDefinition}
        onDoubleClick={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); openDefinition?.(n.id) }}>
        <FileCode2/>
      </Tool>
    </>}>
    <div className="sockets">
      {Array.from({ length: Math.max(n.inputs.length, n.outputs.length) }, (_, i) => {
        const a = n.inputs[i], b = n.outputs[i]
        return <div key={i} className="port-row">
          {a && <Pin input pin={a} connected={connected.has(`i:${a.id}`)} value={values?.inputs?.[a.id]}/>}
          {b && <Pin pin={b} connected={connected.has(`o:${b.id}`)}
            value={n.kind === 'Entry' ? values?.inputs?.[b.id] : b.id === 'result' ? values?.output : undefined}/>}
        </div>
      })}
      {n.params.slice(0, 3).map(p => <div key={p.id} className="param-row" title={`${p.id} = ${p.value}`}>
        <span>{p.label}</span><code>{String(p.value)}{p.unit && ` ${p.unit}`}</code>
      </div>)}
      {n.params.length > 3 && <small className="more">+{n.params.length - 3}</small>}
      {(n.ref || n.externalRef || n.pythonGraph) && <button
        className={`go-sub nodrag nopan${n.pythonGraph ? ' graph-link' : ''}`}
        title={n.pythonGraph && `打开 Python 蓝图：${n.pythonGraph}`} onDoubleClick={e => e.stopPropagation()} onClick={e => {
        e.stopPropagation()
        if (n.ref) open(n.ref)
        else external(n.id)
      }}>{n.pythonGraph ? <Workflow size={13}/> : <CornerDownRight size={13}/>}
        <span>{n.pythonGraph ? '打开 Python 蓝图' : n.ref || n.externalRef}</span><ChevronRight size={13}/></button>}
    </div>
    {event && <span className={`call-badge ${event.error || event.status === 'FAILURE' ? 'warn' : ''}`}>
      {event.error || event.status || branch || '已调用'}
    </span>}
  </NodeFrame>
}
const types = { source: SourceCard }
const fit = { padding: .12, maxZoom: 1.05 }
type Props = {
  drop?: ReturnType<typeof import('./graphEditing').useGraphEditing>['canvas']
  highlight?: { id: string; valid: boolean; port?: string }
  breakpoints: string[]
  graph: SourceGraph; selected: string; focus?: { id: string }; current?: Call; visited: Call[]
  pick: (id: string) => void; open: (id: string) => void; patch: Patch; locked: boolean
  external: (id: string) => void
  openDefinition?: (id: string) => void
}
function Workspace({ graph, selected, focus, current, visited, pick, open, external, openDefinition,
  patch, locked, breakpoints, drop, highlight }: Props) {
  const flow = useReactFlow<Card>()
  const ready = useNodesInitialized()
  const canvas = useRef<HTMLDivElement>(null)
  const scene = useMemo(() => {
    const points = arrange(graph)
    const specs = new Map(graph.nodes.map(n => [n.id, n]))
    const connected = new Map(graph.nodes.map(n => [n.id, new Set<string>()]))
    const edges = graph.links.map<Edge>(([a, p, b, q], i) => {
      connected.get(a)?.add(`o:${p}`)
      connected.get(b)?.add(`i:${q}`)
      const type = specs.get(a)?.outputs.find(s => s.id === p)?.type ?? 'exec'
      return { id: `edge-${i}`, source: a, sourceHandle: p, target: b, targetHandle: q,
        style: { stroke: color(type), strokeWidth: type === 'exec' ? 2.8 : 2, opacity: type === 'exec' ? .63 : .86 } }
    })
    return { points, specs, connected, edges }
  }, [graph])
  const calls = new Map(visited.filter(e => !e.unmatched && e.graph === graph.id).map(e => [e.node, e]))
  const edges = scene.edges.map(edge => {
    const prior = calls.get(edge.source)
    if (!prior || !calls.has(edge.target)) return edge
    const taken = (prior.values as { taken?: unknown } | undefined)?.taken
    if (scene.specs.get(edge.source)?.kind === 'Branch' && typeof taken === 'boolean' &&
        edge.sourceHandle !== String(taken)) return edge
    return { ...edge, className: 'runtime-path', style: { ...edge.style, stroke: '#a4efd5', opacity: 1 } }
  })
  function center(id: string, atStart = false) {
    const node = flow.getNode(id)
    if (!node) return
    const zoom = atStart ? .85 : Math.max(.78, flow.getZoom())
    const width = node.measured?.width ?? 212
    const offset = atStart ? Math.max(0, ((canvas.current?.clientWidth ?? 0) / zoom - width) / 2 - 32) : 0
    void flow.setCenter(node.position.x + width / 2 + offset, node.position.y + (node.measured?.height ?? 100) / 2,
      { zoom, duration: 150 })
  }
  useEffect(() => {
    if (!ready || !canvas.current) return
    let raf = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        const view = canvas.current
        if (!view) return
        if (focus?.id && flow.getNode(focus.id)) return center(focus.id, focus.id === 'entry' && !selected)
        // A full overview of a large policy makes even its first branch unreadable.
        if (flow.getNode('entry')?.data.spec.kind === 'Entry') {
          const bounds = flow.getNodesBounds(flow.getNodes())
          if (bounds.width > view.clientWidth || bounds.height > view.clientHeight) return center('entry', true)
        }
        void flow.fitView(fit)
      })
    })
    observer.observe(canvas.current)
    return () => { cancelAnimationFrame(raf); observer.disconnect() }
  }, [ready, focus, flow, selected])
  const valid = (c: Connection | Edge) => !locked && (!scene.specs.has(draftId) || c.target === draftId || c.source === draftId) && !!scene.specs.get(c.target)?.inputs
    .find(p => p.id === c.targetHandle)?.sources?.some(([a, b]) => a === c.source && b === c.sourceHandle)
  return <FlowCanvas<Card, Edge> canvas={canvas} drop={drop} edges={edges} nodeTypes={types}
    nodes={graph.nodes.map<Card>(spec => ({
      id: spec.id, type: 'source', position: scene.points.get(spec.id)!,
      className: spec.id === draftId ? 'draft-call' : highlight?.id === spec.id ? highlight.valid ? 'drop-target' : 'drop-invalid' : undefined,
      data: { spec, breakpoint: breakpoints.includes(spec.id), connected: scene.connected.get(spec.id)!, open, external,
        openDefinition, event: calls.get(spec.id),
        current: !current?.unmatched && current?.graph === graph.id && current.node === spec.id }
    }))}
    selected={selected} select={pick} canConnect={valid}
    connect={c => patch({ op: 'connect', graph: graph.id, node: c.target, port: c.targetHandle,
      source: c.source, output: c.sourceHandle })}
    openNode={n => {
      if (n.data.spec.ref) open(n.data.spec.ref)
      else if (n.data.spec.externalRef || n.data.spec.pythonGraph) external(n.id)
      else openDefinition?.(n.id)
    }}
    fit={fit} minZoom={.06} background={{ gap: 20, size: 1.5, color: '#44474f' }}
    minimap={{ nodeColor: n => sourceVisual(n.data.spec).accent,
      maskColor: '#17191b99', style: { width: 124, height: 80, background: '#222429' } }}
    initialMap={innerWidth >= 1020} mapTitle="缩略图"
    locate={center}/>
}
export function SourceCanvas(props: Props) {
  return <ReactFlowProvider><Workspace {...props}/></ReactFlowProvider>
}
