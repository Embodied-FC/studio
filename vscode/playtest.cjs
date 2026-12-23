const { spawn } = require('node:child_process')
const { constants, existsSync } = require('node:fs')
const { access, mkdir, mkdtemp, readFile, realpath, stat } = require('node:fs/promises')
const { homedir } = require('node:os')
const { basename, dirname, isAbsolute, join, relative, sep } = require('node:path')
const { loadProject, manifestName, projectPath } = require('../cli/project.cjs')

const prefix = 'EFC Studio · Playtest'
const commandPrefix = 'brainStudio.playtest'
const rootKey = 'playtestArenaRoot'
const pythonKey = 'playtestPython'
const rememberedRoot = 'playtest.lastArenaRoot'
const windows = process.platform === 'win32'
const maxLine = 1024 * 1024
const isSourceHash = data => typeof data === 'string' && /^[a-f0-9]{64}$/.test(data)
const asText = error => error?.message ?? String(error)
const abortError = signal => signal.reason ?? Error('已停止')

function within(root, file) {
  const path = relative(root, file)
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

function ancestors(path) {
  const output = []
  for (let cursor = path; cursor && dirname(cursor) !== cursor; cursor = dirname(cursor)) output.push(cursor)
  return output
}

async function discoverProjects(vscode) {
  const { workspace } = vscode
  if (!workspace.isTrusted) return []
  const folders = (workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
  if (!folders.length) return []
  const roots = folders.map(folder => join(folder.uri.fsPath, manifestName))
  const found = await workspace.findFiles?.(`**/${manifestName}`,
    '**/{.git,.venv,venv,node_modules,__pycache__,out,dist,build,runs,test-results}/**', 64) ?? []
  const projects = await Promise.all([...new Set([...roots, ...found
    .filter(uri => uri.scheme === 'file' && folders.some(folder => within(folder.uri.fsPath, uri.fsPath)))
    .map(uri => uri.fsPath)])].map(async file => {
    try {
      const project = await loadProject(file)
      if (!project.playtest) return
      const [blueprint, build] = await Promise.all([
        projectPath(project, project.playtest.blueprint),
        projectPath(project, project.playtest.build),
      ])
      if (!(await stat(blueprint)).isFile() || !(await stat(build)).isFile()) throw Error('蓝图和构建脚本必须是文件')
      return { ...project, blueprint, build, localRoot: dirname(file) }
    } catch (error) {
      if (error.code !== 'ENOENT') return { error, file, localRoot: dirname(file) }
    }
  }))
  return projects.filter(Boolean)
}

async function resolveDependencies(vscode, context, project) {
  const config = vscode.workspace.getConfiguration('brainStudio', vscode.Uri.file(project.localRoot))
  const configured = config.get(rootKey)
  if (configured && !isAbsolute(configured)) throw Error(`brainStudio.${rootKey} 需要 Arena 的绝对路径`)
  const roots = configured ? [configured] : [
    process.env.EFC_ARENA_ROOT,
    process.env.EFC_ARENA_DIR,
    ...ancestors(project.localRoot).flatMap(path => [join(path, 'arena'), path]),
    ...(vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
      .flatMap(folder => [folder.uri.fsPath, join(folder.uri.fsPath, 'arena')]),
    context.globalState?.get(rememberedRoot),
    ...ancestors(context.extensionUri?.fsPath).map(path => join(path, 'arena')),
    join(homedir(), 'workspace', 'embodied-fc', 'arena'),
  ]
  const arena = [...new Set(roots)].find(root => root && isAbsolute(root) && existsSync(join(root, 'scripts', 'playtest.py')))
  if (!arena) throw Error(configured ? `未找到 Arena 启动脚本：${join(configured, 'scripts', 'playtest.py')}` :
    `未找到 EFC Arena。将 Arena 放在相邻目录，或在 VS Code 设置 brainStudio.${rootKey}。`)
  const configuredPython = config.get(pythonKey)
  if (configuredPython && !isAbsolute(configuredPython)) throw Error(`brainStudio.${pythonKey} 需要 Python 的绝对路径`)
  const venv = join(arena, '.venv', windows ? 'Scripts' : 'bin', windows ? 'python.exe' : 'python')
  const python = configuredPython || (await access(venv, constants.X_OK).then(() => venv, () => undefined)) ||
    (windows ? 'python' : 'python3')
  if (configuredPython) await access(configuredPython, constants.X_OK).catch(() => {
    throw Error(`找不到可执行的 Python：${configuredPython}`)
  })
  const sdk = [context.asAbsolutePath('out'), context.asAbsolutePath('..')]
    .find(root => existsSync(join(root, 'brain', '__init__.py')))
  if (!sdk) throw Error('找不到 Studio SDK，请重新安装 EFC Studio')
  return { arena, python, sdk, launcher: join(arena, 'scripts', 'playtest.py') }
}

function spawnManaged(exe, args, { cwd, signal, onLine }) {
  if (signal?.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd, shell: false, detached: !windows, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'] })
    let timer
    let running = true
    function stop() {
      if (!running || !child.pid || timer) return
      child.kill('SIGTERM')
      timer = setTimeout(() => {
        try { windows ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL') }
        catch (error) { if (error.code !== 'ESRCH') child.kill('SIGKILL') }
      }, 8000)
    }
    function forward(stream, channel) {
      let pending = ''
      let overflow = false
      stream.setEncoding('utf8')
      stream.on('data', data => {
        const lines = data.split('\n')
        lines.forEach((fragment, index) => {
          if (!overflow) {
            pending += fragment
            if (pending.length > maxLine) { pending = ''; overflow = true }
          }
          if (index < lines.length - 1) {
            if (!overflow) onLine?.(channel, pending.trimEnd())
            pending = ''
            overflow = false
          }
        })
      })
      stream.once('end', () => { if (pending && !overflow) onLine?.(channel, pending.trimEnd()) })
    }
    forward(child.stdout, 'stdout')
    forward(child.stderr, 'stderr')
    const finish = () => {
      running = false
      signal?.removeEventListener('abort', stop)
      clearTimeout(timer)
    }
    child.once('error', error => {
      finish()
      reject(signal?.aborted ? abortError(signal) : error)
    })
    child.once('close', (code, reason) => {
      finish()
      if (signal?.aborted) reject(abortError(signal))
      else resolve({ code, reason })
    })
    signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted) stop()
  })
}

function localHttp(value, port) {
  const url = new URL(value)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || (port !== undefined && Number(url.port) !== port))
    throw Error('Arena 返回的地址不是本机比赛服务')
  return url
}

function readySession(event, storage) {
  const { sessionDir, matchDir, logPath, tracePath, port, browserUrl, controlToken, clockUrl } = event
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof sessionDir !== 'string' ||
      !isAbsolute(sessionDir) || !within(storage, sessionDir) || relative(storage, sessionDir) === '')
    throw Error('Arena 返回了无效的会话目录或端口')
  for (const path of [matchDir, logPath, ...(tracePath == null ? [] : [tracePath])])
    if (typeof path !== 'string' || !isAbsolute(path) || !within(sessionDir, path))
      throw Error('Arena 返回了会话目录之外的产物')
  const url = localHttp(browserUrl, port)
  if (url.hash || url.search) throw Error('Arena 返回了带凭据的比赛地址')
  if (clockUrl || controlToken) {
    if (!clockUrl || typeof controlToken !== 'string' || !/^[A-Za-z0-9._~-]{1,256}$/.test(controlToken))
      throw Error('Arena 返回了无效的比赛控制凭据')
    const clock = localHttp(clockUrl, port)
    if (clock.pathname !== '/api/playtest/clock' || clock.search || clock.hash)
      throw Error('Arena 返回了无效的比赛时钟地址')
  }
  return { id: sessionDir, sessionDir, matchDir, logPath, tracePath, port, browserUrl: url.href, controlToken, clockUrl }
}

async function requestClock(session, action, unit, signal) {
  if (!session?.clockUrl || !session?.controlToken) throw Error('比赛时钟尚未就绪')
  if (!['status', 'pause', 'resume', 'step'].includes(action) ||
      (action === 'step' && !['physics', 'control', 'decision', 'event'].includes(unit)))
    throw Error('未知的比赛时钟操作')
  const headers = { Authorization: `Bearer ${session.controlToken}` }
  const timeout = AbortSignal.timeout(4000)
  const options = { headers, redirect: 'error',
    signal: signal ? AbortSignal.any?.([timeout, signal]) ?? signal : timeout }
  if (action !== 'status') {
    headers['Content-Type'] = 'application/json'
    options.method = 'POST'
    options.body = JSON.stringify({ action, unit })
  }
  const response = await fetch(session.clockUrl, options)
  if (!response.ok) throw Error(`比赛时钟请求失败 (${response.status})`)
  return response.json()
}

function registerPlaytests(vscode, context, integration = {}) {
  const { commands, window, workspace, Uri } = vscode
  const output = window.createOutputChannel(prefix)
  const status = window.createStatusBarItem(vscode.StatusBarAlignment.Left, 85)
  status.name = 'EFC Playtest'
  let current, lastRun, lastMatchDir, preferredSeat, projects = [], disposed = false, revision = 0
  const validProjects = () => projects.filter(item => !item.error)
  const workspaces = () => (workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
  const publicSession = lease => ({ ...lease.ready, controlToken: lease.mode === 'debug' ? lease.ready.controlToken : undefined })
  const log = line => output.appendLine(line)
  const report = async error => {
    const selected = await window.showErrorMessage(`${prefix} · ${asText(error)}`, '查看输出')
    if (selected) output.show(true)
  }
  const register = (name, fn) => commands.registerCommand(`${commandPrefix}.${name}`, (...args) =>
    Promise.resolve().then(() => fn(...args)).catch(error => { if (!disposed) void report(error) }))
  function activeUri() {
    return window.activeTextEditor?.document.uri ?? window.tabGroups?.activeTabGroup?.activeTab?.input?.uri
  }
  function matches(uri = activeUri()) {
    const list = validProjects()
    if (uri === undefined) return window.tabGroups?.activeTabGroup?.activeTab ? [] : list
    if (uri?.scheme !== 'file') return []
    return list.filter(item => within(item.localRoot, uri.fsPath))
      .sort((a, b) => b.localRoot.length - a.localRoot.length)
      .slice(0, 1)
  }
  function render() {
    if (disposed) return
    const available = workspace.isTrusted && validProjects().length > 0
    void commands.executeCommand('setContext', 'brainStudio.playtestAvailable', available)
    void commands.executeCommand('setContext', 'brainStudio.playtestKeyboard', available && matches().length > 0)
    void commands.executeCommand('setContext', 'brainStudio.playtestActive', !!current)
    void commands.executeCommand('setContext', 'brainStudio.playtestReady', ['finished', 'running'].includes(current?.phase))
    void commands.executeCommand('setContext', 'brainStudio.playtestDebugging', current?.phase === 'running' && current.mode === 'debug')
    if (!available && !current) return status.hide()
    const labels = { starting: '正在启动比赛', running: current?.mode === 'debug' ? 'Debug · 本地比赛' : 'Play · 本地比赛',
      finished: '比赛已结束', stopping: '正在停止比赛' }
    const phase = current?.phase
    const icon = phase === 'finished' ? '$(check)' : phase === 'running' ? '$(debug-alt)' : '$(sync~spin)'
    status.text = phase ? `${icon} ${labels[phase]}` : '$(play) 本地比赛'
    status.tooltip = phase ? `${prefix}\nShow Match · Stop (Shift+F5) · Restart (Ctrl+Shift+F5)` :
      `${prefix}\nDebug (F5) · Play (Ctrl+F5)`
    status.command = `${commandPrefix}.${!phase ? 'debug' : phase === 'starting' ? 'showOutput' : 'showMatch'}`
    status.show()
  }
  async function refresh() {
    const ticket = ++revision
    const latest = await discoverProjects(vscode)
    if (disposed || ticket !== revision) return
    projects = latest
    render()
  }
  async function chooseProject() {
    if (!workspace.isTrusted) throw Error('请先信任当前工作区')
    await refresh()
    const list = matches()
    if (!list.length) {
      const issue = projects.find(item => item.error && within(item.localRoot, activeUri()?.fsPath ?? item.localRoot))
      if (issue) throw issue.error
      const other = validProjects()
      if (other.length === 1) return other[0]
      if (other.length) return pick(other)
      throw Error(`请打开在 ${manifestName} 中声明 playtest 的 Starter Team 项目`)
    }
    return list.length === 1 ? list[0] : pick(list)
  }
  async function pick(list) {
    return (await window.showQuickPick(list.map(project => ({
      label: project.name || basename(project.localRoot), description: project.localRoot, project,
    })), { title: `${prefix} · 选择球队` }))?.project
  }
  const assertLive = lease => {
    lease.controller.signal.throwIfAborted()
    if (disposed || current !== lease || !workspace.isTrusted ||
        !workspaces().some(folder => within(folder.uri.fsPath, lease.project.localRoot))) throw Error('当前工作区已改变')
  }
  async function saveProject(project) {
    for (const doc of workspace.textDocuments ?? []) {
      if (doc.isDirty && doc.uri.scheme === 'file' && within(project.localRoot, doc.uri.fsPath) && !await doc.save())
        throw Error(`未能保存 ${basename(doc.uri.fsPath)}，比赛未加载修改`)
    }
  }
  function compiler(lease, sessionDir, reload = false) {
    const { project, dependencies, controller } = lease
    const argv = ['-u', '-B', project.build, '--session-root', sessionDir, '--studio-root', dependencies.sdk]
    if (reload) argv.push('--reload')
    let detail
    return spawnManaged(dependencies.python, argv, { cwd: project.root, signal: controller.signal,
      onLine: (channel, line) => {
        if (line) log(line)
        if (channel === 'stderr' && line) detail = line
      },
    }).then(({ code, reason }) => {
      if (code !== 0) throw Error(detail ?? `球队构建失败 (${reason || code})`)
    })
  }
  async function showMatch(lease = current, embedded) {
    const canShow = () => lease?.ready && current === lease && !lease.controller.signal.aborted &&
      ['running', 'finished'].includes(lease.phase)
    if (!canShow()) return
    const view = workspace.getConfiguration('brainStudio', Uri.file(lease.project.localRoot)).get('playtestView')
    const session = publicSession(lease)
    if ((embedded ?? view === 'embedded') && integration.view) {
      // Beside needs an existing editor group when Debug starts from an empty window.
      if (lease.mode === 'debug') await lease.traceOpening
      if (!canShow()) return
      return integration.view.show(session, { preserveFocus: lease.mode === 'debug' })
    }
    const url = integration.browserUrl ? integration.browserUrl(session) : session.browserUrl
    if (!await vscode.env.openExternal(Uri.parse(url)))
      throw Error('无法打开默认浏览器，可使用“在编辑器内查看比赛”')
  }
  async function bindTrace(lease, path, expectedHash) {
    if (!integration.followTrace || !path || lease.mode !== 'debug') return
    if (lease.trace && lease.tracePath === path && lease.compiledHash === expectedHash) return
    const generation = ++lease.traceGeneration
    lease.trace?.dispose()
    lease.trace = undefined
    lease.traceTargets = []
    lease.traceHash = undefined
    const active = () => current === lease && !lease.controller.signal.aborted && lease.traceGeneration === generation
    lease.breakpoints?.dispose()
    lease.breakpoints = integration.createBreakpointController?.({
      pause: ({ signal }) => requestClock(lease.ready, 'pause', undefined, signal),
      onHit: async hit => {
        try { await integration.persistBreakpointHit?.(lease.ready.sessionDir, hit) }
        catch (error) { log(`无法写入断点快照：${asText(error)}`) }
        if (!active()) return
        try { await lease.trace?.focusHit?.(hit) }
        catch (error) { log(`无法定位断点节点：${asText(error)}`) }
        if (active()) void window.showInformationMessage(hit.pauseError ? `${prefix} · 命中断点；暂停失败：${hit.pauseError}` :
          `${prefix} · 命中断点，比赛已暂停`)
      },
    })
    const source = join(lease.project.localRoot, lease.project.playtest.blueprint)
    const trace = await integration.followTrace(Uri.file(source), Uri.file(path), {
      expectedHash,
      onSeat(seat) {
        if (!active()) return
        preferredSeat = seat
        integration.view?.select(lease.ready.id, seat)
      },
      onTargets(targets, hash) {
        if (!active()) return
        lease.traceTargets = targets
        lease.traceHash = hash
      },
      onFrame(frame, hash) {
        if (!active()) return
        lease.traceSeats.add(frame.player)
        void lease.breakpoints?.observe(frame, hash).catch(error => log(`无法检查断点：${asText(error)}`))
      },
    })
    if (!active()) trace.dispose()
    else {
      lease.trace = trace
      lease.tracePath = path
      lease.compiledHash = expectedHash
      if (preferredSeat) {
        lease.trace.selectSeat?.(preferredSeat)
        integration.view?.select(lease.ready.id, preferredSeat)
      }
    }
  }
  async function run(lease, replay) {
    const { project, controller } = lease
    let failure
    let timer
    try {
      log(`\n${lease.mode === 'debug' ? 'Debug' : 'Play'} · ${project.name ?? basename(project.root)} · ${project.root}`)
      lease.dependencies = await resolveDependencies(vscode, context, project)
      assertLive(lease)
      await saveProject(project)
      assertLive(lease)
      const directory = join(context.globalStorageUri.fsPath, 'playtest')
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const storage = await realpath(directory)
      const prepared = await mkdtemp(join(storage, 'prepared-'))
      assertLive(lease)
      timer = setTimeout(() => {
        failure = Error('等待 Arena 准备就绪超时，请查看比赛输出和依赖配置')
        controller.abort(failure)
      }, 90000)
      await compiler(lease, prepared)
      assertLive(lease)
      const manifest = join(prepared, 'match.json')
      const build = JSON.parse(await readFile(manifest, 'utf8'))
      if (build.schema !== 'efc_playtest_v1' || !isSourceHash(build.sourceHash) || build.source !== project.blueprint)
        throw Error('球队构建清单与工作区蓝图不符')
      const { launcher, python, arena } = lease.dependencies
      const argv = ['-u', '-B', launcher, '--team-project', project.root, '--manifest', manifest,
        '--session-root', storage]
      if (lease.mode === 'debug') argv.push('--debug')
      if (replay) argv.push('--replay-from', replay.replayFrom, '--replay-time', String(replay.replayTime))
      let detail
      const result = await spawnManaged(python, argv, { cwd: arena, signal: controller.signal,
        onLine: (channel, line) => {
          if (!line) return
          if (channel === 'stderr') { detail = line; log(line); return }
          let event
          try { event = JSON.parse(line) } catch { log(line); return }
          if (event?.event !== 'ready') {
            if (event?.event === 'session' && typeof event.sessionDir === 'string') {
              log(`会话：${event.sessionDir}`)
              if (typeof event.logPath === 'string') log(`Arena 日志：${event.logPath}`)
            }
            if (event?.event === 'error' && typeof event.message === 'string') detail = event.message
            if (event?.event === 'finished' && lease.ready && lease.phase === 'running') {
              lease.phase = 'finished'
              lastMatchDir = lease.ready.matchDir
              log(`比赛已结束 · 录像：${lastMatchDir}`)
              render()
            }
            return
          }
          if (current !== lease || controller.signal.aborted || lease.ready) return
          try {
            lease.ready = readySession(event, storage)
          } catch (error) {
            failure = error
            controller.abort(error)
            return
          }
          clearTimeout(timer)
          lease.phase = 'running'
          log(`比赛已就绪：${lease.ready.browserUrl}\n比赛记录：${lease.ready.matchDir}\nArena 日志：${lease.ready.logPath}`)
          lease.traceOpening = bindTrace(lease, lease.ready.tracePath, build.sourceHash).catch(error => {
            if (current === lease && !controller.signal.aborted) void report(error)
          })
          render()
          void context.globalState?.update(rememberedRoot, arena)
          void showMatch(lease).catch(error => { if (current === lease) void report(error) })
        },
      })
      if (result.code !== 0 || !lease.ready)
        throw Error(detail ?? (lease.ready ? `Arena 意外退出 (${result.reason || result.code})` : 'Arena 退出时比赛还未就绪'))
      log('比赛已结束')
    } catch (error) {
      if (failure || !controller.signal.aborted) {
        log(asText(failure ?? error))
        if (!disposed) void report(failure ?? error)
      } else log('比赛已停止')
    } finally {
      clearTimeout(timer)
      if (!controller.signal.aborted) controller.abort()
      lease.breakpoints?.dispose()
      lease.trace?.dispose()
      if (lease.ready) {
        lastMatchDir = lease.ready.matchDir
        integration.view?.end(lease.ready.id, '比赛已结束')
      }
      if (current === lease) { current = undefined; render() }
    }
  }
  async function start(mode, project, replay) {
    if (disposed) return false
    if (current) throw Error('当前已有比赛，使用停止或重启')
    project ??= await chooseProject()
    if (!project || disposed) return false
    if (current) throw Error('当前已有比赛，使用停止或重启')
    const lease = current = {
      mode, project, replay, phase: 'starting', controller: new AbortController(),
      traceGeneration: 0, traceTargets: [], traceSeats: new Set(),
    }
    lastRun = { mode, project, replay }
    render()
    lease.running = run(lease, replay)
    return true
  }
  async function stop() {
    const lease = current
    if (!lease) return
    lease.phase = 'stopping'
    lease.controller.abort()
    render()
    await lease.running
    await Promise.allSettled([lease.reloading])
  }
  async function restart() {
    const old = current ?? lastRun
    if (!old) return
    await stop()
    await refresh()
    const project = validProjects().find(item => item.file === old.project.file)
    if (!project) throw Error('之前的 Playtest 项目已移除或配置无效')
    await start(old.mode, project, old.replay)
  }
  async function reload() {
    const lease = current
    if (lease?.phase !== 'running' || lease.mode !== 'debug') throw Error('请先使用 Debug 开始比赛')
    if (lease.reloading) return lease.reloading
    lease.reloading = (async () => {
      await saveProject(lease.project)
      assertLive(lease)
      await compiler(lease, lease.ready.sessionDir, true)
      assertLive(lease)
      const revision = JSON.parse(await readFile(join(lease.ready.sessionDir, 'active-strategy.json'), 'utf8'))
      if (revision.schema !== 'efc_playtest_active_v1' || !Number.isSafeInteger(revision.revision) ||
          revision.revision < 0 || !isSourceHash(revision.sourceHash))
        throw Error('Arena 未返回已激活的策略版本')
      if (lease.mode === 'debug') {
        if (typeof revision.tracePath !== 'string' || !isAbsolute(revision.tracePath) ||
          !within(lease.ready.sessionDir, revision.tracePath)) throw Error('更新后的轨迹不在本次会话目录中')
        await bindTrace(lease, revision.tracePath, revision.sourceHash)
      }
      log(`已在当前比赛加载策略版本 ${revision.revision}`)
      void window.showInformationMessage(`${prefix} · 已加载策略版本 ${revision.revision}`)
    })().finally(() => { lease.reloading = undefined })
    return lease.reloading.catch(error => {
      if (!lease.controller.signal.aborted) throw error
    })
  }
  function selectSeat(id, seat) {
    const lease = current
    if (lease?.ready?.id !== id || (seat != null && seat !== '' && !/^(blue|red)_[1-9]\d*$/.test(seat))) return
    preferredSeat = seat || ''
    lease.trace?.selectSeat?.(preferredSeat)
  }
  async function rerun(replay) {
    if (typeof replay?.replayFrom !== 'string' || !isAbsolute(replay.replayFrom) ||
        !Number.isFinite(replay.replayTime) || replay.replayTime < 0) throw Error('回放位置无效')
    const old = current
    const project = old?.ready?.matchDir === replay.replayFrom ? old.project : await chooseProject()
    if (!project) return false
    if (current !== old) throw Error('比赛已改变，请重新选择回放位置')
    await stop()
    return start('debug', project, replay)
  }
  async function shutdown() {
    if (disposed) return stop()
    disposed = true
    await stop()
    integration.view?.dispose()
  }
  const watcher = workspace.createFileSystemWatcher(`**/${manifestName}`)
  const update = () => { void refresh().catch(error => log(asText(error))) }
  context.subscriptions.push(
    { dispose: () => { void shutdown() } }, output, status, watcher,
    watcher.onDidChange(update), watcher.onDidCreate(update), watcher.onDidDelete(update),
    workspace.onDidChangeWorkspaceFolders(() => {
      if (current && !workspaces().some(folder => within(folder.uri.fsPath, current.project.localRoot))) void stop()
      update()
    }),
    workspace.onDidGrantWorkspaceTrust(update),
    window.onDidChangeActiveTextEditor(render),
    window.tabGroups.onDidChangeTabs(render),
    window.tabGroups.onDidChangeTabGroups(render),
    register('debug', () => start('debug')), register('play', () => start('play')),
    register('stop', stop), register('restart', restart), register('reload', reload),
    register('showMatch', () => showMatch()), register('showEmbedded', () => showMatch(current, true)),
    register('showOutput', () => output.show(true)),
  )
  update()
  return {
    stop, shutdown, selectSeat, rerun, getSession: () => current,
    getLastMatchDir: () => lastMatchDir,
    control: (id, action, unit) => current?.ready?.id === id ? requestClock(current.ready, action, unit) : undefined,
  }
}

module.exports = { discoverProjects, readySession, registerPlaytests, requestClock, resolveDependencies, spawnManaged }
