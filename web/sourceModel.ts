export type Scalar = number | string | boolean
export type Parameter = {
  id: string; label: string; value?: Scalar; editable?: boolean; line?: number
  min?: number; max?: number; step?: number; unit?: string; choices?: Scalar[]
}
export type SourcePin = {
  id: string; label: string; type: string
  sources?: [string, string, string][]; insertions?: string[]
}
export type SourceRole = 'function' | 'pure' | 'condition' | 'scorer' | 'stateful'
  | 'inference' | 'task' | 'command' | 'debug'
export type SourceProvider = 'standard' | 'project' | 'builtin'
export type SourceNode = {
  id: string; label: string; kind: string; line: number; detail?: string
  inputs: SourcePin[]; outputs: SourcePin[]; params: Parameter[]
  role?: SourceRole; provider?: SourceProvider
  deletable?: boolean
  branchable?: boolean
  placement?: {
    variables: { name: string; source: string; output: string; type: string }[]
    targets: string[]; ports: string[]
  }
  category?: string; ref?: string; externalRef?: string; pythonGraph?: string; function?: string; binding?: string; replacements?: string[]
  canMoveUp?: boolean; canMoveDown?: boolean; definitionLine?: number; shared?: boolean; native?: boolean
}
export const isNativeSource = (node: SourceNode) => node.native === true || node.binding === 'C++'
export type SourceGraph = {
  id: string; kind: string; nodes: SourceNode[]; links: [string, string, string, string][]
}
export type Projection = {
  name: string; mode: 'python' | 'xml' | 'booster'; target: string
  version: string; hash: string; graphLinksVersion?: string; dirty: boolean; entry: string
  graphs: SourceGraph[]; catalog?: SourceNode[]; diagnostics?: string[]
}
export type Call = {
  graph: string; node: string; label: string; values: unknown
  status?: string; error?: string; unmatched?: boolean
}
export type Recording = {
  hash: string; verified: boolean; origin: string
  frames: { tick: number; player: string; events: Call[]; result?: unknown }[]
}
export type Patch = (edit: Record<string, unknown>) => void

// Layout is a view of the source order; coordinates are never part of a program.
export function arrange(graph: SourceGraph) {
  const depth = new Map<string, number>()
  const destinations = new Map<string, string[]>()
  for (const [a, , b] of graph.links) {
    if (!destinations.has(a)) destinations.set(a, [])
    destinations.get(a)!.push(b)
  }
  // Both projections emit predecessors before consumers, including each branch.
  const columns: SourceNode[][] = []
  for (const n of graph.nodes) {
    const col = depth.get(n.id) ?? 0
    ;(columns[col] ??= []).push(n)
    for (const to of destinations.get(n.id) ?? []) depth.set(to, Math.max(col + 1, depth.get(to) ?? 0))
  }
  const coords = new Map<string, { x: number; y: number }>()
  columns.forEach((nodes, i) => {
    const heights = nodes.map(n => 96 + 28 * Math.max(n.inputs.length, n.outputs.length)
      + 32 * Math.min(3, n.params.length) + (n.ref || n.externalRef || n.pythonGraph ? 32 : 0))
    let y = -heights.reduce((sum, h) => sum + h, 0) / 2
    nodes.forEach((n, j) => {
      coords.set(n.id, { x: i * 288, y })
      y += heights[j]
    })
  })
  return coords
}
