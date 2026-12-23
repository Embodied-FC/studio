'use strict'

const studio = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null
const $ = id => document.getElementById(id)
const workbench = window.taskWorkbench
const text = (id, value) => { if ($(id).textContent !== value) $(id).textContent = value }
const number = (value, digits = 0) => Number.isFinite(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: digits }) : '—'
const percent = value => Number.isFinite(value) ? `${number(value * 100, 1)}%` : '—'
const hasNumber = Number.isFinite
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const timestamp = value => { const date = new Date(value || ''); return Number.isFinite(date.getTime()) ? dateFormat.format(date) : '—' }
const taskNames = { 't2/walk': '行走', 't2/dribble': '运球' }
const runTaskName = run => run.taskSource?.name || taskNames[run.task] || run.task
const statusNames = { running: '运行中', canceling: '正在取消', succeeded: '已完成', failed: '失败', canceled: '已取消', interrupted: '已中断' }
const statusOf = job => statusNames[job?.status] || '未知状态'
const jobName = job => ({
  train: '训练', evaluate: job.options?.target === 'arena' ? 'Arena 评估' : 'Lab 评估',
  export: '导出装队', match: '球队试跑', importSkill: '导入技能', bindSkill: '绑定蓝方 1 号', matchTeam: 'Arena 试跑',
})[job.kind] || '作业'
const activity = job => job.status === 'running' || job.status === 'canceling'
const jobsOf = run => [run.train, ...(run.evaluations || []), run.export, run.exportAttempt, ...(run.matches || [])].filter(Boolean)
const latest = jobs => jobs.reduce((recent, job) => !recent || (job.startedAt || '') >= (recent.startedAt || '') ? job : recent, undefined)
const metricDefs = {
  mean_reward: { title: '平均训练回报', subtitle: '最近回合的平均累计奖励', value: value => number(value, 2) },
  success_rate: { title: '训练成功率', subtitle: '最近已结束回合中达成目标的比例', value: percent },
  fall_rate: { title: '训练摔倒率', subtitle: '最近回合中因摔倒终止的比例', value: percent },
  steps_per_second: { title: '训练吞吐', subtitle: '采样间隔中每秒处理的环境步数', value: value => number(value, 1) },
}

let snapshot = null
let selectedRunId = studio?.getState()?.selectedRunId || null
let selectedLogId = null
let metricName = 'mean_reward'
let chartSignature = ''
let historySignature = ''
let logSignature = ''
let pending = null
let dialogAction = null
let selectedSkillJobId
const views = ['blueprint', 'runs', 'skills']
const restoredView = studio?.getState()?.centerView
let centerView = views.includes(restoredView) ? restoredView : 'blueprint'

const selectedRun = () => snapshot?.runs.find(run => run.id === selectedRunId)
const skillJobs = () => snapshot?.skillJobs || []
const allJobs = () => [...(snapshot?.runs.flatMap(jobsOf) || []), ...skillJobs()]
const activeJob = () => allJobs().find(job => job.id === snapshot?.activeJobId) || allJobs().find(activity)
const busy = () => !!(pending || snapshot?.activeJobId || activeJob())
const recentTeam = () => skillJobs().find(job => job.kind === 'bindSkill' && job.status === 'succeeded')
const skillRequest = () => ['importSkill', 'bindSkill', 'matchTeam'].includes(pending?.type)
const observation = run => {
  const points = Array.isArray(run?.train?.metrics) ? run.train.metrics : []
  const invocationIndex = points.findLastIndex(point => point.event === 'start')
  return invocationIndex < 0 ? points : points.slice(invocationIndex)
}

function notify(message) {
  text('notice-text', message || '')
  $('notice').hidden = !message
}

function post(message) {
  if (!studio) return
  notify('')
  studio.postMessage(message)
}

function request(message, opensPicker = false) {
  if (!studio || pending || !snapshot) return
  const knownIds = new Set(allJobs().map(job => job.id))
  const timeout = opensPicker ? undefined : window.setTimeout(() => {
    pending = null
    render()
    post({ type: 'refresh' })
    notify('Studio 未确认请求。已请求刷新作业状态。')
  }, 15000)
  pending = { type: message.type, knownIds, jobId: message.jobId, timeout }
  render()
  post(message)
}

function clearPending() {
  if (!pending) return
  window.clearTimeout(pending.timeout)
  pending = null
}

function selectRun(id) {
  if (selectedRunId !== id) selectedLogId = null
  selectedRunId = id
  persistView()
}

function persistView() {
  studio?.setState({ selectedRunId, centerView })
}

function showView(view, focus = false) {
  centerView = view
  for (const name of views) {
    $(`${name}-view`).setAttribute('aria-pressed', String(name === view))
    $(`${name}-page`).hidden = name !== view
  }
  persistView()
  if (view === 'runs') renderChart(selectedRun())
  if (view === 'skills' && snapshot?.skills?.status !== 'loading') post({ type: 'skills.refresh' })
  if (focus) $(`${view}-view`).focus()
}

window.addEventListener('message', ({ data }) => {
  if (data && workbench.receive(data)) return
  if (data?.type === 'navigate' && views.includes(data.view)) return showView(data.view, true)
  if (data?.type === 'skill.cancelled') {
    clearPending()
    render()
    return
  }
  if (data?.type === 'error' && studio) {
    if (typeof data.action === 'string' && data.action.startsWith('task.')) return
    clearPending()
    notify(data.message || 'Studio 无法执行该操作。')
    render()
  }
  if (data?.type !== 'state' || !Array.isArray(data.runs)) return
  const isFirst = !snapshot
  snapshot = data
  const jobs = allJobs()
  if (pending) {
    const newJob = jobs.find(job => !pending.knownIds.has(job.id))
    const cancelled = pending.type === 'cancel' && jobs.find(job => job.id === pending.jobId)?.status !== 'running'
    if (cancelled || newJob) {
      if (newJob) {
        if (skillJobs().includes(newJob)) selectedSkillJobId = newJob.id
        else {
          selectRun(data.runs.find(run => jobsOf(run).includes(newJob))?.id)
          selectedLogId = newJob.id
        }
      }
      clearPending()
    }
  }
  if (!selectedRun()) {
    const selected = (isFirst && data.runs.find(run => jobsOf(run).some(job => job.id === data.activeJobId))) || data.runs[0]
    selectRun(selected?.id ?? null)
  }
  workbench.render(data.task)
  render()
})

function render() {
  const run = selectedRun()
  const active = activeJob()
  const trainingActive = active && !skillJobs().includes(active) ? active : undefined
  const ready = !!(snapshot && studio)
  text('host-label', studio ? (snapshot ? 'Studio 已连接' : '连接 Studio') : '浏览器预览')
  $('host').classList.toggle('connected', ready)
  const project = snapshot?.project
  text('workspace-name', project?.name || '')
  $('workspace').hidden = !project?.name
  $('workspace').title = project?.path || ''
  $('refresh').disabled = !studio
  $('run-activity').hidden = !trainingActive && (!pending || skillRequest() || !!active)
  renderTrainingTask()
  $('reveal').disabled = !run || !ready
  $('resume').hidden = !ready || !run?.canResume
  $('resume').disabled = busy()
  $('cancel').hidden = !ready || !trainingActive || trainingActive.cancelable === false
  $('cancel').disabled = !!pending || trainingActive?.status === 'canceling'
  text('cancel-label', trainingActive?.status === 'canceling' || pending?.type === 'cancel' ? '正在取消' : '取消作业')
  $('cancel').title = trainingActive ? `${jobName(trainingActive)} · ${trainingActive.id}` : ''
  renderMonitor(run, active)
  renderHistory(run)
  renderPipeline(run, ready)
  renderSkills(ready, active)
}

function renderMonitor(run, active) {
  const jobs = run ? jobsOf(run) : []
  const statusJob = jobs.includes(active) ? active : latest(jobs) || run?.train
  text('monitor-chip', statusJob ? `${jobName(statusJob)} · ${statusOf(statusJob)}` : '未选择运行')
  $('monitor-chip').dataset.status = statusJob?.status || ''
  $('monitor-chip').title = statusJob?.error || run?.id || ''
  const samples = observation(run)
  const point = samples.at(-1)
  const speed = samples.findLast(item => hasNumber(item.steps_per_second))?.steps_per_second
  text('stat-steps', number(point?.steps))
  text('stat-target', hasNumber(point?.target_steps) || hasNumber(run?.options?.steps) ? `目标 ${number(point?.target_steps ?? run.options.steps)}` : '等待运行')
  text('stat-reward', number(point?.mean_reward, 2))
  text('stat-window', point?.episode_window ? `最近 ${number(point.episode_window)} 回合` : '按已完成回合')
  text('stat-fall', percent(point?.fall_rate))
  text('stat-episodes', hasNumber(point?.episodes) ? `完成 ${number(point.episodes)} 回合` : '按已完成回合')
  text('stat-speed', number(speed, 1))
  for (const id of ['stat-steps', 'stat-reward', 'stat-fall', 'stat-speed']) $(id).title = $(id).textContent
  const steps = point?.steps - point?.start_steps
  const target = point?.target_steps - point?.start_steps
  const hasProgress = hasNumber(steps) && hasNumber(target) && target > 0
  $('progress-block').hidden = !hasProgress
  if (hasProgress) {
    const ratio = Math.max(0, Math.min(1, steps / target))
    $('progress-bar').value = ratio * 100
    text('progress-text', percent(ratio))
  }
  renderChart(run, samples)
  renderLogs(jobs, statusJob)
}

const svgNS = 'http://www.w3.org/2000/svg'
function svgNode(name, attrs, value) {
  const element = document.createElementNS(svgNS, name)
  for (const [key, item] of Object.entries(attrs)) element.setAttribute(key, item)
  if (value != null) element.textContent = value
  return element
}

function renderChart(run, samples = observation(run)) {
  const metric = metricDefs[metricName]
  const points = samples.filter(point => hasNumber(point.steps) && hasNumber(point[metricName]))
  const chart = $('chart')
  const plot = $('plot')
  const width = chart.clientWidth
  const height = chart.clientHeight
  text('chart-title', metric.title)
  text('chart-subtitle', metric.subtitle)
  $('chart-empty').hidden = points.length > 0
  plot.toggleAttribute('hidden', !points.length)
  chart.classList.toggle('has-data', points.length > 0)
  if (!points.length) {
    const remote = run?.options?.compute && run.options.compute !== 'local'
    const error = run?.train?.metricsError
    text('chart-empty-title', error ? '无法读取训练指标' : remote ? '远程训练未提供实时指标' : run ? '暂无此项指标' : '暂无训练数据')
    text('chart-empty-copy', error || (remote ? '可在作业日志中检查远程命令输出。' : run ? '图表只显示 Lab 已记录的实际采样。' : studio ? '启动训练后，这里会显示实际采样的指标。' : '请在 EFC Studio 中启动训练和查看实时指标。'))
    chartSignature = ''
    if (plot.childNodes.length) plot.replaceChildren()
    return
  }
  if (width < 80 || height < 50) return
  const signature = JSON.stringify([metricName, width, height, run?.id, points.map(point => [point.steps, point[metricName]])])
  if (signature === chartSignature) return
  chartSignature = signature
  const left = Math.min(58, Math.max(42, width / 6)), right = width - 14, top = 12, bottom = height - 24
  const values = points.map(point => point[metricName])
  const min = Math.min(...values), max = Math.max(...values)
  const spread = max - min || Math.max(.1, Math.abs(max) * .2)
  const minY = metricName.endsWith('_rate') ? 0 : min - spread * .16
  const maxY = metricName.endsWith('_rate') ? 1 : max + spread * .16
  const minX = Math.min(samples[0]?.start_steps ?? points[0].steps, points[0].steps)
  const maxX = Math.max(minX + 1, samples.at(-1)?.steps ?? points.at(-1).steps, points.at(-1).steps)
  const xpos = step => left + (step - minX) / (maxX - minX) * (right - left)
  const ypos = value => bottom - (value - minY) / (maxY - minY) * (bottom - top)
  const nodes = []
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
  for (let index = 0; index <= 4; index++) {
    const fraction = index / 4
    const y = top + fraction * (bottom - top)
    const val = maxY - fraction * (maxY - minY)
    nodes.push(svgNode('line', { x1: left, x2: right, y1: y, y2: y, class: 'axis-rule' }))
    nodes.push(svgNode('text', { x: left - 8, y: y + 3, 'text-anchor': 'end', class: 'axis-label' }, metricName.endsWith('_rate') ? percent(val) : Math.abs(val) >= 1000 ? compact.format(val) : number(val, Math.min(6, Math.max(2, Math.ceil(-Math.log10((maxY - minY) / 4)))))))
  }
  const ticks = Math.min(Math.max(1, Math.floor((right - left) / 122)), 5, maxX - minX)
  for (let index = 0; index <= ticks; index++) {
    const val = Math.round(minX + index * (maxX - minX) / ticks)
    const x = xpos(val)
    nodes.push(svgNode('line', { x1: x, x2: x, y1: top, y2: bottom, class: 'axis-rule' }))
    nodes.push(svgNode('text', { x, y: bottom + 15, 'text-anchor': !index ? 'start' : index === ticks ? 'end' : 'middle', class: 'axis-label' }, number(val)))
  }
  const path = points.map((point, index) => `${index ? 'L' : 'M'}${xpos(point.steps)},${ypos(point[metricName])}`).join(' ')
  if (points.length > 1) {
    nodes.push(svgNode('path', { d: `${path} L${xpos(points.at(-1).steps)},${bottom} L${xpos(points[0].steps)},${bottom} Z`, class: 'plot-area' }))
    nodes.push(svgNode('path', { d: path, class: 'plot-line' }))
  }
  const last = points.at(-1)
  const value = `${number(last.steps)} 步 · ${metric.value(last[metricName])}`
  const lastDot = svgNode('circle', { cx: xpos(last.steps), cy: ypos(last[metricName]), r: 3.8, class: 'plot-point' })
  lastDot.append(svgNode('title', {}, value))
  nodes.push(lastDot)
  plot.setAttribute('aria-label', `${metric.title}曲线，最后采样：${value}`)
  plot.setAttribute('viewBox', `0 0 ${width} ${height}`)
  plot.replaceChildren(...nodes)
}

function renderLogs(jobs, newest) {
  const select = $('job-select')
  const options = [...jobs].sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''))
  const signature = JSON.stringify(options.map(job => [job.id, jobName(job), job.status]))
  if (signature !== logSignature || !select.options.length) {
    logSignature = signature
    select.replaceChildren(...(options.length ? options.map(job => new Option(`${jobName(job)} · ${statusOf(job)}`, job.id)) : [new Option('无作业', '')]))
  }
  select.disabled = !options.length
  const job = options.find(item => item.id === selectedLogId) || newest
  select.value = job?.id || ''
  const output = $('log-text')
  const tailing = output.scrollTop + output.clientHeight >= output.scrollHeight - 28
  const logs = typeof job?.logs === 'string' ? job.logs.trimEnd() : ''
  const error = typeof job?.error === 'string' && job.error && !logs.includes(job.error) ? job.error : ''
  const compute = selectedRun()?.options?.compute
  const remote = job?.kind === 'train' && compute && compute !== 'local'
  const content = [logs, error].filter(Boolean).join('\n\n') || (job ? (remote && activity(job) ? '等待远程命令返回。当前未接入远端实时输出。' : '此作业暂无日志。') : '选择一条运行查看日志。')
  if (output.textContent !== content) {
    output.textContent = content
    if (tailing) output.scrollTop = output.scrollHeight
  }
}

function element(tag, className, value) {
  const item = document.createElement(tag)
  if (className) item.className = className
  if (value != null) item.textContent = value
  return item
}

function fillSelect(select, options, selected, empty) {
  const signature = JSON.stringify([options, empty])
  if (select.dataset.options !== signature) {
    select.dataset.options = signature
    select.replaceChildren(...(options.length ? options : [['', empty]]).map(([value, label]) => {
      const option = element('option', '', label)
      option.value = value
      return option
    }))
  }
  select.value = options.some(([id]) => selected === id) ? selected : options[0]?.[0] || ''
}

function renderSkills(ready, active) {
  const catalog = snapshot?.skills
  const skills = catalog?.items || []
  const jobs = skillJobs()
  const skillActive = jobs.includes(active)
  const assetRequest = skillRequest()
  const select = $('skill-select')
  fillSelect(select, skills.map(skill => [skill.sha256, `${skill.name} · ${skill.sha256.slice(0, 12)}`]),
    select.value, '尚无技能')
  text('skill-catalog-status', catalog?.status === 'error' ? catalog.error :
    catalog?.status === 'loading' ? '正在读取项目技能库…' : catalog?.status === 'ready'
      ? (skills.length ? `${skills.length} 个已导入技能` : '可导入已有技能包，或在「训练与评估」中导出行走策略。')
      : '等待加载项目技能库。')
  const disabled = !ready || busy()
  select.disabled = !ready || !skills.length
  $('skill-import').disabled = disabled
  $('skill-graph').disabled = !ready || !select.value
  $('skill-bind').disabled = disabled || catalog?.status !== 'ready' || !select.value
  const team = recentTeam()
  $('skill-match').disabled = disabled || !team
  $('skill-match-choose').disabled = disabled
  text('skill-team-status', team ? `最近装队：${team.options.name}` : '选择当前项目中已有的球队配置。')
  $('skill-activity').hidden = !skillActive && !assetRequest
  $('skill-cancel').hidden = !skillActive || !active.cancelable
  $('skill-cancel').disabled = !!pending || active?.status === 'canceling'

  const jobSelect = $('skill-job-select')
  fillSelect(jobSelect, jobs.map(job => [job.id, `${jobName(job)} · ${job.options?.name || ''} · ${timestamp(job.startedAt)}`]),
    selectedSkillJobId, '尚无作业')
  jobSelect.disabled = !jobs.length
  const job = jobs.find(item => item.id === jobSelect.value)
  const status = $('skill-job-status')
  status.hidden = !job && !assetRequest
  status.dataset.status = job?.status || ''
  text(status.id, assetRequest ? '等待文件选择或确认' : job ? statusOf(job) : '')
  text('skill-job-result', job?.error || (job?.status === 'succeeded'
    ? job.kind === 'matchTeam' ? results(job, 'match') : `已完成 · ${job.result?.name || job.options?.name || ''}`
    : job ? `${jobName(job)} · ${statusOf(job)}` : '导入、绑定和试跑的状态会显示在这里。'))
  $('skill-report').hidden = job?.kind !== 'matchTeam' || job.status !== 'succeeded'
  const log = $('skill-job-log')
  log.hidden = !job?.logs
  const follow = log.scrollTop + log.clientHeight >= log.scrollHeight - 28
  text(log.id, job?.logs || '')
  if (follow) log.scrollTop = log.scrollHeight
}

function renderHistory(selected) {
  const runs = snapshot?.runs || []
  text('history-count', number(runs.length))
  $('history-table').hidden = !runs.length
  $('history-empty').hidden = !!runs.length
  const signature = JSON.stringify(runs.map(run => [run.id, run.task, run.taskSource, run.resumedFrom, run.createdAt, run.options?.device, run.options?.compute, run.train?.status, run.train?.result?.learner]))
  const rows = $('history-rows')
  if (signature !== historySignature) {
    historySignature = signature
    const oldFocus = rows.contains(document.activeElement) ? document.activeElement.dataset.run : null
    rows.replaceChildren(...runs.map(run => {
      const row = element('tr')
      row.dataset.run = run.id
      const key = element('td')
      const button = element('button', 'history-run')
      button.type = 'button'
      button.dataset.run = run.id
      button.title = run.id
      button.append(element('strong', '', run.id), element('small', '', timestamp(run.createdAt)))
      if (run.resumedFrom) button.title += ` · 续训自 ${run.resumedFrom}`
      key.append(button)
      const task = element('td', '', runTaskName(run))
      if (run.taskSource?.path) {
        const source = element('small', 'history-task-source', run.taskSource.path)
        source.title = run.taskSource.path
        task.append(source)
      }
      const device = run.train?.result?.learner || run.options?.device
      const compute = run.options?.compute
      const deviceCell = element('td', '', `${compute === 'local' || !compute ? '' : `${compute} / `}${device === 'auto' ? '自动' : device?.toUpperCase() || '—'}`)
      const status = element('td')
      const badge = element('span', 'state-badge', statusOf(run.train))
      badge.dataset.status = run.train?.status || ''
      badge.title = run.train?.error || ''
      status.append(badge)
      row.append(key, task, deviceCell, status)
      return row
    }))
    if (oldFocus) [...rows.querySelectorAll('button')].find(button => button.dataset.run === oldFocus)?.focus({ preventScroll: true })
  }
  for (const row of rows.children) {
    const isSelected = row.dataset.run === selected?.id
    row.classList.toggle('selected', isSelected)
    row.querySelector('button').setAttribute('aria-pressed', String(isSelected))
  }
}

const defaults = {
  lab: '在独立回合中测量策略表现。',
  arena: '在仿真球场验证 T2 行走。',
  export: '导入 Team Project 的技能库并绑定蓝方 1 号。',
  match: '在 Arena 1v1 中验证蓝方 1 号的 Walk 技能。',
}
function available(run, name) {
  if (!run || run.train?.status !== 'succeeded') return '请先完成训练。'
  if (name !== 'lab' && run.task !== 't2/walk') return '此操作目前只支持行走。'
  if (name === 'match' && (run.export?.status !== 'succeeded' || !run.export?.result?.team)) return '请先导出并装队。'
  return ''
}
function results(job, name) {
  const result = job?.result
  if (!job) return defaults[name]
  if (job.status !== 'succeeded' || !result) return statusOf(job) + (job.error ? ' · 详见作业日志' : '')
  if (name === 'lab') {
    const items = [hasNumber(result.episodes) && `${number(result.episodes)} 回合`, hasNumber(result.mean_reward) && `回报 ${number(result.mean_reward, 2)}`, hasNumber(result.fall_rate) && `摔倒 ${percent(result.fall_rate)}`, hasNumber(result.success_rate) && `成功 ${percent(result.success_rate)}`].filter(Boolean)
    const baseline = result.zero_residual
    if (hasNumber(baseline?.mean_reward)) items.push(`零残差回报 ${number(baseline.mean_reward, 2)}`)
    return items.join(' · ') || statusOf(job)
  }
  if (name === 'arena') {
    const verdict = typeof result.success === 'boolean' ? (result.success ? '通过' : '未通过') : statusOf(job)
    return hasNumber(result.forward_displacement_m) ? `${verdict} · 前进 ${number(result.forward_displacement_m, 2)} m` : verdict
  }
  if (name === 'export') return result.team ? `已装入蓝方 1 号${result.name ? ` · ${result.name}` : ''}` : statusOf(job)
  if (name === 'match') return Array.isArray(result.score) ? `蓝方 ${result.score[0]} : ${result.score[1]} 红方${hasNumber(result.executed_ticks) ? ` · 策略执行 ${number(result.executed_ticks)} 帧` : ''}` : statusOf(job)
  return statusOf(job)
}

function renderPipeline(run, ready) {
  const lab = latest((run?.evaluations || []).filter(job => job.options?.target !== 'arena'))
  const arena = latest((run?.evaluations || []).filter(job => job.options?.target === 'arena'))
  const installed = run?.export
  const attempt = run?.exportAttempt
  const matchingJobs = { lab, arena, export: attempt || installed, match: latest(run?.matches || []) }
  text('pipeline-intro', run ? `${runTaskName(run)} · ${run.id}${run.train?.status === 'succeeded' && run.train?.result?.learner ? ` · ${run.train.result.learner.toUpperCase()}` : ''}` : '从运行历史选择一条训练，完成后可评估其检查点。')
  $('reveal-team').hidden = !ready || installed?.status !== 'succeeded' || !installed?.result?.team
  for (const button of document.querySelectorAll('[data-action]')) {
    const action = button.dataset.action
    const job = matchingJobs[action]
    const restriction = available(run, action)
    const busyText = busy() ? '已有作业运行中。' : ''
    const reason = !studio ? '请在 EFC Studio 中执行此操作。' : restriction || busyText
    button.disabled = !ready || !!restriction || busy()
    button.title = reason
    const summary = $(`${action}-summary`)
    const preserved = action === 'export' && attempt && installed
      ? ` · 保留当前阵容${installed.result?.name ? `（${installed.result.name}）` : ''}` : ''
    text(summary.id, run?.task === 't2/dribble' && action !== 'lab' ? '目前仅支持行走策略。' : results(job, action) + preserved)
    summary.title = job?.error || (action === 'export' ? installed?.result?.team : action === 'match' ? job?.result?.record : '') || ''
  }
}

const setup = $('setup-form')
const activeTask = () => setup.elements.task.value === 'blueprint'
function renderTrainingTask() {
  const task = snapshot?.task
  const hasTask = !!task?.path
  $('setup-blueprint').hidden = !hasTask && !activeTask()
  text('setup-blueprint-name', hasTask ? task.label || task.path : '未打开任务')
  $('setup-blueprint').title = task?.path || ''
  $('start').disabled = !studio || !snapshot || busy() || (activeTask() && !workbench.canTrain())
  $('start').title = !studio ? '请在 EFC Studio 中开始训练' : busy() ? '已有作业运行中' :
    activeTask() && !workbench.canTrain() ? '在任务蓝图中打开并保存有效的 Python 任务' : ''
  updateSettings()
}
function updateSettings() {
  const fields = setup.elements
  const remote = fields.compute.value !== 'local'
  const mps = fields.device.querySelector('[value="mps"]')
  mps.disabled = remote
  if (remote && fields.device.value === 'mps') fields.device.value = 'auto'
  const envs = Number(fields.envs.value)
  fields.workers.max = Number.isInteger(envs) && envs > 0 ? String(envs) : fields.envs.max
  fields.seed.max = String(4294967295 - (Number.isInteger(envs) && envs > 0 ? envs : 1))
  text('task-help', activeTask() ? workbench.canTrain() ? '训练会使用当前已保存的 Python，并在运行中保留一份快照。' : '请在任务蓝图中打开并保存有效的 Python 任务。' :
    fields.task.value === 't2/walk' ? '训练关节残差策略，可用于 Arena 验证。' : '训练控球策略，支持 Lab 回合评估。')
  text('compute-help', remote ? '借助 SSH 提交，暂未接入实时指标与取消。' : '设备用于 PPO 更新，MuJoCo 仿真在 CPU 上运行。')
}
const dialogSettings = {
  resume: { title: '从检查点续训', help: '使用原运行的 Python 任务快照和 PPO 检查点，生成一个新的运行记录。', label: '新增训练步数', value: '65536', max: 1000000000, submit: '开始续训' },
  lab: { title: '运行 Lab 评估', help: '使用独立回合评估当前训练的检查点。', label: '评估回合数', value: '20', max: 100000, submit: '开始评估' },
  arena: { title: '运行 Arena 评估', help: '在固定的 1v1 仿真场景中评估 Walk 检查点。', label: '模拟时长（秒）', value: '5', max: 600, submit: '开始评估' },
  export: { title: '导出并装队', help: '将 Walk 技能导入当前 Team Project，并生成绑定蓝方 1 号的球队配置。', label: '技能名称', value: 'T2Walk', submit: '导出并装队' },
  match: { title: '开始球队试跑', help: '在 Arena 1v1 中验证蓝方 1 号的 Walk 技能，并记录回放。', label: '模拟时长（秒）', value: '5', max: 600, submit: '开始试跑' },
}
function openOperation(action) {
  const run = selectedRun()
  const settings = dialogSettings[action]
  if (!studio || !settings || (action === 'resume' ? !run?.canResume : available(run, action)) || busy()) return
  dialogAction = { action, runId: run.id }
  text('dialog-title', settings.title)
  text('dialog-help', settings.help)
  text('dialog-label', settings.label)
  text('dialog-submit', settings.submit)
  const input = $('dialog-value')
  input.type = settings.max ? 'number' : 'text'
  if (settings.max) {
    input.min = '1'
    input.max = String(settings.max)
    input.step = '1'
    input.removeAttribute('pattern')
    input.removeAttribute('maxlength')
    input.title = ''
  } else {
    input.pattern = '[A-Za-z][A-Za-z0-9_]{0,63}'
    input.maxLength = 64
    input.title = '以英文字母开头，只能包含英文字母、数字或下划线，最多 64 个字符。'
  }
  input.value = settings.value
  $('operation-dialog').showModal()
  input.focus()
  input.select()
}

setup.addEventListener('input', renderTrainingTask)
setup.addEventListener('change', renderTrainingTask)
setup.addEventListener('submit', event => {
  event.preventDefault()
  if (!studio || !snapshot || busy()) return
  const fields = new FormData(setup)
  const options = Object.fromEntries(fields)
  const task = snapshot.task
  if (activeTask() && (!workbench.canTrain() || !task?.revision || !task?.graph?.task)) return
  if (activeTask()) options.task = task.graph.task
  for (const name of ['steps', 'envs', 'workers', 'seed']) options[name] = Number(options[name])
  request({ type: 'train', options, ...(activeTask() && { taskRevision: task.revision }) })
})
$('blueprint-view').addEventListener('click', () => showView('blueprint'))
$('runs-view').addEventListener('click', () => showView('runs'))
$('skills-view').addEventListener('click', () => showView('skills'))
$('resume').addEventListener('click', () => openOperation('resume'))
$('refresh').addEventListener('click', () => {
  post({ type: 'refresh' })
  if (centerView === 'skills') post({ type: 'skills.refresh' })
})
$('dismiss').addEventListener('click', () => notify(''))
function cancelActive() {
  const active = activeJob()
  if (active?.status === 'running' && active.cancelable !== false) request({ type: 'cancel', jobId: active.id })
}
$('cancel').addEventListener('click', cancelActive)
$('skill-cancel').addEventListener('click', cancelActive)
$('skill-import').addEventListener('click', () => request({ type: 'importSkill' }, true))
$('skill-select').addEventListener('change', () => render())
$('skill-graph').addEventListener('click', () => post({ type: 'skills.graph', sha256: $('skill-select').value }))
$('skill-bind').addEventListener('click', () => request({ type: 'bindSkill', sha256: $('skill-select').value }, true))
$('skill-match-form').addEventListener('submit', event => {
  event.preventDefault()
  const team = event.submitter?.id === 'skill-match' ? recentTeam() : null
  request({ type: 'matchTeam', ...(team && { teamJobId: team.id }), options: { seconds: Number($('skill-seconds').value) } }, !team)
})
$('skill-job-select').addEventListener('change', event => {
  selectedSkillJobId = event.target.value
  render()
})
$('skill-report').addEventListener('click', () => post({ type: 'skills.report', jobId: $('skill-job-select').value }))
$('reveal').addEventListener('click', () => {
  const run = selectedRun()
  if (run) post({ type: 'reveal', runId: run.id })
})
$('reveal-team').addEventListener('click', () => {
  const run = selectedRun()
  if (run?.export?.status === 'succeeded' && run.export.result?.team) post({ type: 'reveal', runId: run.id, artifact: 'team' })
})
$('history-rows').addEventListener('click', event => {
  const row = event.target.closest('tr[data-run]')
  if (!row) return
  selectRun(row.dataset.run)
  render()
})
$('job-select').addEventListener('change', event => {
  selectedLogId = event.target.value
  render()
})
const tabs = [$('chart-tab'), $('log-tab')]
function activateTab(tab, focus) {
  for (const item of tabs) {
    const active = item === tab
    item.setAttribute('aria-selected', String(active))
    item.tabIndex = active ? 0 : -1
    $(item.getAttribute('aria-controls')).hidden = !active
  }
  if (focus) tab.focus()
  if (tab === tabs[0]) renderChart(selectedRun())
}
for (const tab of tabs) {
  tab.addEventListener('click', () => activateTab(tab, false))
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    activateTab(event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[1] : tabs.find(item => item !== tab), true)
  })
}
const metricButtons = [...document.querySelectorAll('[data-metric]')]
for (const button of metricButtons) button.addEventListener('click', () => {
  metricName = button.dataset.metric
  for (const item of metricButtons) item.setAttribute('aria-pressed', String(item === button))
  renderChart(selectedRun())
})
for (const button of document.querySelectorAll('[data-action]')) button.addEventListener('click', () => openOperation(button.dataset.action))
for (const id of ['dialog-close', 'dialog-cancel']) $(id).addEventListener('click', () => $('operation-dialog').close())
$('operation-dialog').addEventListener('close', () => { dialogAction = null })
$('operation-form').addEventListener('submit', event => {
  event.preventDefault()
  const operation = dialogAction
  const run = selectedRun()
  if (!operation || run?.id !== operation.runId || (operation.action === 'resume' ? !run.canResume : available(run, operation.action)) || busy()) {
    $('operation-dialog').close()
    return
  }
  const { action, runId } = operation
  const value = $('dialog-value').value
  const message = action === 'resume' ? { type: 'resume', runId, options: { steps: Number(value) } } :
    action === 'export' ? { type: 'export', runId, name: value } : action === 'match'
    ? { type: 'match', runId, options: { seconds: Number(value) } }
    : { type: 'evaluate', runId, options: { target: action, [action === 'lab' ? 'episodes' : 'seconds']: Number(value) } }
  $('operation-dialog').close()
  request(message)
})
const resize = new ResizeObserver(() => renderChart(selectedRun()))
resize.observe($('chart'))
workbench.connect(studio, {
  changed: renderTrainingTask,
  train: () => {
    setup.elements.task.value = 'blueprint'
    renderTrainingTask()
    showView('runs', true)
  },
})
showView(centerView)
workbench.render()
render()
post({ type: 'ready' })
