'use strict'

window.taskWorkbench = (() => {
  const $ = id => document.getElementById(id)
  const words = {
    velocity: '速度指令', goal: '球门目标', walk_v1: '行走观测', dribble_v1: '运球观测',
    walk_residual: '行走残差', default_pose: '关节目标', forward_progress: '前进位移',
    velocity_tracking: '速度跟踪', action_effort: '动作代价', fall: '摔倒',
    out_of_bounds: '超出边界', finish: '抵达终点', ball_approach: '靠近足球',
    ball_progress: '推进足球', time_cost: '时间代价', ppo: 'PPO', upright: '保持直立',
  }
  const sections = {
    command: ['指令', 'target'], observation: ['观测', 'activity'], action: ['动作', 'walk'],
    rewards: ['奖励', 'chart'], terminations: ['终止', 'flag'], algorithm: ['训练', 'sliders'],
  }
  const templates = [
    { kind: 't2/walk', title: '行走 · Walk', description: '训练 T2 关节残差策略，默认奖励前进并惩罚摔倒和动作代价。' },
    { kind: 't2/dribble', title: '运球 · Dribble', description: '训练 T2 控球策略，默认奖励推进足球和进球。' },
  ]
  const write = (id, value) => { if ($(id).textContent !== value) $(id).textContent = value }
  const title = node => node.kind === 'goal' ? ({ rewards: '进球奖励', terminations: '进球', command: '球门目标' })[node.section] : words[node.kind] || node.kind
  const taskSection = section => sections[section]?.[0] || section
  const stable = task => task?.status === 'ready' && !!task.graph
  const draftHint = '请先应用或放弃尚未保存的节点参数。'
  const blockedByDraft = new Set(['task.select', 'task.create', 'task.clear'])
  let studio
  let callbacks
  let taskState
  let requestNo = 0
  let taskPending
  let filesSignature
  let selectedId
  let wantedNode
  let sourceRevision
  let sourcePath
  let dialogAction
  let drafts = new Map()
  const nodes = () => taskState?.graph?.nodes || []
  const picked = () => nodes().find(node => node.id === selectedId)
  const canEdit = () => !!studio && !taskPending && stable(taskState) && !taskState.dirty
  const canTrain = () => canEdit() && !drafts.size && !!taskState.revision

  function feedback(value, status = '') {
    write('task-feedback', value)
    $('task-feedback').hidden = !value
    $('task-feedback').dataset.status = status
  }

  function request(type, fields = {}) {
    if (!studio || taskPending) return
    if (drafts.size && blockedByDraft.has(type)) return feedback(draftHint, 'failed')
    const requestId = `blueprint-${++requestNo}`
    const timeout = setTimeout(() => {
      taskPending = undefined
      feedback('Studio 尚未确认此操作。已请求刷新任务。', 'failed')
      refreshControls()
      studio.postMessage({ type: 'refresh' })
    }, type === 'task.create' || type === 'task.select' ? 180000 : 30000)
    taskPending = { type, requestId, timeout }
    feedback('')
    refreshControls()
    studio.postMessage({ type, requestId, ...fields })
  }

  function receive(data) {
    if (!taskPending || !['task.result', 'error'].includes(data.type)) return false
    if (data.action !== taskPending.type && data.requestId !== taskPending.requestId) return false
    if (data.requestId != null && data.requestId !== taskPending.requestId) return false
    const operation = taskPending.type
    clearTimeout(taskPending.timeout)
    taskPending = undefined
    if (data.type === 'error') {
      wantedNode = undefined
      feedback(data.message || 'Studio 无法完成此操作。', 'failed')
    } else if (data.canceled) {
      feedback('')
    } else if (operation === 'task.edit' || operation === 'task.save') {
      feedback('已保存到 Python。')
    }
    refreshControls()
    return true
  }

  function refreshControls() {
    const available = !!studio && !!taskState && !taskPending
    const task = taskState
    const loaded = !!task?.path
    const isStable = stable(task)
    const ready = loaded && task.status === 'ready'
    const visualEdit = canEdit()
    $('task-open').disabled = $('task-new').disabled = $('task-empty-new').disabled = !available
    for (const id of ['task-open', 'task-new', 'task-file', 'task-clear']) $(id).title = drafts.size ? draftHint : ''
    $('task-clear').hidden = !loaded
    $('task-clear').disabled = !available
    $('task-file').disabled = !available || !task?.files?.length
    $('task-train').disabled = !canTrain()
    $('task-train').title = task?.dirty ? '请先保存 Python 文件' : drafts.size ? '请先应用节点参数' : ''
    $('task-save').hidden = !task?.dirty
    $('task-save').disabled = !available
    $('task-source').disabled = !available || !loaded
    $('task-add').disabled = !visualEdit || !task.graph?.palette?.length
    $('task-add').title = drafts.size ? draftHint : task?.dirty ? '请先保存编辑器中的 Python 文件' : isStable && !task.graph?.palette?.length ? '全部可用节点已添加' : ''
    renderStudio()
    callbacks?.changed()
    const status = taskPending ? {
      'task.select': '打开中', 'task.create': '新建中', 'task.edit': '保存中',
      'task.save': '保存中', 'task.clear': '正在关闭', 'task.openSource': '正在打开编辑器',
    }[taskPending.type] : !task ? (studio ? '连接 Studio' : '浏览器预览') : !loaded && task.status !== 'loading' ? '未打开任务' : {
      loading: '解析中', ready: task.dirty ? '源码未保存' : drafts.size ? '参数未保存' : '已保存',
      invalid: '源码有误', empty: '未打开任务',
    }[task.status]
    write('task-status', status || '未打开任务')
    $('task-status').dataset.status = task?.status === 'invalid' ? 'failed' :
      !taskPending && ready && !task?.dirty && !drafts.size ? 'succeeded' :
      taskPending || drafts.size || task?.dirty ? 'canceling' : ''
  }

  function render(task) {
    const oldTask = taskState
    taskState = task
    const pathChanged = task?.path !== sourcePath
    const revisionChanged = !!task?.revision && task.revision !== sourceRevision
    if (pathChanged || revisionChanged) {
      if (drafts.size && !taskPending && oldTask) feedback('源码已更新，已刷新节点参数。')
      drafts.clear()
      if (pathChanged) {
        sourcePath = task?.path
        selectedId = undefined
        feedback('')
      }
      sourceRevision = task?.revision
    }
    const files = task?.files ?? []
    const stateKey = JSON.stringify([files, task?.path, task?.label])
    if (filesSignature !== stateKey) {
      filesSignature = stateKey
      const placeholder = new Option('选择 Python 任务', '')
      placeholder.disabled = true
      const choices = files.map(file => new Option(file.path, file.path))
      if (task?.path && !files.some(file => file.path === task.path)) choices.push(new Option(task.label || task.path, task.path))
      $('task-file').replaceChildren(placeholder, ...choices)
      $('task-file').value = task?.path || ''
    }
    const hasSource = !!task?.path
    $('task-workbench').hidden = !hasSource
    $('task-empty').hidden = hasSource
    write('task-empty-copy', studio ? '选择项目中的任务文件，或从 T2 行走和运球模板开始。' : '在 EFC Studio 中打开项目，就可以在这里编辑和训练 Python 任务。')
    if (hasSource) {
      if (wantedNode && nodes().some(node => node.id === wantedNode)) {
        selectedId = wantedNode
        wantedNode = undefined
      }
      if (!picked() && nodes().length) selectedId = (nodes().find(node => node.section === 'rewards') || nodes()[0]).id
    }
    refreshControls()
  }

  const view = window.mountTrainingBlueprint($('studio-graph'))
  function renderStudio() {
    const graph = taskState?.graph
    $('studio-graph').hidden = !graph
    $('graph-error').hidden = !!graph
    write('graph-count', graph ? `${graph.nodes.length} 个节点 · ${graph.edges.length} 条依赖` : '')
    if (!graph) {
      write('graph-error-copy', taskState?.status === 'loading' ? '正在解析 Python 任务…' :
        taskState?.diagnostics?.[0]?.message || '请在编辑器中修正任务定义。')
      return
    }
    view.render({
      graph, graphId: taskState.path, selectedId, drafts: new Map(drafts), editable: canEdit(),
      pending: !!taskPending, canOpenSource: !!studio && !taskPending, title, sectionTitle: taskSection,
      onSelect(id) { if (nodes().some(n => n.id === id)) { selectedId = id; renderStudio() } },
      onOpenSource() { $('task-source').click() },
      onRemove() { launchDialog('remove') },
      onChange(param, raw) {
        const node = picked()
        if (!canEdit() || !node || !Object.hasOwn(node.params, param)) return
        const records = new Map(drafts.get(node.id))
        const number = raw.trim() ? Number(raw) : NaN
        if (number === node.params[param]) records.delete(param)
        else records.set(param, { raw, number })
        if (records.size) drafts.set(node.id, records)
        else drafts.delete(node.id)
        refreshControls()
      },
      onApply() {
        if (!canEdit() || !drafts.size) return
        const edits = [...drafts].flatMap(([node, records]) => [...records].map(([param, { number }]) => ({ op: 'set', node, param, value: number })))
        const invalid = edits.find(edit => !Number.isFinite(edit.value))
        if (invalid) {
          selectedId = invalid.node
          renderStudio()
          feedback('请输入有效的数值。', 'failed')
          return
        }
        request('task.edit', { revision: taskState.revision, edits })
      },
      onDiscard() {
        if (taskPending) return
        drafts.clear()
        feedback('已放弃未保存的节点参数。')
        refreshControls()
      },
    })
  }

  function launchDialog(mode) {
    if (taskPending) return
    if (drafts.size) return feedback(draftHint, 'failed')
    if (mode === 'add' && (!canEdit() || !taskState.graph.palette?.length)) return
    const node = picked()
    if (mode === 'remove' && (!canEdit() || !node?.removable)) return
    const items = mode === 'new' ? templates : mode === 'add' ? taskState.graph.palette : []
    dialogAction = { mode, items, revision: taskState?.revision, node: node?.id }
    const labels = {
      new: ['新建训练任务', '从内置模板创建项目内的 Python 文件。', '基础任务', '选择保存位置'],
      add: ['添加任务节点', '选择一个组件，按默认参数添加到 Python。', '可用节点', '添加并保存'],
      remove: ['删除任务节点', `从 Python 任务中删除「${title(node || {})}」。`, '', '删除并保存'],
    }[mode]
    for (const [i, id] of ['task-dialog-title', 'task-dialog-help', 'task-dialog-label', 'task-dialog-submit'].entries()) write(id, labels[i])
    const select = $('task-dialog-value')
    $('task-dialog-field').hidden = select.disabled = mode === 'remove'
    select.replaceChildren(...items.map((item, index) => new Option(item.title || `${taskSection(item.section)} · ${title(item)} (${item.kind})`, String(index))))
    describeChoice()
    $('task-dialog').showModal()
    if (!select.disabled) select.focus()
  }

  function describeChoice() {
    const item = dialogAction?.items[Number($('task-dialog-value').value)]
    const params = Object.entries(item?.params || {}).map(([name, value]) => `${name} = ${value}`).join(' · ')
    const description = [item?.description, params].filter(Boolean).join(' · ')
    write('task-dialog-description', description)
    $('task-dialog-description').hidden = !description
  }

  $('task-dialog-form').addEventListener('submit', event => {
    event.preventDefault()
    const action = dialogAction
    if (!action) return
    const item = action.items[Number($('task-dialog-value').value)]
    $('task-dialog').close()
    if (action.mode === 'new' && item) request('task.create', { task: item.kind })
    else if (canEdit() && action.revision === taskState.revision) {
      if (action.mode === 'add' && item) {
        wantedNode = `${item.section}/${item.kind}`
        request('task.edit', { revision: action.revision, edits: [{ op: 'add', section: item.section, kind: item.kind, params: item.params }] })
      } else if (action.mode === 'remove') {
        request('task.edit', { revision: action.revision, edits: [{ op: 'remove', node: action.node }] })
      }
    }
  })
  $('task-dialog-value').addEventListener('change', describeChoice)
  for (const id of ['task-dialog-close', 'task-dialog-cancel']) $(id).addEventListener('click', () => $('task-dialog').close())
  $('task-dialog').addEventListener('close', () => { dialogAction = undefined })
  $('task-open').addEventListener('click', () => request('task.select'))
  $('task-clear').addEventListener('click', () => request('task.clear'))
  $('task-save').addEventListener('click', () => request('task.save'))
  $('task-new').addEventListener('click', () => launchDialog('new'))
  $('task-empty-new').addEventListener('click', () => launchDialog('new'))
  $('task-add').addEventListener('click', () => launchDialog('add'))
  $('task-source').addEventListener('click', () => request('task.openSource', {
    revision: taskState?.revision, range: picked()?.range || taskState?.diagnostics?.[0]?.range,
  }))
  $('task-file').addEventListener('change', event => {
    const path = event.target.value
    if (path && path !== taskState?.path) {
      request('task.select', { path })
      event.target.value = taskState?.path || ''
    }
  })
  $('task-train').addEventListener('click', () => { if (canTrain()) callbacks.train(taskState) })
  return {
    connect(api, handlers) { studio = api; callbacks = handlers },
    render, receive, canTrain,
  }
})()
