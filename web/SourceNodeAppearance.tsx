import {
  Activity, ArrowLeftToLine, Binary, BrainCircuit, Bug, CirclePlay, Crosshair, FunctionSquare,
  GitBranch, ListChecks, Terminal, Timer, Variable, Workflow, type LucideIcon,
} from 'lucide-react'
import { accents } from './kit'
import type { SourceNode, SourceProvider, SourceRole } from './sourceModel'

type Visual = { label: string; accent: string; icon: LucideIcon }
type NodeType = SourceRole | 'control'
export const sourceTypes: Record<NodeType, Visual> = {
  function: { label: '函数', accent: '#62d9c1', icon: FunctionSquare },
  pure: { label: '纯计算', accent: '#77d6ee', icon: Binary },
  condition: { label: '条件', accent: '#fa88b1', icon: Crosshair },
  scorer: { label: '评分', accent: '#bfa2ff', icon: Activity },
  stateful: { label: '有状态', accent: '#ff9e82', icon: Timer },
  inference: { label: '推理', accent: '#82baff', icon: BrainCircuit },
  task: { label: '任务', accent: '#f4bd66', icon: ListChecks },
  command: { label: '指令', accent: '#9cdda2', icon: Terminal },
  debug: { label: '调试', accent: '#b6bdce', icon: Bug },
  control: { label: '控制流', accent: accents.Flow, icon: Workflow },
}
export const sourceProviders: Record<SourceProvider, string> = {
  project: '项目节点',
  standard: '标准库',
  builtin: '内建节点',
}

const kindVisual: Record<string, Visual> = {
  Branch: { label: '分支', accent: '#f3a681', icon: GitBranch },
  Return: { label: '返回', accent: '#99b2d1', icon: ArrowLeftToLine },
  Entry: { label: '入口', accent: '#ff858b', icon: CirclePlay },
  Value: { label: '取值', accent: '#6ed6de', icon: Variable },
  Graph: { label: '子图', accent: accents.Decision, icon: Workflow },
  SubTree: { label: '子树', accent: accents.Decision, icon: Workflow },
}
const controlKinds = new Set(['Branch', 'Return', 'Entry', 'Graph', 'SubTree'])
const builtinKinds = new Set(['Branch', 'Return', 'Entry', 'Value'])
export function sourceType(n: SourceNode): NodeType {
  if (controlKinds.has(n.kind)) return 'control'
  return n.role ?? (n.kind === 'Action' ? 'command' : n.kind === 'Value' ? 'pure' : 'function')
}
export function sourceProvider(n: SourceNode): SourceProvider {
  return n.provider ?? (n.binding === 'brain.std' ? 'standard' : builtinKinds.has(n.kind) ? 'builtin' : 'project')
}
export function sourceVisual(n: SourceNode): Visual {
  if ((controlKinds.has(n.kind) || !n.role) && Object.hasOwn(kindVisual, n.kind)) return kindVisual[n.kind]
  return sourceTypes[sourceType(n)]
}

export function SourceNodeIcon({ node, size = 16 }: { node: SourceNode; size?: number }) {
  const { icon: Glyph, accent } = sourceVisual(node)
  return <Glyph size={size} color={accent} strokeWidth={1.8} aria-hidden="true"/>
}
