const { createHash, randomBytes } = require('node:crypto')
const { access, readFile, realpath } = require('node:fs/promises')
const { basename, join } = require('node:path')
const { loadProject, manifestName } = require('../cli/project.cjs')
const { chooseSkillPackage, chooseTeamSheet, labPython, listLabSkills, projectFolder } = require('./lab_skills.cjs')
const { makeTrainingRuns } = require('./training_runs.cjs')
const { makeTrainingTasks } = require('./training_tasks.cjs')
const { openBlueprint } = require('./workbench.cjs')

const viewType = 'brainStudio.trainingCenter'
const title = 'EFC Studio · 训练中心'
const skillOperations = new Set(['importSkill', 'bindSkill', 'matchTeam'])

async function resolveTrainingProject(vscode, teamsOnly, key) {
  const { workspace, window } = vscode
  if (workspace.isTrusted === false) throw Error('请在受信任的工作区使用训练中心。')
  async function fromFolder(uri) {
    const path = await realpath(uri.fsPath)
    const project = await loadProject(path).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    return project
      ? { project: { path: project.root, name: project.name ?? basename(project.root), manifest: project.file } }
      : { project: { path, name: basename(path) } }
  }
  if (!teamsOnly) {
    const folder = await projectFolder(vscode)
    return folder ? (await fromFolder(folder)).project : undefined
  }
  const folders = (workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
  if (key) {
    const folder = folders.find(folder => folder.uri.toString() === key)
    if (!folder) throw Error('当前工作区不包含该球队项目。')
    const { project } = await fromFolder(folder.uri)
    if (!project.manifest) throw Error(`请选择含 ${manifestName} 的球队项目。`)
    return project
  }
  const candidates = await Promise.all(folders.map(({ uri }) =>
    fromFolder(uri).catch(error => ({ error }))))
  const projects = candidates.flatMap(({ project }) => project?.manifest ? [project] : [])
  if (!projects.length) {
    const invalid = candidates.find(item => item.error)
    if (invalid) throw invalid.error
    throw Error(`请先在 VS Code 打开根目录含 ${manifestName} 的球队项目。`)
  }
  if (projects.length === 1) return projects[0]
  return (await window.showQuickPick(projects.map(project => ({
    label: project.name, description: project.path, project,
  })), { title: `${title} · 选择球队项目` }))?.project
}

function trainingHtml(vscode, webview, media, source, kit = media) {
  const nonce = randomBytes(18).toString('base64')
  const local = webview.cspSource
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${local} 'unsafe-inline'; font-src ${local}; img-src ${local} data:; script-src 'nonce-${nonce}';">`
  return source.replace('<head>', `<head>\n${csp}`)
    .replace(/\b(src|href)=(["'])(?:\.\/)?([a-z0-9_-]+\.(?:css|js|png|webp|svg))\2/gi,
      (_match, attr, quote, name) => `${attr}=${quote}${webview.asWebviewUri(vscode.Uri.joinPath(name.startsWith('training-kit.') ? kit : media, name))}${quote}`)
    .replace(/<script(?=[\s>])/gi, `<script nonce="${nonce}"`)
}

function registerTrainingCenter(vscode, context) {
  const { commands, Uri, ViewColumn, window } = vscode
  const projects = new Map()
  const mediaRoot = Uri.joinPath(context.extensionUri, 'media')
  const media = Uri.joinPath(mediaRoot, 'training-center')
  const kit = Uri.joinPath(context.extensionUri, 'out', 'training')
  let opening = false
  const showError = error => void window.showErrorMessage(`${title} · ${error.message}`)
  const publish = (project, state = project.runs.state()) => {
    if (project.panel && project.tasks)
      void project.panel.webview.postMessage({ ...state, task: project.tasks.state(), skills: project.catalog })
  }

  function refreshSkills(project) {
    if (project.catalogLoading) return project.catalogLoading
    project.catalog = { status: 'loading', items: project.catalog.items }
    publish(project)
    project.catalogLoading = listLabSkills(vscode, context, project.identity.path).then(items => {
      if (!Array.isArray(items)) throw Error('Lab 返回了无效的技能列表。')
      project.catalog = { status: 'ready', items }
    }).catch(error => {
      project.catalog = { status: 'error', items: [], error: error.message }
    }).finally(() => {
      project.catalogLoading = undefined
      publish(project)
    })
    return project.catalogLoading
  }

  function navigate(project) {
    if (!project.requestedView || !project.webviewReady) return
    void project.panel.webview.postMessage({ type: 'navigate', view: project.requestedView })
    project.requestedView = undefined
  }

  async function openCenter(teamsOnly = false, key, view) {
    if (opening) return
    opening = true
    try {
      const identity = await resolveTrainingProject(vscode, teamsOnly, key)
      if (!identity) return
      const { path } = identity
      let project = projects.get(path)
      if (!project) {
        project = { identity, key: createHash('sha256').update(path).digest('hex'), catalog: { status: 'idle', items: [] } }
        project.storage = join((context.storageUri ?? context.globalStorageUri).fsPath, 'training-center', project.key)
        project.runs = makeTrainingRuns({
          root: project.storage, project: identity,
          python: () => labPython(vscode, context, path),
          update: state => publish(project, state),
          persistenceError: showError,
        })
        await project.runs.ready
        projects.set(path, project)
      } else {
        project.identity.name = identity.name
        project.identity.manifest = identity.manifest
      }
      if (view) project.requestedView = view
      if (project.panel) {
        project.panel.reveal()
        navigate(project)
        await Promise.all([project.runs.dispatch({ type: 'refresh' }), project.tasks.refresh()])
        return
      }
      const source = await readFile(Uri.joinPath(media, 'index.html').fsPath, 'utf8')
      const panel = window.createWebviewPanel(viewType, title, ViewColumn.Active, {
        enableScripts: true, localResourceRoots: [mediaRoot, kit], retainContextWhenHidden: true,
      })
      panel.iconPath = Uri.joinPath(mediaRoot, 'efc-studio.svg')
      project.panel = panel
      const tasks = project.tasks = makeTrainingTasks({
        vscode, context, project: project.identity, key: project.key,
        python: () => labPython(vscode, context, path),
        update: () => publish(project),
      })
      const receiver = panel.webview.onDidReceiveMessage(async message => {
        const taskAction = typeof message?.type === 'string' && message.type.startsWith('task.')
        const requestId = typeof message?.requestId === 'string' ? message.requestId : undefined
        try {
          if (project.picking && ['train', 'resume', 'evaluate', 'export', 'match'].includes(message?.type))
            throw Error('请先完成文件选择。')
          if (taskAction) {
            const handled = await tasks.dispatch(message)
            if (project.panel === panel) void panel.webview.postMessage({
              type: 'task.result', action: message.type, requestId, ...(!handled && { canceled: true }),
            })
          } else if (message?.type === 'ready' || message?.type === 'refresh') {
            if (message.type === 'ready') {
              project.webviewReady = true
              navigate(project)
            }
            await Promise.all([project.runs.dispatch(message), tasks.refresh()])
          } else if (message?.type === 'skills.refresh') {
            await refreshSkills(project)
          } else if (skillOperations.has(message?.type)) {
            if (project.picking || project.runs.state().activeJobId) throw Error('此项目已有作业或文件选择正在进行。')
            let selected
            project.picking = true
            try {
              const lastTeam = project.runs.state().skillJobs.find(job =>
                job.kind === 'bindSkill' && job.id === message.teamJobId && job.status === 'succeeded')
              selected = message.type === 'importSkill' ? await chooseSkillPackage(vscode, path)
                : message.type === 'matchTeam' && lastTeam
                  ? lastTeam.result.team : await chooseTeamSheet(vscode, path, message.type === 'bindSkill')
            } finally { project.picking = false }
            if (project.panel !== panel) return
            if (!selected) return void panel.webview.postMessage({ type: 'skill.cancelled' })
            await project.runs.dispatch(message, selected)
            if (message.type === 'importSkill') {
              await project.catalogLoading
              await refreshSkills(project)
            }
          } else if (message?.type === 'skills.graph') {
            const skill = project.catalog.items.find(item => item.sha256 === message.sha256)
            if (!skill || !/^[a-f0-9]{64}$/.test(skill.sha256)) throw Error('请选择已导入的行走技能。')
            const graph = Uri.file(join(path, 'graph', `efc_walk_${skill.sha256}.py`))
            await access(graph.fsPath)
            await openBlueprint(vscode, graph, ViewColumn.Active)
          } else if (message?.type === 'skills.report') {
            const job = project.runs.state().skillJobs.find(item => item.id === message.jobId &&
              item.kind === 'matchTeam' && item.status === 'succeeded')
            if (!job) throw Error('未找到已完成的比赛报告。')
            const report = Uri.file(join(project.storage, 'matches', job.id, 'match.json'))
            await window.showTextDocument(report, { preview: false })
          } else if (message?.type === 'reveal') {
            const run = project.runs.state().runs.find(item => item.id === message.runId)
            if (!run) throw Error('未找到运行记录。')
            const target = message.artifact === 'team' && run.export?.status === 'succeeded'
              ? run.export.result.team : run.path
            await access(target).catch(() => { throw Error('产物尚未生成，或已被删除。') })
            // VS Code's built in file-manager reveal works for both report files and run folders.
            await commands.executeCommand('revealFileInOS', Uri.file(target))
          } else if (message?.type === 'train' && message.taskRevision !== undefined) {
            let frozen
            try { frozen = await tasks.getSelectedSource(message.taskRevision) } catch (error) {
              await tasks.refresh()
              throw error
            }
            if (project.panel === panel) await project.runs.dispatch(message, frozen)
          } else {
            await project.runs.dispatch(message)
            if (message?.type === 'export' && project.catalog.status !== 'idle') {
              await project.catalogLoading
              await refreshSkills(project)
            }
          }
        } catch (error) {
          if (project.panel === panel) void panel.webview.postMessage({
            type: 'error', message: error.message,
            ...(taskAction && { action: message.type, requestId, range: error.range }),
          })
        }
      })
      panel.onDidDispose(() => {
        receiver.dispose()
        tasks.dispose()
        if (project.panel === panel) {
          project.panel = project.tasks = undefined
          project.webviewReady = false
        }
      })
      panel.webview.html = trainingHtml(vscode, panel.webview, media, source, kit)
    } catch (error) { showError(error) } finally { opening = false }
  }

  context.subscriptions.push(
    commands.registerCommand(viewType, () => openCenter()),
    commands.registerCommand('brainStudio.teamTrainingCenter', key =>
      openCenter(true, typeof key === 'string' && key.startsWith('file:') ? key : undefined)),
    ...['importLabSkill', 'bindLabSkill', 'runLabTeam'].map(id =>
      commands.registerCommand(`brainStudio.${id}`, () => openCenter(false, undefined, 'skills'))),
  )
  return () => Promise.all([...projects.values()].map(project => {
    project.tasks?.dispose()
    return project.runs.stop()
  }))
}

module.exports = { registerTrainingCenter, resolveTrainingProject, trainingHtml }
