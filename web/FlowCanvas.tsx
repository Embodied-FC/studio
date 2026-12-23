import { useState, type ComponentProps, type Ref } from 'react'
import {
  Background, BackgroundVariant, MiniMap, ReactFlow, useReactFlow,
  type Connection, type Dimensions, type Edge, type FitViewOptions, type MiniMapProps, type Node,
  type NodeTypes, type XYPosition,
} from '@xyflow/react'
import { Crosshair, Expand, Map as MapIcon, Minus, Plus, RotateCcw } from 'lucide-react'
import { Tool } from './kit'

type Props<N extends Node, E extends Edge> = {
  drop?: Pick<ComponentProps<'div'>, 'onDragOver' | 'onDragLeave' | 'onDrop'>
  canvas: Ref<HTMLDivElement>
  nodes: N[]
  edges: E[]
  nodeTypes: NodeTypes
  selected: string
  select: (id: string) => void
  canConnect: (connection: Connection | E) => boolean
  connect: (connection: Connection) => void
  openNode: (node: N) => void
  fit: FitViewOptions<N>
  minZoom: number
  background: ComponentProps<typeof Background>
  minimap: MiniMapProps<N>
  initialMap?: boolean
  mapTitle?: string
  locate: (id: string) => void
}

const proOptions = { hideAttribution: true }

export function FlowCanvas<N extends Node, E extends Edge>({
  canvas, drop, nodes: projectedNodes, edges, nodeTypes, selected, select, canConnect, connect,
  openNode, fit, minZoom, background, minimap, initialMap = true, mapTitle = '缩略图', locate,
}: Props<N, E>) {
  const flow = useReactFlow<N, E>()
  const [map, setMap] = useState(initialMap)
  const [zoom, setZoom] = useState(1)
  const [positions, setPositions] = useState(new Map<string, XYPosition>())
  const [measured, setMeasured] = useState(new Map<string, Dimensions>())
  const nodes = projectedNodes.map(node => ({
    ...node, selected: node.id === selected,
    measured: measured.get(node.id) ?? node.measured,
    position: positions.get(node.id) ?? node.position,
  }))
  const fitView = () => { void flow.fitView(fit) }
  return <div className="canvas" ref={canvas} {...drop}>
    <ReactFlow<N, E> colorMode="dark" nodes={nodes} edges={edges} nodeTypes={nodeTypes}
      proOptions={proOptions} fitView fitViewOptions={fit} minZoom={minZoom} maxZoom={2.2}
      elementsSelectable={false} deleteKeyCode={null} multiSelectionKeyCode={null}
      onMove={(_, v) => setZoom(v.zoom)} onInit={instance => setZoom(instance.getZoom())}
      onNodeClick={(_, node) => select(node.id)}
      onNodeDoubleClick={(_, node) => openNode(node)}
      onPaneClick={() => select('')}
      onNodesChange={changes => {
        const sizes = changes.flatMap(c => c.type === 'dimensions' && c.dimensions ? [[c.id, c.dimensions] as const] : [])
        if (sizes.length) setMeasured(previous => new Map([...previous, ...sizes]))
        const moves = changes.flatMap(c => c.type === 'position' && c.position
          ? [[c.id, c.position] as const] : [])
        if (moves.length) setPositions(previous => new Map([...previous, ...moves]))
      }}
      isValidConnection={canConnect} onConnect={connection => { if (canConnect(connection)) connect(connection) }}>
      <Background variant={BackgroundVariant.Dots} {...background}/>
      {map && <MiniMap<N> pannable zoomable {...minimap}/>}
    </ReactFlow>
    <div className="canvas-tools">
      <Tool title="缩小" onClick={() => flow.zoomOut()}><Minus/></Tool>
      <Tool title="原始大小" className="zoom" onClick={() => flow.zoomTo(1)}>{Math.round(zoom * 100)}%</Tool>
      <Tool title="放大" onClick={() => flow.zoomIn()}><Plus/></Tool><i/>
      <Tool title="适应画布" onClick={fitView}><Expand/></Tool>
      <Tool title={mapTitle} aria-pressed={map} className={map ? 'lit' : ''} onClick={() => setMap(!map)}><MapIcon/></Tool>
      <Tool title="定位节点" disabled={!selected} onClick={() => locate(selected)}><Crosshair/></Tool>
      <Tool title="重置布局" onClick={() => {
        setPositions(new Map())
        requestAnimationFrame(fitView)
      }}><RotateCcw/></Tool>
    </div>
  </div>
}
