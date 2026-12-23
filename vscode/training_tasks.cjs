const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const { constants } = require('node:fs')
const { mkdir, open, realpath, writeFile } = require('node:fs/promises')
const { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } = require('node:path')
const { replacement } = require('./sources.cjs')

const maxBytes = 256 * 1024
const bundled = ['t2/walk', 't2/dribble']
const stale = () => Error('任务源码已变化，请检查最新蓝图后重试。')
const bodyHash = (path, source) => createHash('sha256').update(path).update('\0').update(source).digest('hex')
const pythonFile = path => extname(path).toLowerCase() === '.py'

function projectPath(root, path) {
  const local = relative(root, path)
  if (!local || isAbsolute(local) || local === '..' || local.startsWith(`..${sep}`) || !pythonFile(local))
    throw Error('请选择当前项目内的 Python（.py）任务文件。')
  return local.split(sep).join('/')
}

function projectTask(python, cwd, input, signal) {
  return new Promise((done, fail) => {
    const child = execFile(python, ['-I', '-B', '-m', 'efc_lab.dsl_cli'], {
      cwd, signal, timeout: 8000, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error?.name === 'AbortError') return fail(error)
      let reply
      try { reply = JSON.parse(stdout) } catch {}
      if (reply?.ok === false && typeof reply.error === 'string') {
        const diagnostic = Error(reply.error)
        diagnostic.range = reply.range
        return fail(diagnostic)
      }
      if (error) {
        if (error.code === 'ENOENT' || stderr?.includes("No module named 'efc_lab"))
          return fail(Error('请在 brainStudio.skillPython 中配置已安装任务 DSL 的 EFC Lab Python。'))
        if (error.killed) return fail(Error('任务源码分析超时。'))
        return fail(Error(stderr?.trim().split('\n').at(-1) || error.message))
      }
      if (reply?.ok !== true || typeof reply.source !== 'string' || !bundled.includes(reply.graph?.task) ||
          !Array.isArray(reply.graph.nodes) || !Array.isArray(reply.graph.edges) || !Array.isArray(reply.graph.palette))
        return fail(Error('EFC Lab 未返回有效的任务蓝图。'))
      done(reply)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(input))
  })
}

async function readSource(path) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  let bytes
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw Error('任务源码须为普通文件。')
    if (stat.size > maxBytes) throw Error('任务源码不能超过 256 KiB。')
    const data = Buffer.alloc(maxBytes + 1)
    let length = 0
    while (length < data.length) {
      const result = await file.read(data, length, data.length - length, length)
      if (!result.bytesRead) break
      length += result.bytesRead
    }
    if (length > maxBytes) throw Error('任务源码不能超过 256 KiB。')
    bytes = data.subarray(0, length)
  } finally {
    await file.close()
  }
  let source
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw Error('请以 UTF-8 保存任务源码。')
  }
  return { bytes, source }
}

function makeTrainingTasks({ vscode, context, project, key, python, update = () => {},
  projectSource = projectTask }) {
  const { workspace, window, Uri } = vscode
  const root = project.path
  const selectionKey = `training-task:${key}`
  let selected = context.workspaceState.get(selectionKey)
  if (typeof selected !== 'string' || isAbsolute(selected) ||
      !pythonFile(selected) || selected !== projectPathOrNone(root, resolve(root, selected))) selected = undefined
  let files = []
  let state = publicState(selected ? 'loading' : 'empty')
  let disposed, timer, pending, busy
  let generation = 0
  const lifecycle = new AbortController()
  const pathOf = local => resolve(root, local)
  const openDocument = file => workspace.textDocuments.find(doc =>
    doc.uri.scheme === 'file' && doc.uri.fsPath === file && !doc.isClosed)
  const inspect = (input, signal) => projectSource(python(), root, input, signal)
  const trusted = () => {
    if (workspace.isTrusted === false) throw Error('请在受信任的工作区使用任务蓝图。')
  }

  async function canonical(file) {
    const actual = await realpath(file)
    return { file: actual, path: projectPath(root, actual) }
  }

  async function selectedFile(local) {
    const { file, path } = await canonical(pathOf(local))
    if (path !== local) throw stale()
    return file
  }

  async function savedSource(local) {
    const file = await selectedFile(local)
    const result = await readSource(file)
    await selectedFile(local)
    return { file, ...result }
  }

  function publicState(status, other = {}) {
    return {
      status, files, ...(selected && { path: selected, label: basename(selected) }), ...other,
    }
  }

  function show(status, extra) {
    state = publicState(status, extra)
    update(state)
  }

  function invalidate() {
    clearTimeout(timer)
    pending?.abort()
    generation++
  }

  async function listFiles() {
    const candidates = await workspace.findFiles(new vscode.RelativePattern(root, 'tasks/**/*.py'), undefined, 200)
    const found = await Promise.all(candidates.filter(uri => uri.scheme === 'file')
      .map(uri => canonical(uri.fsPath).then(({ path }) => path, () => undefined)))
    if (selected) found.push(selected)
    return [...new Set(found.filter(Boolean))].sort().map(path => ({ path, label: basename(path) }))
  }

  async function refresh() {
    invalidate()
    if (disposed) return
    const age = generation
    const check = pending = new AbortController()
    const current = () => !disposed && generation === age
    let data
    try {
      trusted()
      const list = await listFiles()
      if (!current()) return
      files = list
      if (!selected) return show('empty')
      const local = selected
      const expected = pathOf(local)
      const saved = await savedSource(local)
      if (!current()) return
      const doc = openDocument(expected)
      const source = doc?.getText() ?? saved.source
      if (Buffer.byteLength(source) > maxBytes) throw Error('任务源码不能超过 256 KiB。')
      const dirty = !!doc?.isDirty || source !== saved.source
      data = { source, dirty, revision: bodyHash(local, source) }
      if (state.status === 'ready' && state.revision === data.revision) return show('ready', { ...data, graph: state.graph })
      const { graph } = await inspect({ op: 'inspect', source, filename: local }, check.signal)
      if (current()) show('ready', { ...data, graph })
    } catch (error) {
      if (current()) show(selected ? 'invalid' : 'empty', {
        ...data,
        diagnostics: [{ message: error.code === 'ENOENT' ? '任务源码已删除或移动，请重新选择。' : error.message, range: error.range }],
      })
    } finally {
      if (pending === check) pending = undefined
    }
  }

  function refreshSoon() {
    if (disposed) return
    invalidate()
    if (selected && state.status !== 'loading') show('loading')
    timer = setTimeout(() => void refresh(), 140)
  }

  async function choose(local) {
    if (disposed) return
    await context.workspaceState.update(selectionKey, local)
    if (disposed) return
    selected = local
    if (local) show('loading')
    await refresh()
  }

  async function createTemplate(task) {
    if (!bundled.includes(task)) throw Error('请选择有效的任务模板。')
    const folder = join(root, 'tasks')
    const name = task.slice(task.lastIndexOf('/') + 1)
    // The save picker proposes a project filename. Create the folder only after confirmation.
    const uri = await window.showSaveDialog({
      title: 'EFC Studio · 创建任务源码', saveLabel: '创建任务',
      defaultUri: Uri.file(join(folder, `${name}.py`)), filters: { Python: ['py'] },
    })
    if (!uri) return false
    if (disposed) return false
    if (uri.scheme !== 'file') throw Error('请选择本地项目目录。')
    const target = resolve(uri.fsPath)
    const local = projectPath(root, target)
    const { source } = await inspect({ op: 'template', task }, lifecycle.signal)
    if (disposed) return false
    const parent = dirname(target)
    if (parent === folder) {
      try { await mkdir(folder) } catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    if (await realpath(parent) !== parent) throw Error('请将任务源码创建在项目内的普通目录中。')
    if (disposed) return false
    try { await writeFile(target, source, { flag: 'wx' }) } catch (error) {
      if (error.code === 'EEXIST') throw Error('该路径已有文件。请选择新文件名。')
      throw error
    }
    await choose(local)
    return true
  }

  async function selectTask(path) {
    let file
    if (path != null) {
      if (!files.some(item => item.path === path)) throw Error('该源码不在任务列表中。')
      file = pathOf(path)
    } else {
      const [uri] = await window.showOpenDialog({
        title: 'EFC Studio · 选择任务源码', openLabel: '打开任务',
        defaultUri: Uri.file(selected ? dirname(pathOf(selected)) : root),
        canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: { Python: ['py'] },
      }) ?? []
      if (!uri) return false
      if (disposed) return false
      if (uri.scheme !== 'file') throw Error('请选择本地项目中的任务源码。')
      file = uri.fsPath
    }
    const { path: local } = await canonical(file)
    await choose(local)
    return true
  }

  function checked(revision) {
    if (!selected || state.status !== 'ready' || typeof revision !== 'string' ||
        revision !== state.revision) throw stale()
    return { local: selected, graph: state.graph }
  }

  async function getSelectedSource(revision) {
    trusted()
    if (busy) throw Error('正在处理任务源码，请稍后再试。')
    const { local, graph } = checked(revision)
    const saved = await savedSource(local)
    const doc = openDocument(saved.file)
    if (doc?.isDirty) throw Error('请先保存任务源码，再启动训练。')
    if (disposed || checked(revision).local !== local || bodyHash(local, saved.source) !== revision ||
        (doc && saved.source !== doc.getText())) throw stale()
    return { path: local, task: graph.task, name: graph.name, revision, bytes: saved.bytes }
  }

  async function editTask(revision, edits) {
    const { local } = checked(revision)
    if (!Array.isArray(edits) || !edits.length || edits.length > 50)
      throw Error('任务蓝图修改无效。')
    const saved = await savedSource(local)
    const doc = await workspace.openTextDocument(Uri.file(saved.file))
    const unchanged = (source, version) =>
      selected === local && !doc.isClosed && doc.version === version && doc.getText() === source
    const before = doc.getText()
    const version = doc.version
    if (doc.isDirty) throw Error('请先保存编辑器中的源码，再通过蓝图修改。')
    if (before !== saved.source || bodyHash(local, before) !== revision) throw stale()
    const { source } = await inspect({ op: 'edit', source: before, edits, filename: local }, lifecycle.signal)
    if (source === before) return
    async function verifyDisk() {
      if (!(await savedSource(local)).bytes.equals(saved.bytes))
        throw Error('磁盘中的任务源码发生变化，请检查编辑器后重试。')
    }
    await verifyDisk()
    if (!unchanged(before, version) || doc.isDirty || disposed) throw stale()
    const change = replacement(before, source)
    const patch = new vscode.WorkspaceEdit()
    patch.replace(doc.uri, new vscode.Range(doc.positionAt(change.start), doc.positionAt(change.end)), change.text)
    if (!await workspace.applyEdit(patch)) throw stale()
    await verifyDisk()
    if (!unchanged(source, version + 1)) throw Error('写入期间源码又发生变化，请检查编辑器中的内容。')
    if (!await doc.save()) throw Error('任务源码未保存，请检查编辑器中的内容。')
    if ((await savedSource(local)).source !== source || doc.getText() !== source)
      throw Error('保存时源码发生变化，请检查最新蓝图。')
    await refresh()
  }

  function editorRange(range) {
    const position = p => Number.isInteger(p?.line) && p.line >= 0 &&
      Number.isInteger(p?.character) && p.character >= 0
    return position(range?.start) && position(range?.end)
      ? new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character)
      : undefined
  }

  async function dispatch(message) {
    if (disposed) return false
    trusted()
    const { type } = message
    if (busy) throw Error('正在处理另一个任务源码操作。')
    busy = true
    try {
      switch (type) {
        case 'task.clear': await choose(undefined); break
        case 'task.create': return await createTemplate(message.task)
        case 'task.select': return await selectTask(message.path)
        case 'task.openSource': {
          if (!selected) throw Error('尚未选择任务源码。')
          const file = await selectedFile(selected)
          const selection = !message.revision || message.revision === state.revision
            ? editorRange(message.range) : undefined
          await window.showTextDocument(Uri.file(file), {
            viewColumn: vscode.ViewColumn.Beside, preview: false, ...(selection && { selection }),
          })
          break
        }
        case 'task.save': {
          if (!selected) throw Error('尚未选择任务源码。')
          const file = await selectedFile(selected)
          const doc = openDocument(file)
          if (doc?.isDirty && !await doc.save()) throw Error('编辑器未能保存任务源码。')
          await refresh()
          break
        }
        case 'task.edit': await editTask(message.revision, message.edits ?? [message.edit]); break
        default: throw Error('未知的任务源码操作。')
      }
      return true
    } catch (error) {
      await refresh()
      throw error
    } finally { busy = false }
  }

  const isSelected = uri => selected && uri.scheme === 'file' && uri.fsPath === pathOf(selected)
  const watcher = workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '**/*.py'))
  const changed = uri => { if (isSelected(uri)) refreshSoon() }
  const projectFilesChanged = uri => {
    if (isSelected(uri) || projectPathOrNone(root, uri.fsPath)?.startsWith('tasks/')) refreshSoon()
  }
  const subscriptions = [
    watcher, watcher.onDidChange(changed), watcher.onDidCreate(projectFilesChanged), watcher.onDidDelete(projectFilesChanged),
    workspace.onDidChangeTextDocument(event => {
      if (isSelected(event.document.uri) && event.contentChanges.length) refreshSoon()
    }),
    workspace.onDidSaveTextDocument(doc => changed(doc.uri)),
    workspace.onDidCloseTextDocument(doc => changed(doc.uri)),
    workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('brainStudio.skillPython')) refreshSoon()
    }),
  ]
  return {
    dispatch, refresh, getSelectedSource, state: () => state,
    dispose() {
      disposed = true
      invalidate()
      lifecycle.abort()
      for (const item of subscriptions) item.dispose()
    },
  }
}

function projectPathOrNone(root, path) {
  try { return projectPath(root, path) } catch { return undefined }
}

module.exports = { makeTrainingTasks, projectTask }
