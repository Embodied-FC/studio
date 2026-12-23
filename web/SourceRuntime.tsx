import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Info, Link, Play, Square, Unlink } from 'lucide-react'
import { Tool } from './kit'
import { engaged, phaseLabel, type RuntimeState, type RuntimeTarget, type TargetId } from './runtimeModel'

export type RuntimeRequest = 'runtimeStart' | 'runtimeAttach' | 'runtimeStop'
const defaultTargets: [TargetId, string][] = [
  ['offline', 'Offline'], ['booster', 'Booster'], ['ros2', 'ROS 2']
]
export function SourceRuntime({ targets, state, selected, select, blocked, pending, attached, run }: {
  targets?: RuntimeTarget[]; state?: RuntimeState; selected: TargetId; select: (target: TargetId) => void
  blocked: boolean; pending: RuntimeRequest | ''; attached: boolean; run: (method: RuntimeRequest) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const caps = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const target = targets?.find(t => t.id === selected)
  const working = engaged(state)
  const label = state ? (state.paused && working ? '进程已暂停' : phaseLabel[state.phase]) : targets ? '空闲' : '等待宿主'
  const status = `${pending && !working ? (pending === 'runtimeAttach' ? '正在请求附加' : '正在请求启动') : label}${state?.pid ? ` · PID ${state.pid}` : ''}`
  const canStop = state?.phase === 'starting' || state?.phase === 'running' || state?.phase === 'attached'
  const canDetach = attached || state?.mode === 'attach' || state?.phase === 'attached'
  const availability = target?.reason || target?.detail
  const entries = targets?.map(({ id, label }) => [id, label] as const) ?? defaultTargets
  const launch = selected === 'roboverse' ? '部署并调试' : '启动调试'
  useEffect(() => {
    if (!expanded) return
    const outside = (event: PointerEvent) => {
      if (!caps.current?.contains(event.target as Node)) setExpanded(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setExpanded(false); trigger.current?.focus() }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [expanded])
  return <div className="runtime-tools" role="group" aria-label="运行控制">
    <label className="select runtime-target">
      <select aria-label="运行目标" value={selected} disabled={working || !!pending}
        onChange={e => select(e.target.value as TargetId)}>
        {entries.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select><ChevronDown size={13}/>
    </label>
    {working || pending ? <Tool title={canDetach ? '分离进程' : '停止运行'} className="run-btn release"
      disabled={!canStop || pending === 'runtimeStop'} onClick={() => run('runtimeStop')}>
      {canDetach ? <Unlink/> : <Square/>}<span>{canDetach ? '分离' : '停止'}</span>
    </Tool> : <>
      <Tool title={launch} className="run-btn" disabled={blocked || !target?.launch} onClick={() => run('runtimeStart')}>
        <Play fill="currentColor"/><span>{launch}</span>
      </Tool>
      <Tool title="附加进程" className="compile" disabled={blocked || !target?.attach} onClick={() => run('runtimeAttach')}>
        <Link/><span>附加进程</span>
      </Tool>
    </>}
    <div className="runtime-caps" ref={caps}>
      <button ref={trigger} type="button" aria-label="运行能力" title="运行能力"
        aria-expanded={expanded} aria-controls="runtime-capabilities" onClick={() => setExpanded(!expanded)}><Info size={16}/></button>
      {expanded && <div id="runtime-capabilities" className="runtime-capability-list"
        role="region" aria-label="运行能力">
        <strong>{target?.label ?? defaultTargets.find(([id]) => id === selected)?.[1]}</strong>
        {target ? <dl>{([['观测', target.observe], ['控制', target.control], ['暂停', target.pause], ['调试', target.debug]] as const)
          .map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value || '不可用'}</dd></div>)}</dl>
          : <p>{targets ? '此目标未配置' : '正在读取宿主能力'}</p>}
        {availability && <p>{availability}</p>}
      </div>}
    </div>
    <div className={`runtime-status phase-${state?.phase ?? 'idle'}`} role="status" aria-label="运行状态"
      title={state?.detail ? `${status} · ${state.detail}` : status}>
      <i className="dot"/><span>{status}{state?.detail && <small>{state.detail}</small>}</span>
    </div>
  </div>
}
