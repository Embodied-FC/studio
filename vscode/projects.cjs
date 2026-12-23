const fs = require('node:fs/promises')
const { dirname, join } = require('node:path')
const starterTemplate = require('./starter_template.cjs')
const { openBlueprint } = require('./workbench.cjs')

const projectFile = '.efc-studio.json'
const studioLicense = 'LICENSE.txt'
const projectTemplates = [
  { id: 'starter-team', label: 'Starter Team · 射门试玩', description: '编辑球队决策蓝图，在本机 Arena 试踢一球',
    ...starterTemplate },
  { id: 'python-starter', label: '空白 Python 蓝图', description: '从一张可运行的决策图开始',
    graph: 'main.py', files: ['templates/python-starter/main.py', 'templates/python-starter/README.md'] },
  { id: 'python-soccer', label: 'Python 足球示例', description: '行为、决策、技能图与 BehaviorTree.CPP XML',
    graph: 'striker.py', files: ['examples/python-source/striker.py', 'examples/python-source/utility.py',
      'examples/python-source/tree.xml', 'templates/python-soccer/README.md'] },
  { id: 'cpp-soccer', label: 'C++ 节点 + Python 蓝图', description: '可直接编辑；运行需要手动构建',
    graph: 'decision.py', files: ['examples/cpp-source/decision.py', 'examples/cpp-source/football.cpp',
      'examples/cpp-source/README.md', 'templates/cpp-soccer/football_nodes.pyi'] },
  { id: 'team-container', label: '球队容器 · 打包入门', description: '可打包运行的容器示例；需要自行接入球员程序',
    files: ['templates/team-container/efc.yaml', 'templates/team-container/start.sh', 'templates/team-container/README.md'],
    executable: ['start.sh'] },
]

function projectNameError(value) {
  const name = value.trim()
  if (!name) return '请输入项目名称。'
  if (Buffer.byteLength(name) > 160 || name.endsWith('.') ||
      /[<>:"/\\|?*\p{Cc}]/u.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name))
    return '请输入可用的文件夹名称，避免路径分隔符、结尾的句点和系统保留名称。'
}

async function writeProject(context, parentPath, name, templateId) {
  const problem = projectNameError(name)
  if (problem) throw Error(problem)
  const template = projectTemplates.find(item => item.id === templateId)
  if (!template) throw Error('未知的项目模板。')

  // Read the entire template before claiming a folder. mkdir rejects existing files and directories.
  const files = await Promise.all(template.files.map(async path => template.root
    ? [path, await fs.readFile(context.asAbsolutePath(`${template.root}/${template.assetName(path)}`))]
    : [path.split('/').at(-1), await fs.readFile(context.asAbsolutePath(path))]))
  if (!template.root) files.push(['LICENSE', await fs.readFile(context.asAbsolutePath(studioLicense))])
  files.push([projectFile, `${JSON.stringify({ version: 1, template: template.id }, null, 2)}\n`])
  const output = join(parentPath, name.trim())
  try {
    await fs.mkdir(output)
  } catch (error) {
    if (error.code === 'EEXIST') throw Error(`项目路径已存在，未覆盖：${output}`)
    throw error
  }
  const created = [], directories = new Set()
  async function ensureDirectory(path) {
    if (path === output || directories.has(path)) return
    await ensureDirectory(dirname(path))
    await fs.mkdir(path)
    directories.add(path)
  }
  try {
    for (const [name, bytes] of files) {
      const target = join(output, name)
      await ensureDirectory(dirname(target))
      const handle = await fs.open(target, 'wx')
      created.push(target)
      try { await handle.writeFile(bytes) } finally { await handle.close() }
      if (template.executable?.includes(name)) await fs.chmod(target, 0o755)
    }
    return output
  } catch (error) {
    // Remove only files created by this operation, then the empty directory if possible.
    await Promise.allSettled(created.map(path => fs.unlink(path)))
    for (const path of [...directories].reverse()) await fs.rmdir(path).catch(() => {})
    await fs.rmdir(output).catch(() => {})
    throw error
  }
}

async function createProject(vscode, context) {
  const { window, workspace, Uri, commands } = vscode
  const template = await window.showQuickPick(projectTemplates, {
    title: 'EFC Studio · 新建项目 (1/3)', placeHolder: '选择项目模板',
  })
  if (!template) return
  const name = await window.showInputBox({
    title: 'EFC Studio · 新建项目 (2/3)', prompt: '输入即将创建的文件夹名称',
    placeHolder: '我的蓝图项目', validateInput: projectNameError,
  })
  if (name === undefined) return
  const [parent] = await window.showOpenDialog({
    title: 'EFC Studio · 新建项目 (3/3) · 选择父文件夹',
    canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
    openLabel: '在这里创建项目', defaultUri: workspace.workspaceFolders?.[0]?.uri,
  }) ?? []
  if (!parent) return
  if (parent.scheme !== 'file') throw Error('请选择本地文件夹。')

  const output = await writeProject(context, parent.fsPath, name, template.id)
  const forceNewWindow = !!workspace.workspaceFolders?.length || !!workspace.workspaceFile
  await commands.executeCommand('vscode.openFolder', Uri.file(output), {
    forceNewWindow, forceReuseWindow: !forceNewWindow,
  })
}

async function openInitialBlueprint(vscode, context) {
  const { workspace, Uri, ViewColumn } = vscode
  const folders = workspace.workspaceFolders
  if (!workspace.isTrusted || folders?.length !== 1 || folders[0].uri.scheme !== 'file' ||
      context.workspaceState.get('initialBlueprintOpened')) return
  const root = folders[0].uri
  let entry
  try {
    const path = join(root.fsPath, projectFile)
    const stat = await fs.lstat(path)
    if (!stat.isFile() || stat.size > 2048) return
    const marker = JSON.parse(await fs.readFile(path, 'utf8'))
    if (marker?.version !== 1) return
    entry = projectTemplates.find(template => template.id === marker.template)?.graph
    if (!entry || !(await fs.lstat(join(root.fsPath, entry))).isFile()) return
    for (let dir = dirname(entry); dir !== '.'; dir = dirname(dir))
      if (!(await fs.lstat(join(root.fsPath, dir))).isDirectory()) return
  } catch { return }
  await openBlueprint(vscode, Uri.joinPath(root, entry), ViewColumn.Active)
  await context.workspaceState.update('initialBlueprintOpened', true)
}

// Source references are chosen by the extension, never executable paths from a graph.
const examples = [
  { label: 'python-source', description: 'Python · Behavior / Decision / Skill · BehaviorTree.CPP XML',
    id: 'python-source', graph: 'striker.py' },
  { label: 'cpp-source', description: 'C++17 函数注册 · Python 决策图 · 需手动构建',
    id: 'cpp-source', graph: 'decision.py', registration: 'football.cpp' },
]

async function createExample(vscode, context) {
  const item = await vscode.window.showQuickPick(examples, { title: 'EFC Studio · 选择示例' })
  if (!item) return
  const root = await vscode.window.showOpenDialog({
    canSelectFolders: true, canSelectFiles: false, openLabel: `在 ${item.id} 工程或空目录下创建示例`,
    defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
  })
  if (!root) return
  const source = context.asAbsolutePath(`examples/${item.id}`)
  const files = await fs.readdir(source, { withFileTypes: true })
  const license = await fs.readFile(context.asAbsolutePath(studioLicense))
  const output = join(root[0].fsPath, `efc-studio-${item.id}`)
  try {
    await fs.mkdir(output)
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    throw Error(`示例目录已存在，未覆盖：${output}`)
  }
  for (const file of files) {
    if (file.isFile()) await fs.copyFile(join(source, file.name), join(output, file.name), fs.constants.COPYFILE_EXCL)
  }
  await fs.writeFile(join(output, 'LICENSE'), license, { flag: 'wx' })
  const file = vscode.Uri.file(join(output, item.graph))
  if (item.registration) {
    await vscode.window.showTextDocument(vscode.Uri.file(join(output, item.registration)), { preview: false })
    return vscode.window.showTextDocument(file, { preview: false, viewColumn: vscode.ViewColumn.Beside })
  }
  return vscode.commands.executeCommand('brainStudio.source', file)
}
module.exports = { createExample, createProject, openInitialBlueprint, projectNameError, writeProject }
