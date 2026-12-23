import { useState } from 'react'
import { SignatureEditor } from './SignatureEditor'
import { BranchEditor } from './BranchEditor'
import { ArrowDown, ArrowUp, CodeXml, CornerDownRight, ExternalLink, FileCode2, Replace, SlidersHorizontal, Workflow } from 'lucide-react'
import { Fields, Selector, Tool } from './kit'
import { SourceNodeIcon, sourceProvider, sourceProviders, sourceVisual } from './SourceNodeAppearance'
import { isNativeSource, type Call, type Parameter, type Patch, type Projection, type Scalar,
  type SourceGraph, type SourceNode } from './sourceModel'

function Value({ param: p, integer, commit }: { param: Parameter; integer: boolean; commit: (value: Scalar) => void }) {
  const [draft, setDraft] = useState<string>()
  const [error, setError] = useState('')
  if (p.editable === false || p.value === undefined) return <code>{String(p.value ?? '调用时指定')}</code>
  const choices = p.choices
  if (choices) return <Selector title={p.id} value={String(choices.indexOf(p.value))}
    options={choices.map((c, i) => [String(i), String(c)])} onChange={i => commit(choices[+i])}/>
  if (typeof p.value === 'boolean') return <button className="switch" role="switch" aria-label={p.id}
    aria-checked={p.value} onClick={() => commit(!p.value)}><i/></button>
  const numeric = typeof p.value === 'number'
  return <>
    <input type={numeric ? 'number' : 'text'} aria-label={p.id} value={draft ?? p.value}
      min={p.min} max={p.max} step={p.step ?? 'any'} spellCheck={false}
      onChange={e => { setDraft(e.target.value); setError('') }}
      onKeyDown={e => {
        if (e.key === 'Enter') e.currentTarget.blur()
        if (e.key === 'Escape') { setDraft(undefined); setError('') }
      }}
      onBlur={() => {
        if (draft === undefined) return
        if (integer && !/^-?\d+$/.test(draft)) {
          setError('请输入十进制整数')
          return
        }
        if (numeric && Number.isInteger(+draft) && !Number.isSafeInteger(+draft)) {
          setError('整数超出可精确编辑的范围')
          return
        }
        if (numeric && (!draft || !Number.isFinite(+draft) || +draft < (p.min ?? -Infinity) || +draft > (p.max ?? Infinity))) {
          setError(`允许范围：${p.min ?? '-∞'} ~ ${p.max ?? '∞'}`)
          return
        }
        const next = numeric ? +draft : draft
        setDraft(undefined)
        if (next !== p.value) commit(next)
      }}/>
    {error && <span className="warn" role="alert">{error}</span>}
  </>
}

type Props = {
  project: Projection; graph?: SourceGraph; node?: SourceNode; definition: boolean
  locked: boolean; patch: Patch; reveal: (line: number, parameter?: boolean) => void
  open: (id: string) => void; external: (id: string) => void; call?: Call
  selectedNode?: SourceNode; openDefinition?: (id: string, definition: boolean) => void
}
export function SourceInspector({ project, graph, node, definition, locked, patch, reveal, open, external, call,
  selectedNode, openDefinition }: Props) {
  const xml = project.mode === 'xml'
  const pins = node?.inputs.filter(p => p.type !== 'exec') ?? []
  const site = { graph: graph?.id, node: node?.id }
  const canMove = xml && (node?.canMoveUp || node?.canMoveDown)
  const canReplace = definition && node && selectedNode?.replacements?.includes(node.id)
  const insertionPins = definition && node ? selectedNode?.inputs.filter(pin => pin.insertions?.includes(node.id)) ?? [] : []
  return <div className="inspect-scroll">
    {project.mode === 'python' && !definition && (!node || node.kind === 'Entry') &&
      <SignatureEditor key={`${project.hash}:${graph?.id}`} project={project} graph={graph} locked={locked} patch={patch}/>}
    {project.mode === 'python' && graph && node && !definition && ['Return', 'Branch'].includes(node.kind) &&
      <BranchEditor key={`${project.hash}:${node.id}`} graph={graph.id} node={node} locked={locked} patch={patch}/>}
    {call && <Fields title="执行记录" extra={<small>{call.status || call.error}</small>}>
      <div className="inspect-name">{call.label}</div>
      {call.unmatched && <p className="pending">无法唯一定位到当前源码</p>}
      <pre>{JSON.stringify(call.values, null, 2)}</pre>
    </Fields>}
    {!node && !call && <Fields title="源码">
      <div className="inspect-name"><CodeXml size={17}/>{project.name}</div>
      <div className="row">蓝图<code>{project.graphs.length}</code></div>
      <div className="row">函数<code>{project.catalog?.length ?? 0}</code></div>
      <div className="row">SHA-256<code>{project.hash.slice(0, 12)}</code></div>
    </Fields>}
    {node && <div className="node-fields" key={`${project.version}:${graph?.id}:${node.id}`}>
      <Fields title={definition ? '函数定义' : '节点属性'} extra={
        <Tool title="跳转到源码" disabled={!openDefinition}
          onClick={() => openDefinition?.(node.id, definition)}><FileCode2/></Tool>}>
        <div className="inspect-name"><SourceNodeIcon node={node}/><span>{node.label}</span></div>
        <div className="row">类型<code>{sourceVisual(node).label}</code></div>
        <div className="row">来源<code>{sourceProviders[sourceProvider(node)]}</code></div>
        <div className="row"><span>{node.category || node.kind}</span><code>{node.function || node.id}</code></div>
        {node.binding && <div className="row source-origin">{isNativeSource(node) ? 'C++' : '模块'}
          <code title={node.binding}>{node.binding === 'C++' ? project.name : node.binding}</code></div>}
        {node.shared && <div className="row">导入状态<small>未导入</small></div>}
        {node.detail && <p className="detail">{node.detail}</p>}
        {node.ref && <button className="go-sub" onClick={() => open(node.ref!)}><CornerDownRight/>{node.ref}</button>}
        {node.externalRef && <button className="go-sub" onClick={() => external(node.id)}>
          <ExternalLink/>{node.externalRef}</button>}
        {node.pythonGraph && <button className="go-sub graph-link" title={`打开 Python 蓝图：${node.pythonGraph}`}
          onClick={() => external(node.id)}><Workflow/><span>打开 Python 蓝图</span></button>}
        {(canMove || !!node.replacements?.length) && <fieldset disabled={locked}>
          {canMove && <div className="row">
            同级执行顺序<div className="file-tools">
              <Tool title="上移节点" disabled={!node.canMoveUp} onClick={() => patch({ ...site, op: 'move', direction: 'up' })}><ArrowUp/></Tool>
              <Tool title="下移节点" disabled={!node.canMoveDown} onClick={() => patch({ ...site, op: 'move', direction: 'down' })}><ArrowDown/></Tool>
            </div>
          </div>}
          {!!node.replacements?.length && <Selector title="替换函数" value={node.function!}
            options={[node.function!, ...node.replacements].map(id => [id, id])}
            onChange={target => patch({ ...site, op: 'replace', target })}/>}
        </fieldset>}
      </Fields>
      {selectedNode && (canReplace || insertionPins.length > 0) && <Fields title={selectedNode.label}>
        <fieldset disabled={locked}>
          {canReplace && <Tool title="替换所选节点" className="library-use"
            onClick={() => patch({ ...site, node: selectedNode.id, op: 'replace', target: node.id })}>
            <Replace/>替换所选节点
          </Tool>}
          {insertionPins.length > 0 && <Selector title="插入所选节点的输入" value=""
            options={[['', '插入到输入…'], ...insertionPins.map((p): [string, string] => [p.id, p.label])]}
            onChange={port => {
              if (port) patch({ ...site, node: selectedNode.id, op: 'insert', port, target: node.id })
            }}/>}
        </fieldset>
      </Fields>}
      {node.params.length > 0 && <Fields title={xml ? '端口与黑板' : definition ? '默认参数' : '参数'}
        extra={<SlidersHorizontal size={14}/>}>
        <fieldset disabled={locked}>{node.params.map(p => <div className="source-param" key={p.id}>
          <div className="row"><span title={p.id}>{p.label}{p.unit ? ` (${p.unit})` : ''}</span>
            {p.line && <Tool title={`跳转到 ${p.id}`} onClick={() => reveal(p.line!, true)}><ExternalLink/>L{p.line}</Tool>}
            {typeof p.value === 'string' && /^\{[^}]+\}$/.test(p.value) && <small>黑板</small>}
          </div>
          <Value param={p} integer={pins.some(pin => pin.id === p.id && pin.type === 'int')}
            commit={value => patch({ ...site, op: definition ? 'default' : 'param', param: p.id, value })}/>
        </div>)}</fieldset>
      </Fields>}
      {pins.length > 0 && <Fields title="输入">
        <fieldset disabled={locked}>{pins.map(p => {
          const link = graph?.links.find(([, , dst, port]) => dst === node.id && port === p.id)
          const sources = p.sources ?? []
          const selected = sources.findIndex(([a, b]) => a === link?.[0] && b === link[1])
          return <div className="pin-edit" key={p.id}>
            <div className="row"><span>{p.label}</span><code>{p.type}</code></div>
            {!!sources.length && <Selector title={`连接 ${p.id}`} value={String(selected)}
              options={[...(selected < 0 ? [['-1', '常量'] as [string, string]] : []),
                ...sources.map(([, , name], i): [string, string] => [String(i), name])]}
              onChange={i => {
                const [source, output] = sources[+i]
                patch({ ...site, op: 'connect', port: p.id, source, output })
              }}/>}
            {!!p.insertions?.length && <Selector title={`插入 ${p.id}`} value=""
              options={[['', '插入节点…'], ...p.insertions.map((id): [string, string] => [id, id])]}
              onChange={target => { if (target) patch({ ...site, op: 'insert', port: p.id, target }) }}/>}
          </div>
        })}</fieldset>
      </Fields>}
      {node.outputs.some(p => p.type !== 'exec') && <Fields title="输出">
        {node.outputs.filter(p => p.type !== 'exec').map(p =>
          <div className="row" key={p.id}><span>{p.label}</span><code>{p.type}</code></div>)}
      </Fields>}
    </div>}
  </div>
}
