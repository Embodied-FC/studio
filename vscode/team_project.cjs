const { stat } = require('node:fs/promises')
const { componentNames, loadProject, manifestName, operations, optionValue,
  hasTask, prepareTask, projectPath, runTask } = require('../cli/project.cjs')

const taskLabels = {
  build: ['Build', '编译机器人应用', 'tools'],
  package: ['Package', '构建 OCI 镜像', 'package'],
  run: ['Run', '运行本地虚拟机器人', 'play'],
  play: ['Play', '加入 Arena', 'game'],
  deploy: ['Deploy', '部署到机器人', 'rocket'],
  publish: ['Publish', '发布产物', 'cloud-upload'],
}
const viewName = 'brainStudio.teamProject'

function registerTeamProjects(vscode, context, execute = runTask) {
  const { window, workspace, Uri, commands } = vscode
  const prefix = 'EFC Studio'
  const changes = new vscode.EventEmitter()
  const leases = new Map()
  let disposed = false
  const output = window.createOutputChannel('EFC Studio · Team Project')
  const tree = (label, icon, props = {}) => ({ label, iconPath: new vscode.ThemeIcon(icon), ...props })
  const expand = vscode.TreeItemCollapsibleState
  const command = (id, title, ...args) => ({ command: `brainStudio.${id}`, title, arguments: args })
  const folders = () => (workspace.workspaceFolders ?? []).filter(item => item.uri.scheme === 'file')
  const folderKey = folder => folder.uri.toString()
  const manifest = folder => Uri.joinPath(folder.uri, manifestName)
  const trusted = () => { if (!workspace.isTrusted) throw Error('请先信任当前工作区。') }
  const update = () => changes.fire()
  const report = error => { void window.showErrorMessage(`${prefix} · ${error.message}`) }

  async function listProjects() {
    return (await Promise.all(folders().map(async folder => {
      try {
        return { kind: 'project', folder, project: await loadProject(manifest(folder).fsPath) }
      } catch (error) {
        if (error.code === 'ENOENT') return undefined
        return { kind: 'invalid', folder, error }
      }
    }))).filter(Boolean)
  }

  async function getChildren(item) {
    if (!workspace.isTrusted) return item ? [] : [tree('工作区未受信任', 'shield', { description: '团队任务不可用' })]
    if (!item) return listProjects()
    const { project, folder } = item
    if (item.kind === 'project') return [
      { kind: 'manifest', folder },
      ...componentNames.map(id => ({ kind: 'component', id, folder, project, paths: project.components[id] ?? [] })),
      { kind: 'tasks', folder, project },
    ]
    if (item.kind === 'component') return Promise.all(item.paths.map(async relative => {
      try {
        const path = await projectPath(project, relative)
        return { kind: 'path', relative, uri: Uri.file(path), directory: (await stat(path)).isDirectory() }
      } catch {
        return { kind: 'path', relative }
      }
    }))
    if (item.kind === 'tasks')
      return Object.keys(operations).map(id => ({ kind: 'task', id, folder, configured: hasTask(project, id) }))
    return []
  }

  function getTreeItem(item) {
    const { folder, id, kind } = item
    if (kind === 'project') return tree(item.project.name ?? folder.name, 'root-folder', {
      id: folderKey(folder), collapsibleState: expand.Expanded, description: manifestName, tooltip: folder.uri.fsPath,
    })
    if (kind === 'invalid') return tree(folder.name, 'error', {
      description: `${manifestName} 无法读取`, tooltip: item.error.message,
      command: command('teamManifest', '打开项目清单', folderKey(folder)),
    })
    if (kind === 'manifest') return tree(manifestName, 'file-code', {
      command: command('teamManifest', '打开项目清单', folderKey(folder)),
    })
    if (kind === 'component') return tree(id[0].toUpperCase() + id.slice(1), 'folder', {
      id: `${folderKey(folder)}:${id}`, collapsibleState: item.paths.length ? expand.Collapsed : expand.None,
      description: item.paths.length ? `${item.paths.length} 项` : '未配置',
    })
    if (kind === 'tasks') return tree('工作流', 'list-tree', {
      id: `${folderKey(folder)}:tasks`, collapsibleState: expand.Expanded,
    })
    if (kind === 'path') return tree(item.relative, item.directory ? 'folder' : 'file', {
      description: item.uri ? undefined : '路径不可用', tooltip: item.relative,
      command: item.uri ? {
        command: item.directory ? 'revealInExplorer' : 'vscode.open',
        title: item.directory ? '在资源管理器显示' : '打开文件', arguments: [item.uri],
      } : undefined,
    })
    if (kind === 'task') {
      const [label, detail, icon] = taskLabels[id]
      const lease = leases.get(folderKey(folder))
      return tree(label, lease?.id === id ? 'sync~spin' : item.configured ? icon : 'circle-slash', {
        id: `${folderKey(folder)}:task:${id}`,
        description: lease?.id === id ? lease.status : !item.configured ? '未配置' : lease ? '另一个任务正在运行' : detail,
        tooltip: item.configured ? detail : `在 ${manifestName} 中声明 ${id === 'package' ? 'image 或 tasks.package' : `tasks.${id}`} 后可用`,
        command: lease?.id === id ? command('teamCancel', `取消 ${label}`, folderKey(folder)) :
          item.configured && !lease ? command(`team.${id}`, label, folderKey(folder)) : undefined,
      })
    }
    return item
  }

  async function chooseFolder(key) {
    const local = folders()
    if (key !== undefined) {
      const selected = local.find(item => folderKey(item) === key)
      if (!selected) throw Error('当前工作区不再包含该项目。')
      return selected
    }
    if (!local.length) throw Error(`请在 VS Code 中打开含 ${manifestName} 的本地项目。`)
    if (local.length === 1) return local[0]
    const candidates = (await listProjects()).map(({ folder, project, error }) => ({
      label: project?.name ?? folder.name, description: error ? `${manifestName} 无法读取` : folder.uri.fsPath, folder,
    }))
    if (!candidates.length) throw Error(`当前工作区未找到 ${manifestName}。`)
    if (candidates.length === 1) return candidates[0].folder
    return (await window.showQuickPick(candidates, { title: `${prefix} · 选择球队项目` }))?.folder
  }

  async function pickOption(id, project) {
    const spec = operations[id]
    if (spec.values) {
      const preferred = id === 'package' && !project.tasks.package ? project.image?.platform : undefined
      const values = preferred ? [preferred, ...spec.values.filter(value => value !== preferred)] : spec.values
      return window.showQuickPick(values, { title: `${prefix} · 选择 OCI 目标平台` })
    }
    if (spec.option) return window.showInputBox({
      title: `${prefix} · ${id === 'play' ? 'Arena 地址' : '机器人地址'}`, placeHolder: spec.example,
      validateInput: value => { try { optionValue(id, value) } catch (error) { return error.message } },
    })
  }

  async function perform(id, key) {
    if (disposed) return
    trusted()
    const folder = await chooseFolder(key)
    if (!folder) return
    key = folderKey(folder)
    const load = () => loadProject(manifest(folder).fsPath).catch(error => {
      if (error.code === 'ENOENT') throw Error(`项目未配置 ${manifestName}。`)
      throw error
    })
    const project = await load()
    if (!hasTask(project, id)) throw Error(`${taskLabels[id][0]} 不可用：请在 ${manifestName} 配置 ${id === 'package' ? 'image 或 tasks.package' : `tasks.${id}`}。`)
    if (leases.has(key)) throw Error('该项目已有进行中的任务。')
    const lease = { id, status: '等待参数', controller: new AbortController() }
    leases.set(key, lease)
    update()
    try {
      const value = await pickOption(id, project)
      if ((operations[id].option && value === undefined) || lease.controller.signal.aborted) return
      trusted()
      await chooseFolder(key)
      const latest = await load()
      const task = await prepareTask(latest, id, value)
      const name = taskLabels[id][0]
      if (id === 'deploy' || id === 'publish') {
        const confirm = `执行 ${name}`
        const choice = await window.showWarningMessage(`${prefix} · ${id === 'deploy' ? `部署到 ${value}` : '发布产物'}`, {
          modal: true, detail: `项目：${latest.name ?? folder.name}\n${JSON.stringify(task.argv)}`,
        }, confirm)
        if (choice !== confirm) return
      }
      trusted()
      await chooseFolder(key)
      if (disposed || lease.controller.signal.aborted) return
      lease.status = '正在执行 · 点击取消'
      update()
      output.appendLine(`\n${name} · ${latest.name ?? folder.name}\ncwd: ${task.cwd}\nargv: ${JSON.stringify(task.argv)}`)
      output.show(true)
      lease.running = window.withProgress({ location: vscode.ProgressLocation.Notification,
        title: `${prefix} · ${name}`, cancellable: true }, async (_, token) => {
        const cancel = token.onCancellationRequested(() => lease.controller.abort())
        if (token.isCancellationRequested) lease.controller.abort()
        const stdout = new TextDecoder(), stderr = new TextDecoder()
        try {
          return await execute(task, {
            signal: lease.controller.signal, stdio: ['ignore', 'pipe', 'pipe'],
            onStdout: chunk => output.append(stdout.decode(chunk, { stream: true })),
            onStderr: chunk => output.append(stderr.decode(chunk, { stream: true })),
          })
        } finally {
          cancel.dispose()
          output.append(stdout.decode())
          output.append(stderr.decode())
        }
      })
      const result = await lease.running
      const message = task.image && !result.cancelled && result.code === 0
        ? `已构建并验证 ${task.image.tag} · ${task.image.platform}`
        : `${name} ${result.cancelled ? '已取消' : result.code === 0 ? '已完成' : '失败'}${result.signal ? ` · ${result.signal}` : ''} · 退出码 ${result.code}`
      output.appendLine(`\n${message}`)
      if (result.code !== 0 && !result.cancelled) throw Error(message)
      if (!result.cancelled) void window.showInformationMessage(`${prefix} · ${message}`)
    } finally {
      leases.delete(key)
      update()
    }
  }

  const watcher = workspace.createFileSystemWatcher(`**/${manifestName}`)
  const cancel = key => {
    const lease = leases.get(key)
    if (!lease) return
    lease.status = '正在取消'
    lease.controller.abort()
    update()
  }
  async function stop() {
    if (!disposed) {
      for (const key of leases.keys()) cancel(key)
      disposed = true
    }
    await Promise.allSettled([...leases.values()].map(lease => lease.running))
  }
  context.subscriptions.push(
    { dispose: () => { void stop() } }, changes, output, watcher,
    watcher.onDidCreate(update), watcher.onDidDelete(update), watcher.onDidChange(update),
    workspace.onDidChangeWorkspaceFolders(event => {
      for (const folder of event.removed) cancel(folderKey(folder))
      update()
    }),
    workspace.onDidGrantWorkspaceTrust(update),
    window.registerTreeDataProvider(viewName, { onDidChangeTreeData: changes.event, getChildren, getTreeItem }),
    commands.registerCommand('brainStudio.teamRefresh', update),
    commands.registerCommand('brainStudio.teamCancel', cancel),
    commands.registerCommand('brainStudio.teamManifest', async key => {
      try {
        const folder = await chooseFolder(key)
        if (folder) await window.showTextDocument(manifest(folder))
      } catch (error) { report(error) }
    }),
    ...Object.keys(operations).map(id => commands.registerCommand(`brainStudio.team.${id}`, async key => {
      try { await perform(id, typeof key === 'string' ? key : undefined) }
      catch (error) { report(error) }
    })),
  )
  return stop
}

module.exports = { registerTeamProjects, viewName }
