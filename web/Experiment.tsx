import { useEffect, useMemo, useRef, useState } from 'react'
import { CircleStop, Download, FileJson, FlaskConical, FolderOpen, RefreshCw, RotateCcw, Send, X } from 'lucide-react'
import { analyze, intentLabel, readScenario } from '../lab/index.cjs'
import { navigationStart, reward } from '../lab/recipe.cjs'
import { download } from './format'
import { inIDE, request } from './host'
import { Numeric, Selector, Tool } from './kit'
import './experiment.css'

type Scenario = ReturnType<typeof readScenario>
type Job = {
  id: string; name: string; state: string; externalId?: string; backend: string; reason?: string; createdAt: string
  progress?: { iteration: number; budget: number; success: number; collision: number; stage: number; meanReturn: number; signal: string }
}
const states: Record<string, string> = { queued: '已排队', running: '运行中', cancelling: '取消中',
  cancelled: '已取消', failed: '失败', unknown: '状态未知', succeeded: '已完成' }
const display = (x: number | null) => x == null ? '—' : String(+x.toFixed(4))
const aoFields = { progress_weight: '前进', goal_weight: '到达目标', collision_weight: '碰撞', timeout_weight: '超时' }
const active = (job: Job) => !['succeeded', 'cancelled', 'failed'].includes(job.state)
type Term = { label: string; samples: number; value: number | null; baseline: number | null; proposed: number | null }

function Jobs({ focus }: { focus: string }) {
  const [jobs, setJobs] = useState<Job[]>([])
  const [selected, select] = useState(focus)
  const [refresh, reload] = useState(0)
  const [log, setLog] = useState('')
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  const job = jobs.find(j => j.id === selected) ?? (!selected ? jobs[0] : undefined)
  useEffect(() => {
    let stopped = false, timer: number
    async function update() {
      try {
        const rows = await request<Job[]>('experiments')
        if (stopped) return
        setJobs(rows)
        const id = selected || rows[0]?.id
        const output = id ? await request<string>('experimentLog', { id }) : ''
        if (stopped) return
        setLog(output)
        fail('')
        if (rows.some(active)) timer = window.setTimeout(update, rows.some(j => active(j) && j.backend === 'slurm') ? 12000 : 1600)
      } catch (e) { if (!stopped) fail(String(e)) }
    }
    update()
    return () => { stopped = true; clearTimeout(timer) }
  }, [selected, refresh])
  async function act(method: string) {
    if (!job) return
    setBusy(true)
    try { await request(method, { id: job.id }); reload(x => x + 1) }
    catch (e) { fail(String(e)) } finally { setBusy(false) }
  }
  const p = job?.progress
  return <>
    <div className="experiment-line">
      {jobs.length ? <Selector title="选择作业" value={job?.id ?? ''} options={jobs.map(j =>
        [j.id, `${j.name} · ${j.backend} · ${j.externalId || j.id.slice(0, 8)}`])}
        onChange={id => { select(id); setLog('') }}/> : <span>暂无作业</span>}
      <span className="spacer"/>
      {job && <><b className={job.state === 'failed' ? 'danger' : ''}>{states[job.state]}</b>
        <Tool title="打开作业文件" disabled={busy} onClick={() => act('experimentFile')}><FileJson/></Tool>
        {active(job) && <Tool title="取消作业" disabled={busy || job.state === 'cancelling' || (job.backend === 'slurm' && !job.externalId)}
          onClick={() => act('cancelExperiment')}><CircleStop/></Tool>}</>}
      <Tool title="刷新作业" onClick={() => reload(x => x + 1)}><RefreshCw/></Tool>
    </div>
    {job && <small>{new Date(job.createdAt).toLocaleString()} · {job.id}</small>}
    {job?.reason && <p className="warn">{job.reason}</p>}
    {error && <p className="warn">{error}</p>}
    {p && <><div className="experiment-line">迭代 {display(p.iteration)} / {display(p.budget)} · 课程 {display(p.stage)}
      <span>回报 {display(p.meanReturn)}</span><span>成功率 {display(p.success)}</span><span>碰撞率 {display(p.collision)}</span>
    </div><p>{p.signal}</p></>}
    {job && <pre className="job-log">{log || '等待日志…'}</pre>}
  </>
}

export function Experiment({ snapshot: initial, close }: { snapshot?: Scenario; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const [snapshot, setSnapshot] = useState(initial)
  const [tab, setTab] = useState('score')
  const [reason, setReason] = useState(initial?.reason ?? '')
  const [proposed, setProposed] = useState<Record<string, number>>(initial?.proposed ?? {})
  const [backend, setBackend] = useState('local')
  const [options, setOptions] = useState({ seed: 42, iterations: 10, environments: 64, reward: { ...reward } })
  const [focus, setFocus] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  const scenario = useMemo(() => snapshot && ({ ...snapshot, reason, proposed }), [snapshot, reason, proposed])
  const analysis = useMemo(() => {
    if (!scenario) return {}
    try { return { result: analyze(scenario) } }
    catch (e) { return { error: String(e) } }
  }, [scenario])
  const result = analysis.result
  const target = useMemo(() => snapshot && navigationStart(snapshot.frames), [snapshot])
  const last = snapshot?.frames.at(-1)
  async function load(input?: File) {
    setBusy(true)
    try {
      const text = input ? await input.text() : await request<string | null>('importExperiment')
      if (text === null) return
      const saved = readScenario(JSON.parse(text))
      setSnapshot(saved)
      setProposed(saved.proposed)
      setReason(saved.reason ?? '')
      setTab('score')
      fail('')
    } catch (e) { fail(`导入失败：${e}`) } finally { setBusy(false) }
  }
  async function submit() {
    if (!scenario) return
    setBusy(true); fail('')
    try {
      const job = await request<Job | null>('submitExperiment', { scenario, task: tab, backend, options })
      if (job) { setFocus(job.id); setTab('jobs') }
    } catch (e) { fail(String(e)) } finally { setBusy(false) }
  }
  async function exportScene() {
    if (!scenario || !last) return
    const file = `tick-${last.tick}.scenario.json`
    if (!inIDE) { download(file, scenario); return }
    setBusy(true); fail('')
    try { await request('export', { file, contents: scenario }) }
    catch (e) { fail(`导出失败：${e}`) } finally { setBusy(false) }
  }
  const terms = Object.entries(result?.terms ?? {}) as [string, Term][]
  return <dialog ref={dialog} className="experiment" aria-label="实验工作台" onCancel={close} onKeyDown={e => e.stopPropagation()}>
    <div className="experiment-line"><FlaskConical size={17}/><strong>实验工作台</strong>
      {snapshot && last && <span>{snapshot === initial ? snapshot.source : '已导入'} · Tick {last.tick} · {snapshot.frames.length} 帧</span>}
      <span className="spacer"/>
      <input type="file" hidden ref={file} accept=".scenario.json,application/json" onChange={e => {
        const chosen = e.target.files?.[0]
        if (chosen) load(chosen)
        e.target.value = ''
      }}/>
      <Tool title="导入实验场景" disabled={busy} onClick={() => inIDE ? load() : file.current?.click()}><FolderOpen/></Tool>
      <Tool title="导出实验场景" disabled={!result || busy} onClick={exportScene}><Download/></Tool>
      <Tool title="关闭实验" onClick={close}><X/></Tool></div>
    <div className="tabs">{(inIDE ? [['score','奖励诊断'], ['t2_ao','AO 训练'], ['jobs','作业']] : [['score','奖励诊断']]).map(([id, label]) =>
      <button key={id} className={tab === id ? 'active' : ''} disabled={busy} onClick={() => { setTab(id); fail('') }}>{label}</button>)}</div>
    <div className="experiment-body">
      {tab === 'jobs' ? <Jobs focus={focus}/> : !snapshot || !last ? <p>尚未选择失败帧或导入实验场景。</p> : <>
        <input className="rename" aria-label="失败标记" value={reason} placeholder="失败标记，例如：绕球后未触球"
          onChange={e => setReason(e.target.value)}/>
        {!result ? <><p role="alert">{analysis.error}</p><button onClick={() => setProposed(snapshot.proposed)}>恢复提案</button></>
        : tab === 'score' ? <>
          <div className="experiment-line"><span>同轨迹重评分</span>
            <span>基线 <b>{display(result.baseline)}</b></span><span>提案 <b>{display(result.proposed)}</b></span>
            <span>差值 <b>{display(result.delta)}</b></span><span className="spacer"/>
            <Tool title="将权重恢复为基线" onClick={() => setProposed({ ...snapshot.baseline })}><RotateCcw/></Tool>
          </div>
          <div className="reward-scroll"><table><thead><tr>
            {['离线指标','观测量','基线权重','提案权重','基线分','提案分'].map(k => <th key={k}>{k}</th>)}
          </tr></thead><tbody>{terms.map(([k, term]) => <tr key={k}>
            <td>{term.label}</td><td>{display(term.value)}</td><td>{snapshot.baseline[k as keyof typeof snapshot.baseline]}</td>
            <td><Numeric title={`提案 ${k}`} value={proposed[k]} onChange={x => setProposed({ ...proposed, [k]: x })}/></td>
            <td>{display(term.baseline)}</td><td>{display(term.proposed)}</td>
          </tr>)}</tbody></table></div>
          <p>计分意图（{intentLabel(snapshot)}）：{String(result.failure.intent || '未知')} · 最后记录节点：{String(last.terminal || '—')}</p>
          {result.checkpoints.rows.length > 0 && <p className="note">{result.checkpoints.signal}</p>}
          <p>最近球距 {display(result.diagnostics.closest)} m · 由近转远 {result.diagnostics.reversals} 次 · 仅比较已记录轨迹，未改变 AO 奖励。</p>
          {result.warnings.map((w: string) => <p key={w} className="note">{w}</p>)}
        </> : <>
          <p role={target ? undefined : 'status'}>{target ? `起点 Tick ${target.tick} · 距离 ${display(target.distance)} m · 方位 ${display(target.bearing)} rad`
            : '本段没有 1 m 外的 PLAY 相机观测，无法派生 AO 目标。'}</p>
          <p>t2_ao · 重建起始目标，朝向归零，障碍物和课程由训练环境生成。以下权重作用于 AO 任务奖励。</p>
          <div className="ao-grid">{([['iterations','PPO 更新次数'], ['environments','并行环境'], ['seed','种子']] as const).map(([k, name]) =>
            <div className="row" key={k}>{name}<Numeric title={name} value={options[k]} step={1} min={k === 'seed' ? 0 : 1}
              onChange={value => setOptions({ ...options, [k]: value })}/></div>)}</div>
          <div className="ao-grid">{(Object.keys(aoFields) as (keyof typeof aoFields)[]).map(k =>
            <div className="row" key={k}>{aoFields[k]}<Numeric title={k} value={options.reward[k]}
              onChange={value => setOptions({ ...options, reward: { ...options.reward, [k]: value } })}/></div>)}</div>
        </>}
      </>}
      {error && <p className="warn" role="alert">{error}</p>}
    </div>
    {inIDE && tab !== 'jobs' && <div className="experiment-line actions">
      <Selector title="作业后端" value={backend} onChange={setBackend} options={[['local','本机'],['slurm','Slurm']]}/>
      <span className="spacer"/><button className="run-btn" disabled={busy || !result || (tab === 't2_ao' && !target)} onClick={submit}>
        <Send/>{busy ? '提交中…' : tab === 'score' ? '提交重算' : '提交训练'}</button>
    </div>}
  </dialog>
}
