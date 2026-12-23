const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } = require('node:fs/promises')
const { basename, dirname, extname, join } = require('node:path')

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const hashPattern = /^[a-f0-9]{64}$/
const skillKinds = new Set(['importSkill', 'bindSkill', 'matchTeam'])
const metricLimit = 240
const logLimit = 16000
const textLimit = 2 * 1024 * 1024
const now = () => new Date().toISOString()
const running = status => status === 'running' || status === 'canceling'
const labArgs = (...args) => ['-c', 'from efc_lab.cli import main; main()', 'lab', ...args]
const studioArgs = (...args) => ['-m', 'efc_lab.studio', ...args]
const teamPath = (project, name, id) => join(project.path, `team-${name}-${id}.json`)

async function canResume(run) {
  if (!run?.taskSource || run.options?.compute !== 'local' || running(run.train.status)) return false
  return (await Promise.all(['task.json', 'run.json', 'ppo.zip'].map(file =>
    stat(join(run.path, file)).then(info => info.isFile(), () => false)))).every(Boolean)
}

function choice(value, allowed, name, fallback) {
  value ??= fallback
  if (!allowed.includes(value)) throw Error(`请选择有效的${name}。`)
  return value
}

function integer(value, min, max, name, fallback) {
  value ??= fallback
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw Error(`${name}必须是 ${min} 到 ${max} 之间的整数。`)
  return value
}

function trainingOptions(options = {}) {
  const envs = integer(options?.envs, 1, 1024, '并行环境数', 8)
  const compute = choice(options?.compute, ['local', 'lab2', 'asta'], '运行位置', 'local')
  return {
    task: choice(options?.task, ['t2/walk', 't2/dribble'], '技能', 't2/walk'),
    device: choice(options?.device, ['auto', 'cpu', 'mps', 'cuda'], '学习设备', 'auto'),
    compute,
    steps: integer(options?.steps, 1, 1_000_000_000, '训练步数', 65536),
    envs,
    workers: integer(options?.workers, 1, envs, '物理工作线程数', Math.min(4, envs)),
    seed: integer(options?.seed, 0, 4_294_967_295 - envs, '随机种子', 0),
  }
}

function resultFrom(stdout, label) {
  // Native packages can write notices before the CLI's final JSON document.
  const start = stdout.trim().lastIndexOf('\n{')
  try {
    const parsed = JSON.parse(stdout.trim().slice(start < 0 ? 0 : start + 1))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {}
  throw Error(`${label}没有返回有效的 JSON 结果。`)
}

function signalGroup(groupId, signal) {
  if (!groupId) return false
  try {
    process.kill(-groupId, signal)
    return true
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
    return false
  }
}

function terminate(child, groupId, signal) {
  if (process.platform === 'win32' && child?.pid) {
    if (child.exitCode !== null || child.signalCode !== null) return
    const task = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore', windowsHide: true,
    })
    task.on('error', () => child.kill())
    task.on('exit', code => { if (code !== 0) child.kill() })
  } else if (groupId) {
    try { signalGroup(groupId, signal) } catch { child?.kill(signal) }
  }
}

function appendMetric(metrics, point) {
  if (!point || point.schema_version !== 1 ||
      !['start', 'progress', 'rollout', 'end'].includes(point.event) ||
      !Number.isFinite(point.steps) || !Number.isFinite(point.target_steps)) return
  if (point.event === 'start') metrics.length = 0
  metrics.push(point)
  if (metrics.length > metricLimit) {
    // Keep coverage of early training and more detail in the recent window.
    const early = metrics.splice(1, Math.floor(metricLimit / 2))
    metrics.splice(1, 0, ...early.filter((_point, index) => index % 2 === 1))
  }
}

async function collectMetrics(path, cursor, metrics) {
  let file
  try {
    file = await open(path, 'r')
    const { size } = await file.stat()
    if (size < cursor.offset) { cursor.offset = 0; cursor.partial = ''; metrics.length = 0 }
    if (size === cursor.offset) return
    const { bytesRead, buffer } = await file.read(Buffer.alloc(Math.min(size - cursor.offset, textLimit)),
      0, Math.min(size - cursor.offset, textLimit), cursor.offset)
    cursor.offset += bytesRead
    const lines = (cursor.partial + buffer.toString('utf8', 0, bytesRead)).split('\n')
    cursor.partial = lines.pop().slice(-textLimit)
    for (const line of lines) {
      try { appendMetric(metrics, JSON.parse(line)) } catch {}
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  } finally {
    if (file) await file.close()
  }
}

function makeTrainingRuns({ root, project, python, update = () => {}, persistenceError = () => {},
  spawnProcess = spawn }) {
  const history = join(root, 'history.json')
  const runs = []
  const skillJobs = []
  let active, pendingUpdate
  let queue = Promise.resolve()
  const runPath = id => join(root, 'runs', id)
  const state = () => ({
    type: 'state', project, runs, skillJobs, ...(active && { activeJobId: active.job.id }),
  })

  function emit() {
    clearTimeout(pendingUpdate)
    pendingUpdate = undefined
    update(state())
  }

  function deferEmit() {
    pendingUpdate ??= setTimeout(emit, 350)
  }

  function persist() {
    // Serialize before enqueueing, then replace the old snapshot atomically.
    const content = `${JSON.stringify({ version: 1, runs, skillJobs })}\n`
    queue = queue.catch(() => {}).then(async () => {
      await mkdir(root, { recursive: true })
      const temp = `${history}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, content, { flag: 'wx' })
        await rename(temp, history)
      } finally { await rm(temp, { force: true }) }
    })
    return queue
  }

  const ready = (async () => {
    let doc
    try { doc = JSON.parse(await readFile(history, 'utf8')) } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    if (doc?.version !== 1 || !Array.isArray(doc.runs)) throw Error('无法读取训练历史文件。')
    let changed = false
    for (const run of doc.runs) {
      if (!idPattern.test(run?.id) || !run.train ||
          !Array.isArray(run.evaluations) || !Array.isArray(run.matches)) continue
      run.path = runPath(run.id)
      if (run.export && run.export.status !== 'succeeded') {
        run.exportAttempt ??= run.export
        delete run.export
        changed = true
      }
      for (const job of [run.train, ...run.evaluations, run.exportAttempt, ...run.matches].filter(Boolean)) {
        if (!running(job.status)) continue
        job.status = 'interrupted'
        job.finishedAt = now()
        job.error = '扩展宿主退出，无法确认作业是否完成。'
        changed = true
        if (job === run.train) {
          job.metrics = []
          await collectMetrics(join(run.path, 'metrics.jsonl'), { offset: 0, partial: '' }, job.metrics)
        }
      }
      runs.push(run)
    }
    for (const job of Array.isArray(doc.skillJobs) ? doc.skillJobs : []) {
      if (!idPattern.test(job?.id) || !skillKinds.has(job.kind)) continue
      if (running(job.status)) {
        job.status = 'interrupted'
        job.finishedAt = now()
        job.error = '扩展宿主退出，无法确认作业是否完成。'
        changed = true
      }
      skillJobs.push(job)
    }
    await Promise.all(runs.filter(run => run.taskSource).map(async run => { run.canResume = await canResume(run) }))
    if (changed) await persist()
  })()

  async function execLab(handle, args) {
    if (handle.intent) throw Error('操作已停止')
    return new Promise((resolve, reject) => {
      let stdout = '', stderr = ''
      const child = spawnProcess(python(), ['-I', '-B', '-u', ...args], {
        cwd: project.path, windowsHide: true, detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      handle.child = child
      handle.groupId = process.platform === 'win32' ? undefined : child.pid
      const appendLog = text => {
        handle.job.logs = (handle.job.logs + text).slice(-logLimit)
        deferEmit()
      }
      child.stdout.setEncoding('utf8').on('data', text => {
        stdout = (stdout + text).slice(-textLimit)
        appendLog(text)
      })
      child.stderr.setEncoding('utf8').on('data', text => {
        stderr = (stderr + text).slice(-logLimit)
        appendLog(text)
      })
      child.once('error', reject)
      child.once('close', (code, signal) => {
        handle.child = undefined
        if (code === 0) {
          try { resolve(resultFrom(stdout, 'EFC Lab')) } catch (error) { reject(error) }
        } else if (stderr.includes("No module named 'efc_lab'")) {
          reject(Error('请在 brainStudio.skillPython 中配置已安装 EFC Lab 的 Python 解释器。'))
        } else {
          reject(Error(stderr.trim().split('\n').at(-1) || `EFC Lab 已退出 (${signal || code})`))
        }
      })
    })
  }

  function stopChild(handle) {
    if (handle.killTimer || (!handle.child && !handle.groupId)) return
    const groupId = handle.groupId
    terminate(handle.child, groupId, 'SIGTERM')
    handle.killTimer = setTimeout(() => terminate(handle.child, groupId, 'SIGKILL'), 2500)
    handle.killTimer.unref()
  }

  async function runJob(handle, operation, rollback) {
    const { job, run } = handle
    let metricsRead = Promise.resolve()
    const cursor = { offset: 0, partial: '' }
    const syncMetrics = () => {
      metricsRead = metricsRead.then(async () => {
        const length = job.metrics.length
        const latest = job.metrics.at(-1)
        await collectMetrics(join(run.path, 'metrics.jsonl'), cursor, job.metrics)
        if (job.metrics.length !== length || job.metrics.at(-1) !== latest) deferEmit()
      }).catch(error => { job.metricsError = `无法读取训练指标：${error.message}` })
      return metricsRead
    }
    try { await persist() } catch (error) {
      rollback()
      active = undefined
      emit()
      throw error
    }
    const ticker = job.kind === 'train' && job.cancelable ? setInterval(syncMetrics, 750) : undefined
    ticker?.unref()
    try {
      job.result = await operation(args => execLab(handle, args), handle)
      job.status = handle.intent || 'succeeded'
    } catch (error) {
      job.status = handle.intent || 'failed'
      if (job.status === 'interrupted') job.error = '扩展宿主退出，无法确认作业是否完成。'
      else if (!handle.intent) job.error = error.code === 'ENOENT'
        ? '未找到 Lab Python，请检查 brainStudio.skillPython。' : error.message
    } finally {
      handle.finishing = true
      clearInterval(ticker)
      clearTimeout(handle.killTimer)
      if (handle.intent && handle.groupId) {
        // The Python leader can close even if detached-stdio children are still in its group.
        try {
          if (signalGroup(handle.groupId, 0)) signalGroup(handle.groupId, 'SIGKILL')
        } catch (error) { job.error ??= `无法确认所有子进程均已停止：${error.message}` }
      }
      if (ticker) await syncMetrics()
      job.finishedAt = now()
      if (job.kind === 'train' && run.taskSource) run.canResume = await canResume(run)
      const promote = job.kind === 'export' && job.status === 'succeeded'
      const previousExport = run?.export
      if (promote) {
        run.export = job
        delete run.exportAttempt
      }
      try { await persist() } catch (error) {
        if (promote) {
          run.export = previousExport
          run.exportAttempt = job
          job.status = 'failed'
          job.error = `未能保存装队结果：${error.message}`
        }
        persistenceError(error)
      }
      if (active === handle) active = undefined
      emit()
    }
  }

  async function dispatchSkill(message, selection) {
    const { type: kind } = message
    const id = randomUUID()
    let options, operation
    if (kind === 'importSkill') {
      if (!selection) return
      options = { name: basename(selection) }
      operation = exec => exec(studioArgs('import', selection, project.path))
    } else {
      // File selection happens in the host, never through a path sent by the webview.
      if (!selection) return
      if (extname(selection) !== '.json' || await realpath(dirname(selection)) !== project.path)
        throw Error('请选择当前项目根目录中的 JSON 球队配置。')
      const team = join(project.path, basename(selection))
      if (kind === 'bindSkill') {
        const { sha256 } = message
        if (typeof sha256 !== 'string' || !hashPattern.test(sha256)) throw Error('请选择有效的行走技能。')
        options = { name: basename(team), sha256 }
        operation = exec => exec(studioArgs('team', project.path, sha256, '--output', team))
      } else {
        const seconds = integer(message.options?.seconds, 1, 600, '比赛时长（秒）', 5)
        options = { name: basename(team), seconds }
        const output = join(root, 'matches', id)
        const report = join(output, 'match.json')
        operation = async exec => ({
          ...await exec(labArgs('match', team, '--seconds', String(seconds),
            '--output', report, '--record', join(output, 'replay'))), report,
        })
      }
    }
    if (active) throw Error('此项目已有作业在运行。')
    const job = { id, kind, status: 'running', cancelable: kind === 'matchTeam', startedAt: now(), logs: '', options }
    const handle = { job }
    skillJobs.unshift(job)
    active = handle
    emit()
    handle.completion = runJob(handle, operation, () => skillJobs.shift())
    return handle.completion
  }

  async function dispatch(message, frozen) {
    await ready
    if (!message || typeof message !== 'object') return
    if (message.type === 'ready' || message.type === 'refresh') {
      await Promise.all(runs.filter(run => run.taskSource).map(async run => { run.canResume = await canResume(run) }))
      return emit()
    }
    if (message.type === 'cancel') {
      if (active?.job.id !== message.jobId) return
      if (!active.job.cancelable) throw Error(active.job.kind !== 'train'
        ? '正在写入技能库与球队配置，此阶段无法取消。' : '当前无法从 Studio 取消远程训练。')
      if (active.finishing || active.job.status === 'canceling') return
      active.intent = 'canceled'
      active.job.status = 'canceling'
      stopChild(active)
      emit()
      return persist()
    }
    if (skillKinds.has(message.type)) return dispatchSkill(message, frozen)
    if (!['train', 'resume', 'evaluate', 'export', 'match'].includes(message.type)) return
    if (active) throw Error('此项目已有作业在运行。')

    const id = randomUUID()
    let run = runs.find(item => item.id === message.runId)
    const resuming = message.type === 'resume'
    const kind = resuming ? 'train' : message.type
    let options, operation, rollback
    if (kind === 'train') {
      const parent = resuming ? run : undefined
      let taskSource
      if (resuming) {
        if (!await canResume(parent)) {
          if (parent?.taskSource) parent.canResume = false
          emit()
          throw Error('无法续训：请选择具有完整检查点和冻结任务配置的本机运行。')
        }
        if (active) throw Error('此项目已有作业在运行。')
        options = trainingOptions({ ...parent.options, task: parent.task, steps: message.options?.steps })
        taskSource = parent.taskSource
      } else {
        if (message.taskRevision !== undefined && !frozen) throw Error('任务源码未通过检查。')
        options = trainingOptions(frozen ? { ...message.options, task: frozen.task } : message.options)
        if (frozen) {
          const { path, name, revision } = frozen
          taskSource = { path, name, revision }
        }
      }
      run = {
        id, task: options.task, createdAt: now(), path: runPath(id), options, evaluations: [], matches: [],
        ...(taskSource && { taskSource, canResume: false }),
        ...(parent && { resumedFrom: parent.id }),
      }
      operation = async exec => {
        // Lab claims a fresh output directory; only create its parent here.
        await mkdir(join(root, 'runs'), { recursive: true })
        const flags = Object.entries(options).filter(([key]) => key !== 'task')
          .flatMap(([key, value]) => [`--${key}`, String(value)])
        const launch = (task, ...extra) => exec(labArgs('train', task, ...flags, '--output', run.path, ...extra))
        if (parent) return launch(join(parent.path, 'task.json'), '--resume', parent.path)
        if (!frozen) return launch(run.task)
        // Dispatch the exact saved bytes checked by Studio. Lab stores its own permanent
        // copy with the run, so editing the project task cannot change training or resume.
        const temporary = await mkdtemp(join(root, 'task-source-'))
        try {
          const file = join(temporary, basename(frozen.path))
          await writeFile(file, frozen.bytes, { flag: 'wx', mode: 0o600 })
          return await launch(file)
        } finally {
          try { await rm(temporary, { recursive: true, force: true }) } catch (error) { persistenceError(error) }
        }
      }
    } else {
      if (!run || run.train.status !== 'succeeded') throw Error('请选择已完成训练的运行记录。')
      switch (kind) {
        case 'evaluate': {
          const target = choice(message.options?.target, ['lab', 'arena'], '评测环境', 'lab')
          if (target === 'arena' && run.task !== 't2/walk') throw Error('Arena 评测目前仅支持 T2 Walk。')
          options = target === 'arena'
            ? { target, seconds: integer(message.options?.seconds, 1, 600, '评测时长（秒）', 5) }
            : { target, episodes: integer(message.options?.episodes, 1, 100000, '评测回合数', 20) }
          operation = exec => exec(labArgs('evaluate', run.path, '--target', target, ...(
            target === 'arena' ? ['--scenario', 'walking-test', '--seconds', String(options.seconds)]
              : ['--episodes', String(options.episodes)])))
          break
        }
        case 'export': {
          if (run.task !== 't2/walk') throw Error('Studio 技能装队目前仅支持 T2 Walk。')
          const name = typeof message.name === 'string' ? message.name.trim() : ''
          if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name))
            throw Error('技能名须以英文字母开头，可含字母、数字与下划线，最多 64 个字符。')
          options = { name }
          operation = async (exec, handle) => {
            const output = join(run.path, 'exports', id)
            await exec(labArgs('export', run.path, '--name', name, '--output', output))
            if (handle.intent) throw Error('操作已停止')
            // Once installation begins, let Lab finish writing its content-addressed files.
            handle.job.cancelable = false
            emit()
            const item = await exec(studioArgs('import', output, project.path))
            const team = teamPath(project, name, id)
            await exec(studioArgs('team', project.path, item.sha256, '--output', team))
            return { package: output, team, graph: item.graph, name, sha256: item.sha256 }
          }
          break
        }
        case 'match': {
          if (run.export?.status !== 'succeeded') throw Error('请先将技能导出并装入球队。')
          options = { seconds: integer(message.options?.seconds, 1, 600, '比赛时长（秒）', 5) }
          operation = async exec => {
            const team = teamPath(project, run.export.options.name, run.export.id)
            const content = await readFile(team, 'utf8')
              .catch(() => { throw Error('球队配置不存在，请重新导出并装队。') })
            if (JSON.parse(content)?.players?.blue_1?.skills?.walk?.sha256 !== run.export.result.sha256)
              throw Error('球队中的 Walk 节点与导出时的技能不一致，请重新导出并装队。')
            const report = join(run.path, 'matches', id, 'match.json')
            return {
              ...await exec(labArgs('match', team, '--seconds', String(options.seconds),
                '--output', report, '--record', join(run.path, 'matches', id, 'replay'))), report,
            }
          }
          break
        }
      }
    }

    const cancelable = kind !== 'train' || options.compute === 'local'
    const job = { id, kind, status: 'running', cancelable, startedAt: now(), logs: '', options }
    if (kind === 'train') {
      job.metrics = []
      run.train = job
      runs.unshift(run)
      rollback = () => runs.shift()
    } else if (kind === 'export') {
      const previous = run.exportAttempt
      run.exportAttempt = job
      rollback = () => { run.exportAttempt = previous }
    } else {
      const jobs = kind === 'evaluate' ? run.evaluations : run.matches
      jobs.unshift(job)
      rollback = () => jobs.shift()
    }
    const handle = { run, job }
    active = handle
    emit()
    handle.completion = runJob(handle, operation, rollback)
    return handle.completion
  }

  async function stop() {
    if (!active) return
    const handle = active
    if (!handle.finishing && (handle.job.kind === 'train' || handle.job.cancelable)) {
      handle.intent ??= 'interrupted'
      stopChild(handle)
    }
    await handle.completion?.catch(() => {})
  }

  return { dispatch, ready, state, stop }
}

module.exports = { makeTrainingRuns }
