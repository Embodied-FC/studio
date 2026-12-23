const { execFile } = require('node:child_process')
const { existsSync } = require('node:fs')
const { dirname, isAbsolute, join } = require('node:path')
const { promisify } = require('node:util')

const exec = promisify(execFile)
const title = 'EFC Studio · 训练中心'

function labPython(vscode, context, project) {
  const configured = vscode.workspace.getConfiguration('brainStudio').get('skillPython')
  if (configured) {
    if (!isAbsolute(configured)) throw Error('请为 brainStudio.skillPython 配置 Lab Python 的绝对路径')
    return configured
  }
  const binary = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']
  const roots = [
    context.asAbsolutePath('lab'),
    context.asAbsolutePath(join('..', 'lab')),
  ]
  for (let folder = project; folder; folder = dirname(folder)) {
    roots.push(join(folder, 'studio', 'lab'), join(folder, 'lab'), folder)
    if (folder === dirname(folder)) break
  }
  for (const root of roots) {
    const candidate = join(root, '.venv', ...binary)
    if (existsSync(join(root, 'efc_lab', 'studio.py')) && existsSync(candidate)) return candidate
  }
  return process.platform === 'win32' ? 'python' : 'python3'
}

async function lab(vscode, context, project, module, args, timeout = 120000) {
  const python = labPython(vscode, context, project)
  let output
  try {
    output = await exec(python, ['-I', '-B', '-m', `efc_lab.${module}`, ...args], {
      cwd: project, timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
    })
  } catch (error) {
    const detail = error.stderr?.trim()
    if (error.code === 'ENOENT' || detail?.includes("No module named 'efc_lab'"))
      throw Error('请在 brainStudio.skillPython 中配置已安装 EFC Lab 的 Python 解释器')
    if (error.killed) throw Error('Lab 操作超时，请检查 Python 环境并重试')
    throw Error(detail?.split('\n').at(-1) || error.message)
  }
  try {
    return JSON.parse(output.stdout)
  } catch {
    throw Error('Lab 完成操作，但没有返回有效的结果')
  }
}

async function projectFolder(vscode) {
  const { workspace, window } = vscode
  if (workspace.isTrusted === false) throw Error('请在受信任的工作区使用 Lab 技能')
  const folders = workspace.workspaceFolders?.filter(item => item.uri.scheme === 'file') || []
  if (!folders.length) throw Error('请先在 VS Code 打开一个本地 Studio 项目文件夹')
  const active = window.activeTextEditor?.document.uri ?? window.tabGroups?.activeTabGroup.activeTab?.input?.uri
  const current = active?.scheme === 'file' && workspace.getWorkspaceFolder(active)
  if (current) return current.uri
  if (folders.length === 1) return folders[0].uri
  return (await window.showQuickPick(folders.map(({ name, uri }) => ({
    label: name, description: uri.fsPath, uri
  })), { title: `${title} · 选择项目` }))?.uri
}

async function chooseSkillPackage(vscode, root) {
  const { window, Uri } = vscode
  const [source] = await window.showOpenDialog({
    title: `${title} · 导入技能包`, openLabel: '导入', defaultUri: Uri.file(root),
    canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
  }) ?? []
  if (!source) return
  if (source.scheme !== 'file') throw Error('请选择本地技能包目录')
  const approve = '加载可信技能包'
  const accepted = await window.showWarningMessage('PyTorch 将加载所选目录中的策略。请确认你信任它的来源。', {
    modal: true, detail: source.fsPath,
  }, approve)
  if (accepted === approve) return source.fsPath
}

async function chooseTeamSheet(vscode, root, save) {
  const { window, Uri } = vscode
  const options = { defaultUri: Uri.file(join(root, 'team.json')), filters: { JSON: ['json'] } }
  const target = save
    ? await window.showSaveDialog({ ...options, title: `${title} · 保存 Arena 球队配置`, saveLabel: '绑定至蓝方 1 号' })
    : (await window.showOpenDialog({
      ...options, title: `${title} · 选择球队配置`, openLabel: '在 Arena 试跑',
      canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
    }))?.[0]
  if (!target) return
  if (target.scheme !== 'file') throw Error('请选择本地球队配置')
  return target.fsPath
}

const listLabSkills = (vscode, context, root) => lab(vscode, context, root, 'studio', ['list', root], 15000)

module.exports = { labPython, projectFolder, chooseSkillPackage, chooseTeamSheet, listLabSkills }
