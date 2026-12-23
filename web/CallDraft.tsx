import { Check, X } from 'lucide-react'
import { Fields, Selector, Tool } from './kit'
import type { Patch, Scalar, SourceGraph, SourceNode } from './sourceModel'

export const draftId = 'draft:call'
export type Draft = {
  graph: SourceGraph; fn: SourceNode; site: string; port: string
  inputs: Record<string, { variable: string } | { literal: string }>
}
export const fits = (actual: string, expected: string) => actual === expected || actual === 'int' && expected === 'float'
const sites = (graph: SourceGraph, fn: SourceNode) => graph.nodes.filter(n => n.placement?.targets.includes(fn.id))
export function newDraft(graph: SourceGraph, fn: SourceNode, site?: string, port = ''): Draft | undefined {
  const options = sites(graph, fn)
  const point = site ? options.find(n => n.id === site) : options.find(n => n.kind === 'Return') ?? options[0]
  if (point) return { graph, fn, site: point.id, port, inputs: {} }
}
function details(d: Draft) {
  const site = d.graph.nodes.find(n => n.id === d.site)!
  const scope = site.placement!
  const variables = (type: string) => scope.variables.filter(v => fits(v.type, type))
  const ports = site.inputs.filter(p => scope.ports.includes(p.id) && fits(d.fn.outputs[0]?.type, p.type))
  return { site, variables, ports }
}

export function preview(d: Draft): SourceGraph {
  const { site, variables, ports } = details(d)
  const links = d.graph.links.filter(([, , id, port]) => !(id === d.site && port === d.port))
  const inputs = d.fn.inputs.map(p => {
    const choices = variables(p.type)
    const arg = Object.hasOwn(d.inputs, p.id) ? d.inputs[p.id] : undefined
    const connected = arg && 'variable' in arg && choices.find(v => v.name === arg.variable)
    if (connected) links.push([connected.source, connected.output, draftId, p.id])
    return { ...p, sources: choices.map((v): [string,string,string] => [v.source,v.output,v.name]) }
  })
  const outputs = d.fn.outputs.filter(p => p.type !== 'None')
  if (outputs.length && d.port) links.push([draftId, outputs[0].id, site.id, d.port])
  const node = { ...d.fn, id: draftId, kind: 'Call', label: `草稿 · ${d.fn.label}`, inputs, outputs, params: [] }
  const nodes = d.graph.nodes.flatMap(n => n !== site ? [n] : [node, { ...site, inputs: site.inputs.map(p =>
    ports.includes(p) ? { ...p, sources: [...(p.sources ?? []), [draftId, outputs[0].id, '草稿'] as [string,string,string]] } : p) }])
  return { ...d.graph, nodes, links }
}

export function wire(d: Draft, edit: Record<string, unknown>): Draft {
  if (edit.source === draftId && edit.node === d.site) return { ...d, port: String(edit.port) }
  const variable = details(d).site.placement!.variables.find(v => v.source === edit.source && v.output === edit.output)
  return variable && edit.node === draftId ? { ...d, inputs: { ...d.inputs, [String(edit.port)]: { variable: variable.name } } } : d
}
function scalar(type: string, text: string): Scalar | undefined {
  if (type === 'str') return text
  if (type === 'bool') return text === 'true' ? true : text === 'false' ? false : undefined
  if (!text.trim() || !Number.isFinite(Number(text))) return
  if (type === 'float' || type === 'int' && Number.isSafeInteger(Number(text))) return Number(text)
}
export function CallDraft({ draft: d, update, cancel, commit, locked }: {
  draft: Draft; update: (d: Draft) => void; cancel: () => void; commit: Patch; locked: boolean
}) {
  const { variables, ports } = details(d)
  const args: Record<string, { variable: string } | { value: Scalar }> = Object.create(null)
  let ready = true
  const rows = d.fn.inputs.map(p => {
    const fallback = d.fn.params.find(a => a.id === p.id)?.value
    const arg = Object.hasOwn(d.inputs, p.id) ? d.inputs[p.id] : undefined
    const literal = arg && 'literal' in arg ? arg.literal : undefined
    if (arg && 'variable' in arg) args[p.id] = arg
    else if (literal !== undefined) {
      const value = scalar(p.type, literal)
      if (value === undefined) ready = false
      else args[p.id] = { value }
    } else if (fallback === undefined) ready = false
    const change = (value?: Draft['inputs'][string]) => {
      const inputs = value ? { ...d.inputs, [p.id]: value } : { ...d.inputs }
      if (!value) delete inputs[p.id]
      update({ ...d, inputs })
    }
    return <div key={p.id}><div className="row">{p.id}<code>{p.type}</code></div>
      <Selector title={`草稿输入 ${p.id}`} value={arg && 'variable' in arg ? arg.variable : arg ? '#literal' : ''}
        options={[['', fallback === undefined ? '未连接' : `默认 · ${fallback}`], ['#literal', '常量'],
          ...variables(p.type).map((v): [string,string] => [v.name,v.name])]}
        onChange={v => change(!v ? undefined : v === '#literal' ? { literal: '' } : { variable: v })}/>
      {literal !== undefined && (p.type === 'bool' ? <Selector title={`常量 ${p.id}`} value={literal}
        options={[['','选择布尔值'],['true','True'],['false','False']]} onChange={v => change({ literal: v })}/>
        : <input aria-label={`常量 ${p.id}`} value={literal} onChange={e => change({ literal: e.target.value })}/>)}
    </div>
  })
  return <div className="inspect-scroll"><Fields title={`草稿 · ${d.fn.label}`} extra={<Tool title="放弃草稿" onClick={cancel}><X/></Tool>}>
    <Selector title="插入位置" value={d.site} options={sites(d.graph,d.fn).map(n => [n.id, `在 ${n.label} · L${n.line} 前`])}
      onChange={site => update({ ...d, site, inputs: {}, port: '' })}/>
    {rows}
    <Selector title="草稿输出" value={d.port} options={[['','独立调用'], ...ports.map((p): [string,string] => [p.id, p.label])]}
      onChange={port => update({ ...d, port })}/>
    <Tool title="写入调用" disabled={locked || !ready} onClick={() => commit({ op: 'place', graph: d.graph.id,
      node: d.site, target: d.fn.id, args, ...(d.port && { port: d.port }) })}><Check/>写入调用</Tool>
  </Fields></div>
}
