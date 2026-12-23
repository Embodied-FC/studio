import { useState } from 'react'
import { Check, GitBranch, Trash2 } from 'lucide-react'
import { Fields, Selector, Tool } from './kit'
import type { Patch, Scalar, SourceNode } from './sourceModel'
import './branchEditor.css'

type Dtype = 'bool' | 'float' | 'int' | 'str'
type Operand = { variable: string } | { value: Scalar }
type Operator = '<' | '<=' | '>' | '>=' | '==' | '!='
type Condition =
  | { kind: 'bool'; value: Operand; negate?: boolean }
  | { kind: 'compare'; left: Operand; operator: Operator; right: Operand; negate?: boolean }
  | { kind: 'call'; target: string; args: Record<string, Operand>; negate?: boolean }
type CallOption = { id: string; label: string; inputs: { id: string; type: Dtype; value?: Scalar }[] }
type BranchOptions = { variables: [string, Dtype][]; calls: CallOption[]; returnType?: Dtype }
type Side = 'true' | 'false'

export type BranchNodeFields = {
  branchOptions?: BranchOptions; branchCondition?: Condition; branchKeep?: Side[]
}

const numeric = (type: Dtype) => type === 'int' || type === 'float'
const zero = (type: Dtype): Scalar => type === 'bool' ? false : type === 'str' ? '' : 0
const compatible = (actual: Dtype, expected: Dtype) => actual === expected || (actual === 'int' && expected === 'float')
const typeOf = (operand: Operand, options: BranchOptions): Dtype => {
  if ('variable' in operand) return options.variables.find(([name]) => name === operand.variable)?.[1] ?? 'float'
  return typeof operand.value === 'number' ? 'float' : typeof operand.value === 'boolean' ? 'bool' : 'str'
}

function ScalarInput({ label, dtype, value, change }: {
  label: string; dtype: Dtype; value: Scalar; change: (value: Scalar) => void
}) {
  const [draft, setDraft] = useState<string>()
  if (dtype === 'bool') return <Selector title={label} value={String(value)}
    options={[['false', 'False'], ['true', 'True']]} onChange={next => change(next === 'true')}/>
  return <input aria-label={label} type={numeric(dtype) ? 'number' : 'text'}
    step={dtype === 'int' ? 1 : 'any'} value={draft ?? String(value)}
    onBlur={() => setDraft(undefined)} onChange={event => {
      const text = event.target.value
      if (!numeric(dtype)) return change(text)
      setDraft(text)
      const next = Number(text)
      if (text !== '' && Number.isFinite(next) && (dtype !== 'int' || Number.isSafeInteger(next))) change(next)
    }}/>
}

function OperandInput({ label, dtype, operand, options, change, allowWidening = false }: {
  label: string; dtype: Dtype; operand: Operand; options: BranchOptions
  change: (operand: Operand) => void; allowWidening?: boolean
}) {
  const variables = options.variables.filter(([, type]) =>
    compatible(type, dtype) || (allowWidening && compatible(dtype, type)))
  return <div className="branch-operand">
    <Selector title={label} value={'variable' in operand ? operand.variable : ''}
      options={[['', '常量'], ...variables.map(([name]): [string, string] => [name, name])]}
      onChange={name => change(name ? { variable: name } : { value: zero(dtype) })}/>
    {'value' in operand && <ScalarInput key={dtype} label={`${label}常量`} dtype={dtype} value={operand.value}
      change={value => change({ value })}/>}
  </div>
}

const operators: [Operator, string][] = [
  ['>', '>'], ['>=', '≥'], ['<', '<'], ['<=', '≤'], ['==', '='], ['!=', '≠'],
]
const defaultCondition = (kind: Condition['kind'], options: BranchOptions): Condition => {
  if (kind === 'call') return { kind, target: options.calls[0]?.id ?? '', args: {} }
  if (kind === 'bool') {
    const variable = options.variables.find(([, type]) => type === 'bool')?.[0]
    return { kind, value: variable ? { variable } : { value: true } }
  }
  const variable = options.variables.find(([, type]) => numeric(type))?.[0]
  return { kind, left: variable ? { variable } : { value: 0 }, operator: '>', right: { value: 0 } }
}

function BranchForm({ graph, node, locked, patch, options }: {
  graph: string; node: SourceNode & BranchNodeFields; locked: boolean; patch: Patch; options: BranchOptions
}) {
  const { returnType } = options
  const [condition, setCondition] = useState(() =>
    node.branchCondition ?? defaultCondition(options.variables.some(([, type]) => numeric(type)) ? 'compare' : 'bool', options))
  const [custom, setCustom] = useState(returnType === 'bool')
  const [yes, setYes] = useState<Scalar>(returnType === 'bool' ? true : zero(returnType ?? 'float'))
  const [no, setNo] = useState<Scalar>(zero(returnType ?? 'float'))
  const [literalValue, setLiteral] = useState<Scalar>(node.params.find(param => param.id === 'value')?.value
    ?? zero(returnType ?? 'float'))
  const [leftType, setLeftType] = useState<Dtype>(() => condition.kind === 'compare'
    ? typeOf(condition.left, options) : 'float')
  const call = condition.kind === 'call' ? options.calls.find(item => item.id === condition.target) : undefined
  const site = { graph, node: node.id }
  function apply() {
    const configured = condition.kind === 'call' && call ? { ...condition, args: Object.fromEntries(
      call.inputs.flatMap(input => {
        if (condition.args[input.id]) return [[input.id, condition.args[input.id]]]
        return input.value === undefined ? [[input.id, { value: zero(input.type) }]] : []
      }),
    ) } : condition
    patch({ ...site, op: returnType ? 'branch' : 'branch-condition', condition: configured,
      ...(returnType && custom ? { returns: { true: yes, false: no } } : {}) })
  }
  return <Fields title={returnType ? '新增条件分支' : '编辑条件'} extra={<GitBranch size={14}/>}>
    <fieldset className="branch-editor" disabled={locked}>
      <Selector title="条件类型" value={condition.kind}
        options={[['compare', '比较'], ['bool', '布尔值'], ...(options.calls.length
          ? [['call', '条件函数'] as [string, string]] : [])]}
        onChange={kind => {
          const next = defaultCondition(kind as Condition['kind'], options)
          if (next.kind === 'compare') setLeftType(typeOf(next.left, options))
          setCondition(next)
        }}/>
      {condition.kind === 'compare' && <>
        <Selector title="操作数类型" value={leftType} options={[
          ['float', '数值'], ['int', '整数'], ['str', '文本'], ['bool', '布尔值'],
        ]} onChange={value => {
          const type = value as Dtype
          setLeftType(type)
          setCondition({ kind: 'compare', operator: type === 'bool' ? '==' : '>',
            left: { value: zero(type) }, right: { value: zero(type) } })
        }}/>
        <OperandInput label="左操作数" dtype={leftType} operand={condition.left} options={options}
          change={left => setCondition({ ...condition, left })}/>
        <Selector title="比较运算符" value={condition.operator}
          options={operators.filter(([op]) => leftType !== 'bool' || op === '==' || op === '!=')}
          onChange={operator => setCondition({ ...condition, operator: operator as Operator })}/>
        <OperandInput label="右操作数" dtype={leftType} operand={condition.right} options={options} allowWidening
          change={right => setCondition({ ...condition, right })}/>
      </>}
      {condition.kind === 'bool' && <OperandInput label="布尔条件" dtype="bool" operand={condition.value} options={options}
        change={value => setCondition({ ...condition, value })}/>}
      {condition.kind === 'call' && <>
        <Selector title="条件函数" value={condition.target} options={options.calls.map(item => [item.id, item.label])}
          onChange={target => setCondition({ ...condition, target, args: {} })}/>
        {call?.inputs.map(input => <div className="branch-argument" key={input.id}>
          <span title={input.id}>{input.id}</span>
          <OperandInput label={input.id} dtype={input.type} options={options}
            operand={condition.args[input.id] ?? { value: input.value ?? zero(input.type) }}
            change={operand => setCondition({ ...condition, args: { ...condition.args, [input.id]: operand } })}/>
        </div>)}
      </>}
      <label className="branch-check">
        <input type="checkbox" checked={!!condition.negate}
          onChange={event => setCondition({ ...condition, negate: event.target.checked })}/>取反
      </label>
      {returnType && <>
        <label className="branch-check"><input type="checkbox" checked={custom}
          onChange={event => setCustom(event.target.checked)}/>分别返回常量</label>
        {custom && <div className="branch-results">
          <label><span>True</span><ScalarInput label="True 返回值" dtype={returnType} value={yes} change={setYes}/></label>
          <label><span>False</span><ScalarInput label="False 返回值" dtype={returnType} value={no} change={setNo}/></label>
        </div>}
      </>}
      <Tool className="branch-command" title={returnType ? '创建分支' : '应用条件'} disabled={condition.kind === 'call' && !call}
        onClick={apply}>{returnType ? <GitBranch/> : <Check/>}{returnType ? '创建分支' : '应用条件'}</Tool>
    </fieldset>
    {returnType && <fieldset className="branch-editor branch-secondary" disabled={locked}>
      <ScalarInput label="返回常量" dtype={returnType} value={literalValue} change={setLiteral}/>
      <Tool className="branch-command" title="设为返回值"
        onClick={() => patch({ ...site, op: 'literal', port: 'value', value: literalValue })}><Check/>设为返回值</Tool>
    </fieldset>}
  </Fields>
}

export function BranchEditor({ graph, node, locked, patch }: {
  graph: string; node: SourceNode & BranchNodeFields; locked: boolean; patch: Patch
}) {
  return <>
    {node.branchOptions && <BranchForm graph={graph} node={node} locked={locked} patch={patch} options={node.branchOptions}/>}
    {!!node.branchKeep?.length && <Fields title="移除分支">
      <fieldset className="branch-editor branch-removal" disabled={locked}>
        {node.branchKeep.map(keep => <Tool key={keep} className="branch-command" title={`保留 ${keep === 'true' ? 'True' : 'False'} 路径`}
          onClick={() => patch({ op: 'branch-delete', graph, node: node.id, keep })}>
          <Trash2/>保留 {keep === 'true' ? 'True' : 'False'} 路径
        </Tool>)}
      </fieldset>
    </Fields>}
  </>
}
