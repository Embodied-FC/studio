import { useState, type FormEvent } from 'react'
import { Check, Pencil, Plus, Trash2, X } from 'lucide-react'
import { Fields, Selector, Tool } from './kit'
import type { Patch, Projection, Scalar, SourceGraph } from './sourceModel'
import './signature-editor.css'

const kinds: [string, string][] = [['Behavior', 'Behavior'], ['Decision', 'Decision'], ['Skill', 'Skill']]
const scalarTypes = ['bool', 'int', 'float', 'str']
const resultTypes = ['None', ...scalarTypes, 'dict']
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/

export type Signature = {
  name: string
  kind: string
  pilot: boolean
  inputs: { name: string; type: string; default?: Scalar }[]
  output: string
}
type Input = { key: number; original?: string; name: string; type: string; optional: boolean; default: string }
type Props = { project: Projection; graph?: SourceGraph; locked: boolean; patch: Patch }

function options(types: string[], current: string): [string, string][] {
  return [...new Set([...types, current])].map(type => [type, type])
}

function seed(type: string) {
  return type === 'bool' ? 'false' : type === 'str' ? '' : '0'
}

function literal(type: string, draft: string): Scalar {
  if (type === 'str') return draft
  if (type === 'bool') return draft === 'true'
  const value = Number(draft)
  if (draft.trim() && (type === 'float' || type === 'int' && /^-?\d+$/.test(draft)) &&
      Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return value
  throw new Error('请输入有效的数值')
}

function LiteralField({ type, value, label, set }: { type: string; value: string; label: string; set: (v: string) => void }) {
  return type === 'bool'
    ? <Selector title={label} value={value} options={options(['false', 'true'], value)} onChange={set}/>
    : <input aria-label={label} type={type === 'str' ? 'text' : 'number'} value={value}
      step={type === 'int' ? 1 : 'any'} onChange={e => set(e.target.value)}/>
}

function Form({ signature, locked, patch, cancel }: {
  signature?: Signature; locked: boolean; patch: Patch; cancel: () => void
}) {
  const [name, setName] = useState(signature?.name ?? '')
  const [kind, setKind] = useState(signature?.kind ?? 'Decision')
  const [output, setOutput] = useState(signature?.output ?? 'None')
  const [constant, setConstant] = useState(false)
  const [result, setResult] = useState('')
  const [error, setError] = useState('')
  const [nextKey, setNextKey] = useState(signature?.inputs.length ?? 0)
  const [inputs, setInputs] = useState<Input[]>(() => signature?.inputs.map((input, key) => ({
    key, original: input.name, name: input.name, type: input.type,
    optional: input.default !== undefined, default: input.default !== undefined ? String(input.default) : seed(input.type),
  })) ?? [])
  const setInput = (key: number, change: Partial<Input>) => setInputs(prior =>
    prior.map(input => input.key === key ? { ...input, ...change } : input))
  function save(event: FormEvent) {
    event.preventDefault()
    setError('')
    try {
      if (!identifier.test(name) && name !== signature?.name) throw new Error('图名称必须是 Python 标识符')
      if (!signature) {
        patch({ op: 'graph_add', name, kind, pilot: false, output,
          ...(output !== 'None' ? { returnValue: literal(output, result) } : {}) })
        return
      }
      const proposed = inputs.map(input => {
        if (!identifier.test(input.name) && input.name !== input.original) throw new Error('入口名称必须是 Python 标识符')
        return { original: input.original, name: input.name, type: input.type,
          ...(input.optional ? { default: literal(input.type, input.default) } : {}) }
      })
      const pilot = signature.pilot && (output === 'str' || output === 'dict')
      patch({ op: 'graph_signature', graph: signature.name, name, kind, pilot, inputs: proposed, output,
        ...(constant ? { returnValue: output === 'None' ? null : literal(output, result) } : {}) })
    } catch (cause) {
      setError((cause as Error).message)
    }
  }
  return <form className="signature-form" onSubmit={save}>
    <fieldset disabled={locked}>
      <div className="signature-field">
        <label htmlFor="source-signature-name">名称</label>
        <input id="source-signature-name" value={name} onChange={e => setName(e.target.value)} spellCheck={false} required/>
      </div>
      <div className="signature-field">
        <span>类别</span>
        <Selector title="图类别" value={kind} options={kinds} onChange={setKind}/>
      </div>
      <div className="signature-field">
        <span>返回类型</span>
        <Selector title="返回类型" value={output} options={options(signature ? resultTypes : resultTypes.filter(v => v !== 'dict'), output)}
          onChange={type => {
            setOutput(type)
            setResult(seed(type))
            setConstant(!!signature && type !== signature.output && type !== 'dict' && resultTypes.includes(type))
          }}/>
      </div>
      {signature && (scalarTypes.includes(output) || output === 'None') &&
        <label className="signature-check">
          <input type="checkbox" checked={constant} onChange={e => {
            setConstant(e.target.checked)
            setResult(seed(output))
          }}/>设置返回常量
        </label>}
      {(constant || !signature) && scalarTypes.includes(output) &&
        <div className="signature-field">
          <span>返回常量</span>
          <LiteralField type={output} value={result} label="返回常量" set={setResult}/>
        </div>}
      {signature && <>
        <div className="signature-heading">
          <span>入口</span>
          <Tool title="添加入口" onClick={() => {
            setInputs([...inputs, { key: nextKey, name: '', type: 'float', optional: false, default: '0' }])
            setNextKey(nextKey + 1)
          }}><Plus size={15}/></Tool>
        </div>
        {inputs.map((input, i) => <div className="signature-input" key={input.key}>
          <div className="signature-input-controls">
            <input aria-label={`入口 ${i + 1} 名称`} value={input.name}
              onChange={e => setInput(input.key, { name: e.target.value })} spellCheck={false} required/>
            <Selector title={`入口 ${i + 1} 类型`} value={input.type} options={options(scalarTypes, input.type)}
              onChange={type => setInput(input.key, { type, default: seed(type), optional: input.optional && scalarTypes.includes(type) })}/>
            <Tool title={`移除入口 ${input.name || i + 1}`} onClick={() => setInputs(inputs.filter(other => other !== input))}>
              <Trash2 size={14}/>
            </Tool>
          </div>
          <div className="signature-field signature-default">
            <label className="signature-check">
              <input type="checkbox" checked={input.optional} disabled={!scalarTypes.includes(input.type)}
                onChange={e => setInput(input.key, { optional: e.target.checked })}/>默认值
            </label>
            {input.optional && <LiteralField type={input.type} value={input.default} label={`入口 ${i + 1} 默认值`}
              set={value => setInput(input.key, { default: value })}/>}
          </div>
        </div>)}
      </>}
      <div className="signature-actions">
        <Tool title="取消签名编辑" onClick={cancel}><X size={14}/><span>取消</span></Tool>
        <button type="submit"><Check size={14}/><span>{signature ? '保存签名' : '新建图'}</span></button>
      </div>
    </fieldset>
    {error && <p className="warn" role="alert">{error}</p>}
  </form>
}

export function SignatureEditor(props: Props) {
  const { project, graph } = props
  if (project.mode !== 'python' || project.diagnostics?.length) return null
  return <Editor key={`${project.version}:${graph?.id ?? ''}`} {...props}/>
}

function Editor({ graph, locked, patch }: Props) {
  const [mode, setMode] = useState<'new' | 'edit' | 'delete'>()
  const signature = (graph as (SourceGraph & { signature?: Signature }) | undefined)?.signature
  const cancel = () => setMode(undefined)
  return <div className="source-signature">
    <Fields title="图签名" extra={<div className="signature-actions">
      {signature && <Tool title="编辑图签名" disabled={locked || mode === 'edit'} onClick={() => setMode('edit')}><Pencil size={14}/></Tool>}
      <Tool title="同文件新建图" disabled={locked || mode === 'new'} onClick={() => setMode('new')}><Plus size={15}/></Tool>
      {signature && <Tool title="删除当前图" disabled={locked || mode === 'delete'} onClick={() => setMode('delete')}><Trash2 size={14}/></Tool>}
    </div>}>
      {mode === 'new' && <Form key="new" locked={locked} patch={patch} cancel={cancel}/>}
      {mode === 'edit' && signature && <Form key="edit" signature={signature} locked={locked} patch={patch} cancel={cancel}/>}
      {mode === 'delete' && signature && <div className="signature-confirm">
        <span>删除 <code>{signature.name}</code>？</span>
        <div className="signature-actions">
          <Tool title="取消删除" disabled={locked} onClick={cancel}><X size={14}/><span>取消</span></Tool>
          <Tool title="确认删除当前图" disabled={locked}
            onClick={() => patch({ op: 'graph_delete', graph: signature.name })}><Trash2 size={14}/><span>删除</span></Tool>
        </div>
      </div>}
      {!mode && signature && <div className="signature-summary">
        <div className="row"><code>{signature.name}</code><small>{signature.kind}</small></div>
        {signature.inputs.map(input => <div className="row" key={input.name}>
          <code>{input.name}</code><small title={input.default === undefined ? undefined : JSON.stringify(input.default)}>
            {input.type}{input.default !== undefined ? ` = ${JSON.stringify(input.default)}` : ''}
          </small>
        </div>)}
        <div className="row"><span>返回</span><code>{signature.output}</code></div>
      </div>}
    </Fields>
  </div>
}
