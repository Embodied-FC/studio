const { accessSync, constants, existsSync, statSync } = require('node:fs')
const { lstat, realpath, stat } = require('node:fs/promises')
const { basename, dirname, isAbsolute, join, resolve } = require('node:path')

const command = 'brainStudio.training.experiment'
const taskType = 'efc-experiment'
const title = 'EFC Studio · 实验训练器'
const trainers = [
  { id: 'decision', label: '决策（Decision）', description: '离线学习单个球员的有球决策' },
  { id: 'team', label: '团队（Team）', description: '离线学习球队的角色分配' },
  { id: 'end-to-end', label: '端到端（End-to-end）', description: '仿真中的 T2 原地平衡，需要 EFC Lab 和 Arena' },
]
const actions = [
  { id: 'train', label: '训练', description: '创建一个新的运行目录' },
  { id: 'evaluate', label: '评估', description: '从已有运行目录加载检查点' },
]

function* ancestors(folder) {
  while (folder) {
    yield folder
    const parent = dirname(folder)
    if (parent === folder) return
    folder = parent
  }
}

function executable(path) {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile() }
  catch { return false }
}

function dependencies(config, roots, endToEnd) {
  const setting = endToEnd ? 'skillPython' : 'sourcePython'
  const configured = config.get(setting)
  if (configured && (!isAbsolute(configured) || !executable(configured)))
    throw Error(`请在 brainStudio.${setting} 中填写可执行的 Python 绝对路径。`)
  const windows = process.platform === 'win32'
  if (!endToEnd) return {
    python: configured || (process.platform === 'darwin' &&
      ['/opt/homebrew/bin/python3', '/usr/local/bin/python3'].find(executable)) || (windows ? 'python' : 'python3'),
  }

  const python = configured || roots.flatMap(root => [root, join(root, 'lab'), join(root, 'studio', 'lab')])
    .filter(root => existsSync(join(root, 'efc_lab', 'arena.py')))
    .map(root => join(root, '.venv', ...(windows ? ['Scripts', 'python.exe'] : ['bin', 'python'])))
    .find(executable)
  if (!python) throw Error('端到端训练需要 EFC Lab 环境。请在 brainStudio.skillPython 中填写 Lab Python 的绝对路径。')

  const explicitArena = config.get('playtestArenaRoot') || process.env.EFC_ARENA_ROOT
  const arena = (explicitArena ? [explicitArena] : roots.flatMap(root => [root, join(root, 'arena')]))
    .find(root => isAbsolute(root) && existsSync(join(root, 'robocup_core', 'backends', 'mujoco', 'scene.py')) &&
      existsSync(join(root, 'robots', 't2', 'profile.py')))
  if (!arena) throw Error('端到端训练需要 EFC Arena 源码。请检查 brainStudio.playtestArenaRoot 或 EFC_ARENA_ROOT。')
  return { python, env: { EFC_ARENA_ROOT: arena } }
}

async function chooseFolder(vscode) {
  const { workspace, window } = vscode
  const folders = (workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
  if (!folders.length) throw Error('请先在 VS Code 打开一个本地文件夹。')
  const active = window.activeTextEditor?.document.uri ?? window.tabGroups?.activeTabGroup.activeTab?.input?.uri
  const current = active?.scheme === 'file' && workspace.getWorkspaceFolder(active)
  if (current) return current
  if (folders.length === 1) return folders[0]
  return (await window.showQuickPick(folders.map(folder => ({
    label: folder.name, description: folder.uri.fsPath, folder,
  })), { title: `${title} · 选择工作区` }))?.folder
}

async function outputPath(cwd, value) {
  const path = value.trim()
  if (!path) throw Error('请输入一个新的输出目录。')
  const target = resolve(cwd, path)
  if (await lstat(target).then(() => true, error => {
    if (error.code === 'ENOENT') return false
    throw error
  })) throw Error('输出目录已存在，请使用新目录。')
  return target
}

function registerExperimentalTrainers(vscode, context) {
  const { commands, window, workspace, Uri, tasks, Task, ProcessExecution, TaskRevealKind, TaskPanelKind } = vscode
  let launching = false
  context.subscriptions.push(commands.registerCommand(command, async () => {
    if (launching) return
    launching = true
    try {
      if (!workspace.isTrusted) throw Error('请先信任当前工作区。')
      const trainer = await window.showQuickPick(trainers, { title: `${title} · 选择训练器` })
      if (!trainer) return
      const action = await window.showQuickPick(actions, { title: `${title} · ${trainer.label}` })
      if (!action) return
      const folder = await chooseFolder(vscode)
      if (!folder) return
      const cwd = await realpath(folder.uri.fsPath)
      const script = context.asAbsolutePath(join('out', 'trainers', trainer.id, 'train.py'))
      if (!existsSync(script)) throw Error('未找到内置训练器，请重新安装 EFC Studio。')
      const roots = [...new Set([...ancestors(cwd), ...ancestors(context.extensionUri.fsPath)])]
      const { python, env } = dependencies(workspace.getConfiguration('brainStudio', folder.uri), roots, trainer.id === 'end-to-end')

      let target
      if (action.id === 'train') {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
        const path = await window.showInputBox({
          title: `${title} · 输出目录`,
          prompt: '使用新的目录。相对路径以选中的工作区为起点。',
          value: join('output', 'experiments', `${trainer.id}-${timestamp}`),
          validateInput: value => outputPath(cwd, value).then(() => undefined, error => error.message),
        })
        if (path === undefined) return
        target = await outputPath(cwd, path)
      } else {
        const [run] = await window.showOpenDialog({
          title: `${title} · 选择运行目录`, openLabel: '评估', defaultUri: Uri.file(cwd),
          canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
        }) ?? []
        if (!run) return
        if (run.scheme !== 'file') throw Error('请选择本地运行目录。')
        target = await realpath(run.fsPath)
        if (!await stat(join(target, 'run.json')).then(file => file.isFile(), () => false))
          throw Error('此目录缺少 run.json，请选择该训练器生成的运行目录。')
        if (trainer.id === 'end-to-end') {
          const proceed = '评估可信检查点'
          if (await window.showWarningMessage('加载端到端检查点可能执行其中的代码。请确认你信任这个运行目录的来源。',
            { modal: true, detail: target }, proceed) !== proceed) return
        }
      }
      if (!workspace.isTrusted) throw Error('请先信任当前工作区。')
      if (!(workspace.workspaceFolders ?? []).some(item => item.uri.fsPath === folder.uri.fsPath))
        throw Error('所选工作区已关闭，请重试。')
      if (tasks.taskExecutions.some(({ task }) => task.definition.type === taskType && task.definition.target === target))
        throw Error('此运行目录已有任务正在执行。')

      const definition = { type: taskType, trainer: trainer.id, operation: action.id, target }
      // Ignore user-site imports and PYTHONPATH, but allow bundled sibling Python modules.
      const args = ['-E', '-s', '-B', '-u', script, action.id, action.id === 'train' ? '--output' : '--run', target]
      const task = new Task(definition, folder, `${trainer.label} · ${action.label} · ${basename(target)}`, title,
        new ProcessExecution(python, args, { cwd, ...(env && { env }) }), [])
      task.presentationOptions = { reveal: TaskRevealKind.Always, panel: TaskPanelKind.Dedicated, focus: true }
      await tasks.executeTask(task)
    } catch (error) {
      void window.showErrorMessage(`${title} · ${error.message}`)
    } finally {
      launching = false
    }
  }))
}

module.exports = { registerExperimentalTrainers }
