import { useEffect, useMemo, useRef, type CSSProperties } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Handle, Position, ReactFlowProvider, useNodesInitialized, useReactFlow, type Edge, type Node, type NodeProps
} from '@xyflow/react'
import { Check, FileCode2, RotateCcw, Trash2 } from 'lucide-react'
import { FlowCanvas } from './FlowCanvas'
import { accents, Fields, Icon, NodeFrame, Tool } from './kit'
import '@xyflow/react/dist/style.css'
import './style.css'
import './training-blueprint.css'

type TaskNode = {
  id: string; section: string; kind: string; params: Record<string, number>
  description?: string; removable?: boolean
}
type TaskGraph = { nodes: TaskNode[]; edges: { source: string; target: string }[] }
type Props = {
  graph: TaskGraph; graphId: string; selectedId?: string
  drafts: ReadonlyMap<string, ReadonlyMap<string, { raw: string; number: number }>>
  editable: boolean; pending?: boolean; canOpenSource: boolean
  onSelect: (id: string) => void; onChange: (param: string, raw: string) => void
  onRemove: () => void; onApply: () => void; onDiscard: () => void; onOpenSource: () => void
  title: (node: TaskNode) => string; sectionTitle: (section: string) => string
}

const laneSections = [['command', 'observation'], ['action'], ['rewards'], ['terminations'], ['algorithm']]
const symbols: Record<string, string> = {
  command: 'World', observation: 'Debug', action: 'Skills',
  rewards: 'Score', terminations: 'Match', algorithm: 'Policy',
}
const tint = (section: string) => accents[symbols[section]] ?? accents.Decision
const fit = { padding: .16, maxZoom: 1 }
const background = { gap: 20, size: 1.5, color: '#44474f' }
const edgeName = (a: string, b: string) => `${a}→${b}`
type Port = 'in-left' | 'in-right' | 'out-left' | 'out-right'
const cardPorts: Port[] = ['in-left', 'in-right', 'out-left', 'out-right']
type Card = Node<{
  spec: TaskNode; label: string; section: string; ports: Set<Port>; select: (id: string) => void
}, 'task'>

function TaskCard({ data: { spec, label, section, ports, select }, selected }: NodeProps<Card>) {
  const accent = tint(spec.section)
  return <NodeFrame accent={accent} className={selected ? 'picked' : undefined} heading={<>
      <Icon id={symbols[spec.section]} tint={accent}/><strong title={label}>{label}</strong>
    </>} data-node-id={spec.id} data-node-section={spec.section} role="button" aria-pressed={selected}
    aria-label={`${section} · ${label}`} tabIndex={0}
    onKeyDown={e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        e.stopPropagation()
        select(spec.id)
      }
    }}>
    <div className="sockets">
      <div className="param-row"><span>{section}</span>
        <code title={spec.kind}>{spec.params.weight === undefined ? spec.kind : `weight ${spec.params.weight}`}</code>
      </div>
    </div>
    {cardPorts.map(port => <Handle key={port} id={port} isConnectable={false} className="connected"
      position={port.endsWith('left') ? Position.Left : Position.Right}
      type={port.startsWith('in') ? 'target' : 'source'}
      style={{ '--pin': accent, top: port.startsWith('in') ? '45%' : '55%',
        visibility: ports.has(port) ? undefined : 'hidden' } as CSSProperties}/>)}
  </NodeFrame>
}
const nodeTypes = { task: TaskCard }
const minimap = {
  nodeColor: (node: Card) => tint(node.data.spec.section),
  maskColor: '#17191b99',
  style: { width: 124, height: 80, background: '#222429' },
}

function taskLayout(graph: TaskGraph) {
  const known = new Set(laneSections.flat())
  const lanes = [
    ...laneSections.map(sections => graph.nodes.filter(node => sections.includes(node.section))),
    graph.nodes.filter(node => !known.has(node.section)),
  ].filter(group => group.length)
  const positions = new Map<string, { x: number; y: number }>()
  for (const [col, group] of lanes.entries()) {
    group.forEach((node, row) => positions.set(node.id, { x: col * 248, y: (row - (group.length - 1) / 2) * 92 }))
  }
  const ports = new Map(graph.nodes.map(node => [node.id, new Set<Port>()]))
  const edges = graph.edges.flatMap<Edge>(({ source, target }) => {
    const a = positions.get(source), b = positions.get(target)
    if (!a || !b) return []
    const sourceHandle = a.x > b.x ? 'out-left' : 'out-right'
    const targetHandle = a.x >= b.x ? 'in-right' : 'in-left'
    ports.get(source)?.add(sourceHandle)
    ports.get(target)?.add(targetHandle)
    return [{ id: edgeName(source, target), source, target, sourceHandle, targetHandle,
      style: { stroke: '#899ca8', strokeWidth: 1.8, opacity: .72, strokeDasharray: a.x > b.x ? '5 5' : undefined } }]
  })
  return { positions, ports, edges }
}

function TaskCanvas({ graph, selectedId, onSelect, onOpenSource, canOpenSource, title, sectionTitle }: Props) {
  const canvas = useRef<HTMLDivElement>(null)
  const fitted = useRef(false)
  const ready = useNodesInitialized()
  const flow = useReactFlow<Card>()
  const layout = useMemo(() => taskLayout(graph), [graph])
  useEffect(() => {
    const element = canvas.current
    if (!element || !ready || fitted.current) return
    let frame = 0
    // A task can load while the persisted “训练与评估” view is still active.
    const observer = new ResizeObserver(() => {
      if (!element.clientWidth || !element.clientHeight) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(async () => {
        if (await flow.fitView(fit)) {
          fitted.current = true
          observer.disconnect()
        }
      })
    })
    observer.observe(element)
    return () => { cancelAnimationFrame(frame); observer.disconnect() }
  }, [flow, ready])
  return <FlowCanvas<Card, Edge> canvas={canvas} nodeTypes={nodeTypes}
    nodes={graph.nodes.map(spec => ({
      id: spec.id, type: 'task', position: layout.positions.get(spec.id)!,
      connectable: false, focusable: false,
      data: { spec, label: title(spec), section: sectionTitle(spec.section), ports: layout.ports.get(spec.id)!, select: onSelect },
    }))}
    edges={layout.edges.map(edge => selectedId && (edge.source === selectedId || edge.target === selectedId)
      ? { ...edge, zIndex: 1, style: { ...edge.style, stroke: 'var(--mint)', strokeWidth: 2.4, opacity: 1 } }
      : edge)}
    selected={selectedId ?? ''} select={onSelect} canConnect={() => false} connect={() => {}}
    openNode={node => {
      onSelect(node.id)
      if (canOpenSource) onOpenSource()
    }}
    fit={fit} minZoom={.14} background={background} minimap={minimap}
    initialMap={innerWidth >= 1020} mapTitle="小地图"
    locate={id => {
      const node = flow.getNode(id)
      if (!node) return
      void flow.setCenter(node.position.x + (node.measured?.width ?? 186) / 2,
        node.position.y + (node.measured?.height ?? 78) / 2, { duration: 150, zoom: Math.max(.82, flow.getZoom()) })
    }}/>
}

function TaskInspector({ graph, selectedId, title, sectionTitle, drafts, editable, pending,
  canOpenSource, onOpenSource, onChange, onApply, onDiscard, onRemove }: Props) {
  const node = graph.nodes.find(item => item.id === selectedId)
  const fields = Object.entries(node?.params ?? {}).filter(([, value]) => Number.isFinite(value))
  const selectedDrafts = node && drafts.get(node.id)
  return <div className="inspect-scroll task-inspector">
    <Fields title="节点属性" extra={
      <Tool title="跳转到源码" disabled={!node || !canOpenSource} onClick={onOpenSource}><FileCode2/></Tool>
    }>
      {node ? <>
        <div className="inspect-name"><Icon id={symbols[node.section]} tint={tint(node.section)}/>{title(node)}</div>
        <div className="row"><span>{sectionTitle(node.section)}</span><code>{node.kind}</code></div>
        {node.description && <p>{node.description}</p>}
      </> : <p>选择图上的节点，查看参数并跳转到 Python 源码。</p>}
    </Fields>
    {node && <form id="node-form" key={node.id} onSubmit={event => { event.preventDefault(); onApply() }}>
      <Fields title="参数">
        {fields.length ? <fieldset disabled={!editable}>{fields.map(([param, value]) =>
          <label className="row" key={param}>
            <span>{param}</span>
            <input type="number" step="any" required name={param} value={selectedDrafts?.get(param)?.raw ?? value}
              onChange={e => onChange(param, e.target.value)}/>
          </label>)}</fieldset> : <p>此节点没有可编辑的参数。</p>}
      </Fields>
      <div className="training-node-actions">
        {node.removable && <Tool title="删除节点" id="node-remove" className="danger" disabled={!editable}
          onClick={onRemove}><Trash2/></Tool>}
        {drafts.size > 0 && <Tool title="放弃参数修改" id="node-discard" disabled={pending}
          onClick={onDiscard}><RotateCcw/>放弃修改</Tool>}
        <Tool title="应用参数" id="node-apply" type="submit" className="run-btn"
          disabled={!editable || !drafts.size}><Check/>应用参数</Tool>
      </div>
    </form>}
  </div>
}

function Blueprint(props: Props) {
  return <div className="training-blueprint">
    <div className="training-dependencies" role="region" aria-label="任务依赖图">
      <ReactFlowProvider key={props.graphId}><TaskCanvas {...props}/></ReactFlowProvider>
    </div>
    <TaskInspector {...props}/>
  </div>
}

export function mountTrainingBlueprint(element: HTMLElement) {
  const root = createRoot(element)
  return {
    render(props: Props) { root.render(<Blueprint {...props}/>) },
    dispose() { root.unmount() },
  }
}

declare global {
  interface Window { mountTrainingBlueprint: typeof mountTrainingBlueprint }
}
window.mountTrainingBlueprint = mountTrainingBlueprint
