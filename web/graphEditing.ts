import { useRef, useState, type DragEvent } from 'react'
import type { Patch, SourceGraph, SourceNode } from './sourceModel'
import { fits } from './CallDraft'

const nodeType = 'application/x-brain-studio-node'

function destination(event: DragEvent) {
  if (!(event.target instanceof Element)) return {}
  return { id: event.target.closest<HTMLElement>('.react-flow__node')?.dataset.id,
    port: event.target.closest<HTMLElement>('[data-input]')?.dataset.input }
}

export function useGraphEditing(graph: SourceGraph | undefined, catalog: SourceNode[], locked: boolean, patch: Patch, fail: (error: string) => void,
  draft: (target: string, node?: string, port?: string) => void) {
  const drag = useRef<{ id: string; graph: SourceGraph } | null>(null)
  const [highlight, setHighlight] = useState<{ id: string; valid: boolean; port?: string }>()
  function clear() {
    drag.current = null
    setHighlight(undefined)
  }
  const returns = graph?.nodes.filter(n => n.kind === 'Return') ?? []
  const targets = new Set(graph?.nodes.flatMap(n => [...(n.placement?.targets ?? []), ...n.inputs.flatMap(p => p.insertions ?? [])]))
  function resolve(target: string, destination?: string, port?: string) {
    const node = destination ? graph?.nodes.find(n => n.id === destination) : returns.length === 1 ? returns[0] : undefined
    const pins = node?.inputs.filter(pin => (!port || pin.id === port) && pin.insertions?.includes(target)) ?? []
    const output = catalog.find(n => n.id === target)?.outputs[0]?.type
    const canPlace = node?.placement?.targets.includes(target) && (!port ||
      output && output !== 'None' && node.placement.ports.includes(port) &&
      node.inputs.some(p => p.id === port && fits(output, p.type)))
    return { node, pins, valid: pins.length === 1 || !!canPlace }
  }
  function insert(target: string, destination?: string, port?: string) {
    if (!graph || locked || !targets.has(target)) return
    const { node, pins } = resolve(target, destination, port)
    if (!node || pins.length !== 1) {
      fail(!node ? '请拖到具体的目标节点，选择要修改的分支。'
        : pins.length ? '有多个可用输入，请在检查器中选择插入端口。' : '目标节点没有兼容的输入。')
      return
    }
    patch({ op: 'insert', graph: graph.id, node: node.id, port: pins[0].id, target })
  }
  return {
    highlight: !locked && drag.current?.graph === graph ? highlight : undefined,
    draggable: (id: string) => !locked && targets.has(id),
    library(id: string) {
      if (!graph || locked || !targets.has(id)) return {}
      return {
        draggable: true,
        onDragEnd: clear,
        onDragStart(event: DragEvent) {
          drag.current = { id, graph }
          event.dataTransfer.effectAllowed = 'copy'
          event.dataTransfer.setData(nodeType, id)
        },
      }
    },
    canvas: {
      onDragOver(event: DragEvent) {
        const active = drag.current
        if (locked || !active || active.graph !== graph || !event.dataTransfer.types.includes(nodeType)) return
        event.preventDefault()
        const { id, port } = destination(event)
        const { valid } = resolve(active.id, id, port)
        setHighlight(id ? { id, valid, port } : undefined)
        event.dataTransfer.dropEffect = !id || valid ? 'copy' : 'none'
      },
      onDragLeave(event: DragEvent) {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setHighlight(undefined)
      },
      onDrop(event: DragEvent) {
        const id = event.dataTransfer.getData(nodeType)
        const active = drag.current
        clear()
        if (!active || active.id !== id || active.graph !== graph || locked) return
        event.preventDefault()
        const point = destination(event)
        const site = resolve(id, point.id, point.port)
        if (point.id && !site.valid) return
        if ((!point.id && graph?.nodes.some(n => n.placement?.targets.includes(id))) || site.pins.length !== 1)
          draft(id, point.id, point.port)
        else insert(id, point.id, point.port)
      },
    },
    append: returns.length === 1 ? returns[0].inputs.find(p => p.id === 'value')?.insertions : undefined,
    insert,
  }
}
