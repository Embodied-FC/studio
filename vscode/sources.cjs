const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const { accessSync, constants } = require('node:fs')
const { realpath, writeFile } = require('node:fs/promises')
const { basename, dirname, isAbsolute, relative, resolve, sep } = require('node:path')
const { bindingForDocument, checkBindingCount, projectGraph, readBindings, readProjectNodes,
  validBindingNames, verifyBindings } = require('./source_bindings.cjs')
const { loadGraphLinks, readGraphSource } = require('./source_graph_links.cjs')
const { bindingDefinition, nativeDefinition, taskDefinition } = require('./source_definitions.cjs')
const { policyBinding, projectBinding } = require('./t2_policies.cjs')
const { createWorkbench, openBlueprint, sourceView: viewType } = require('./workbench.cjs')
const { createStarterTraces } = require('./starter_trace.cjs')

const starterGraph = `import brain


@brain.decision_graph
def decide(value: float) -> float:
    return value
`

function checkPolicyBinding(binding, names) {
  if (binding === projectBinding) {
    if (names?.some(name => !/^node\.[A-Za-z]\w*_nodes$/.test(name)))
      throw Error('原生策略只能使用 node/ 下显式导入的 C++ 节点')
    return
  }
  if (binding && names?.some(name => name !== binding))
    throw Error(`原生策略只能使用同目录的 C++ 节点绑定 ${binding}`)
}

function defaultPython() {
  if (process.platform === 'darwin') {
    for (const path of ['/opt/homebrew/bin/python3', '/usr/local/bin/python3']) {
      try { accessSync(path, constants.X_OK); return path }
      catch {}
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3'
}

function projectSource(python, script, input, signal) {
  return new Promise((resolve, reject) => {
    // Isolation also prevents a workspace's ast.py or sitecustomize from running.
    const child = execFile(python, ['-I', '-B', '-S', script], {
      cwd: dirname(script), maxBuffer: 16 * 1024 * 1024, timeout: 8000, signal
    }, (error, stdout, stderr) => {
      if (error) {
        if (error.name === 'AbortError') return reject(error)
        if (error.code === 'ENOENT') return reject(Error(`找不到 Python 解释器：${python}（brainStudio.sourcePython）`))
        if (error.killed) return reject(Error('Python 源码分析超时'))
        const detail = stderr?.trim().slice(-1000) || error.code
        return reject(Error(`Python 源码分析失败${detail ? `：${detail}` : ''}`))
      }
      let reply
      try {
        reply = JSON.parse(stdout)
      } catch { return reject(Error('Python 源码分析返回了无效 JSON')) }
      if (typeof reply?.error === 'string') return reject(Error(reply.error))
      if (input.mode === 'tree_index') {
        const isIndex = index => Number.isInteger(index) && index >= 0 && index < input.candidates.length
        if ((!Array.isArray(reply?.matches) || !reply.matches.every(isIndex)) &&
            (!isIndex(reply?.indexError?.index) || typeof reply.indexError.message !== 'string'))
          return reject(Error('Python 源码分析返回了无效的子树索引'))
      } else if (input.mode === 'python' && input.discover && Object.hasOwn(reply || {}, 'bindingNames')) {
        if (!validBindingNames(reply.bindingNames)) return reject(Error('Python 源码分析返回了无效的 C++ 节点绑定名称'))
      } else if (!Array.isArray(reply?.project?.graphs) || ('edit' in input && typeof reply.changed !== 'string')) {
        return reject(Error('Python 源码分析返回了无效的蓝图'))
      }
      resolve(reply)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(input))
  })
}

function fingerprint({ text, parameters, bindings, standardDigest }) {
  const hash = createHash('sha256').update(text)
  if (parameters !== undefined) hash.update(`\0${parameters}`)
  if (bindings) for (const name of Object.keys(bindings).sort()) hash.update(`\0${name}\0${bindings[name]}`)
  if (standardDigest) hash.update(`\0brain.std\0${standardDigest}`)
  return hash.digest('hex')
}

// A minimal replacement keeps unrelated breakpoints, cursors and folding ranges intact.
function replacement(before, after) {
  let start = 0, end = before.length, next = after.length
  while (start < end && start < next && before[start] === after[start]) start++
  while (end > start && next > start && before[end - 1] === after[next - 1]) { end--; next-- }
  const splits = (text, at) => at > 0 && at < text.length &&
    (text.slice(at - 1, at + 1) === '\r\n' || /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(at - 1, at + 1)))
  if (splits(before, start) || splits(after, start)) start--
  if (splits(before, end) || splits(after, next)) { end++; next++ }
  return { start, end, text: after.slice(start, next) }
}

function registerSources(vscode, context, html, media, project = projectSource, bindRuntime, workbench = createWorkbench(vscode), experiment) {
  const { workspace, window, commands, Uri } = vscode
  const script = context.asAbsolutePath('out/inspect_source.py')
  const standardLibrary = Uri.file(resolve(dirname(script), 'brain/std.py'))
  const python = () => workspace.getConfiguration('brainStudio').get('sourcePython') || defaultPython()
  const traceExtension = /\.(jsonl|ndjson|json)$/i
  const traceLimit = 32 * 1024 * 1024
  const panels = new Map(), writes = new Map(), identities = new WeakMap(), graphOpenings = new Map()
  const playtests = createStarterTraces(async (uri, column, hash) => {
    if (hash) {
      const viewers = [...panels].filter(([, target]) => target.uri === uri.toString())
      const panel = viewers.sort(([, a], [, b]) => b.activation - a.activation)
        .find(([, target]) => target.matchesHash(hash))?.[0]
      if (panel?.reveal) {
        panel.reveal(panel.viewColumn)
        return true
      }
      if (viewers.length) return false
      // If the editor was closed, verify the Starter graph's unbound source
      // before reopening it. A newer on-disk or unsaved version cannot focus.
      const source = await workspace.openTextDocument(uri)
      if (fingerprint({ text: source.getText() }) !== hash) return false
    }
    await openBlueprint(vscode, uri, column ?? vscode.ViewColumn.Active)
    return true
  })
  const openingKey = (uri, column) => `${column}:${uri.toString()}`
  let nextIdentity = 0, activation = 0
  const revision = document => {
    if (!identities.has(document)) identities.set(document, ++nextIdentity)
    return `${identities.get(document)}.${document.version}`
  }

  async function write(uri, action) {
    // Split views and distinct projections can share the same writable document.
    const key = uri.toString()
    const result = (writes.get(key) || Promise.resolve()).then(action)
    const tail = result.catch(() => {})
    writes.set(key, tail)
    try { return await result }
    finally { if (writes.get(key) === tail) writes.delete(key) }
  }

  async function open(uri) {
    const resource = typeof uri?.path === 'string' ? uri : window.activeTextEditor?.document.uri
    if (!resource || !/\.(py|xml)$/i.test(resource.path)) {
      return window.showErrorMessage('请选择 Python 或 BehaviorTree.CPP XML 源码')
    }
    await openBlueprint(vscode, resource, vscode.ViewColumn.Active)
  }

  async function attachTrace(file) {
    if (!(file instanceof Uri) || !['file', 'vscode-remote'].includes(file.scheme) || !traceExtension.test(file.path))
      return window.showErrorMessage('请选择 .json、.jsonl 或 .ndjson 轨迹文件')
    const destination = [...panels.values()].sort((a, b) => b.activation - a.activation)[0]
    if (!destination) return window.showErrorMessage('请先打开需要加载轨迹的源码蓝图')
    try { await destination.attach(file) }
    catch (e) { return window.showErrorMessage(e.message) }
  }

  async function resolveCustomTextEditor(doc, panel) {
    panel.iconPath = Uri.joinPath(context.extensionUri, 'media', 'efc-studio.svg')
    const web = panel.webview
    web.options = { enableScripts: true, localResourceRoots: [media] }
    const xml = /\.xml$/i.test(doc.uri.path)
    const booster = /\/src\/player\.py$/.test(doc.uri.path) && /class\s+Player\b/.test(doc.getText()) &&
      doc.getText().includes('KICK_EXIT_M')
    const mode = xml ? 'xml' : booster ? 'booster' : 'python'
    const parameterUri = booster ? Uri.joinPath(doc.uri, '..', 'param.py') : undefined
    const writeUri = parameterUri || doc.uri
    let params, opening, timer, disposed = false, pending, following, latest, pendingGraph, generation = 0, stale = true
    let displayedBindings, bindingWatcher, bindingPaths = new Map(), bindingGeneration = 0
    let graphLinks, graphLinkIssue, graphLinkWatcher, projectWatcher
    const projectGraphFile = mode === 'python' && projectGraph(doc.uri.fsPath)
    const lifetime = new AbortController()
    const highlight = window.createTextEditorDecorationType({
      isWholeLine: true, backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground')
    })
    let pairedColumn = graphOpenings.get(openingKey(doc.uri, panel.viewColumn))?.sourceColumn
    let location
    function pairedEditor() {
      // Never follow a non-adjacent copy when the paired tab is hidden.
      const column = pairedColumn ?? (panel.viewColumn > 1 ? panel.viewColumn - 1 : 2)
      return workspaceView.pairedEditor() ??
        window.visibleTextEditors.find(editor => editor.document === doc && editor.viewColumn === column)
    }

    function showLocation() {
      if (disposed || doc.isClosed) return
      const editor = pairedEditor()
      if (!editor) return
      if (!location || panel.visible === false || stale || !sameStamp(location, latest)) {
        editor.setDecorations(highlight, [])
        return
      }
      const range = doc.lineAt(location.line - 1).range
      editor.setDecorations(highlight, [range])
      if (panel.active) editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport)
    }
    const send = message => !disposed && web.postMessage(message)
    const workspaceView = workbench.bind(doc, panel, send)
    const isAlive = () => !disposed && !doc.isClosed
    const target = () => booster ? params : doc
    const outOfDate = () => Error('源码已更新，请等待蓝图刷新后重试')
    const sameStamp = (a, b) => a && b && a.version === b.version && a.hash === b.hash
    const stamp = state => ({ version: state?.version, hash: state?.hash })
    const dirty = () => target()?.isClosed === false && target().isDirty

    async function openParameters() {
      if (!booster || params?.isClosed === false) return
      opening ??= Promise.resolve(workspace.openTextDocument(parameterUri)).finally(() => { opening = undefined })
      const opened = await opening
      if (!isAlive() || opened.isClosed) throw outOfDate()
      params = opened
    }

    function snapshot(bindings = displayedBindings) {
      if (!isAlive() || (booster && params?.isClosed !== false)) throw outOfDate()
      const input = { mode, text: doc.getText(), parameters: params?.getText() }
      if (latest?.standardDigest) input.standardDigest = latest.standardDigest
      const nativeBinding = mode === 'python' && policyBinding(bindingFolder()?.fsPath, doc.uri.fsPath)
      if (nativeBinding) input.nativePolicy = true
      if (input.text.length + (input.parameters?.length || 0) > 2_000_000) throw Error('源文件超过 2 MB')
      if (bindings) {
        input.bindings = bindings.texts
        input.binding_stubs = bindings.stubs
        if (bindings.library) input.project_nodes = bindings.library.texts
      }
      return {
        input, bindings, nativeBinding, bindingGeneration, source: target(), documentVersion: doc.version, targetVersion: target().version,
        version: `${revision(doc)}:${params ? revision(params) : '0'}${bindings ? `:${bindingGeneration}` : ''}`,
        hash: fingerprint(input)
      }
    }

    function matches(state) {
      if (!isAlive() || target() !== state.source || state.source.isClosed ||
          doc.version !== state.documentVersion || state.source.version !== state.targetVersion) return false
      const current = snapshot(state.bindings ?? null)
      return state.nativeBinding === current.nativeBinding && sameStamp(state, current)
    }

    function publish(result, state) {
      displayedBindings = state.bindings
      if (graphLinks) for (const tree of result.graphs) for (const node of tree.nodes) {
        const link = !node.ref && !node.externalRef && graphLinks.bindings.get(node.kind)
        if (link && !['SubTree', 'SubTreePlus'].includes(node.kind)) node.pythonGraph = link.graph
      }
      const diagnostics = graphLinkIssue ? [...(result.diagnostics ?? []), graphLinkIssue] : result.diagnostics
      latest = { ...result, diagnostics, graphLinksVersion: graphLinks?.version, mode, name: basename(doc.uri.path), ...stamp(state),
        hash: fingerprint({ ...state.input, standardDigest: result.standardDigest }),
        dirty: dirty(), target: basename(state.source.uri.path) }
      stale = false
      send({ event: 'source', project: latest })
      playtestListener.update()
      showGraph()
    }

    function showGraph() {
      if (!isAlive() || stale || !pendingGraph) return
      const graph = pendingGraph
      pendingGraph = undefined
      const target = latest.graphs.find(tree => tree.id === graph)
      if (target) {
        const focusNode = mode === 'python' ? (target.nodes.find(node => node.kind === 'Entry') ?? target.nodes[0])?.id : undefined
        send({ event: 'sourceGraph', graph, focusNode })
      }
      else void window.showErrorMessage(`当前文件已不再定义蓝图 ${graph}`)
    }

    function invalidate() {
      generation++
      location = undefined
      pairedEditor()?.setDecorations(highlight, [])
      pending?.abort()
      void runtime?.stop()
      stopFollowing()
      if (!stale) {
        stale = true
        send({ event: 'sourceStale', ...stamp(latest), dirty: dirty() })
      }
    }

    function bindingFolder() {
      const folder = doc.uri.scheme === 'file' && workspace.isTrusted && workspace.getWorkspaceFolder(doc.uri)
      return folder?.uri?.scheme === 'file' ? folder.uri : undefined
    }

    function watchGraphLinks(folder) {
      const key = folder?.toString()
      if (graphLinkWatcher?.key === key) return
      graphLinkWatcher?.dispose()
      graphLinkWatcher = undefined
      if (!folder) return
      const watcher = workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '.brain-studio/graphs.json'))
      const update = () => { void refresh() }
      watcher.onDidCreate(update)
      watcher.onDidChange(update)
      watcher.onDidDelete(update)
      graphLinkWatcher = { key, dispose: () => watcher.dispose() }
    }

    function bindingOptions(signal) {
      const folder = bindingFolder()
      if (!folder) throw Error('C++ 节点绑定仅支持本地受信任的工作区')
      return { sourcePath: doc.uri.fsPath, workspacePath: folder.fsPath, documents: () => workspace.textDocuments, signal }
    }

    function bindingChanged() {
      bindingGeneration++
      refreshSoon()
    }

    function bindingReferences(names) {
      bindingPaths = new Map(names.flatMap(name => ['py', 'pyi'].map(ext => {
        const uri = name.startsWith('node.') ? Uri.joinPath(doc.uri, '..', '..', 'node', `${name.slice(5)}.${ext}`)
          : Uri.joinPath(doc.uri, '..', `${name}.${ext}`)
        return [uri.toString(), { path: uri.fsPath }]
      })))
      if (!names.length || !bindingFolder()) {
        bindingWatcher?.dispose()
        bindingWatcher = undefined
      }
      if (projectGraphFile && bindingFolder() && !projectWatcher) {
        const root = Uri.joinPath(doc.uri, '..', '..')
        projectWatcher = workspace.createFileSystemWatcher(new vscode.RelativePattern(root, 'node/*.{py,pyi}'))
        projectWatcher.onDidCreate(bindingChanged)
        projectWatcher.onDidChange(bindingChanged)
        projectWatcher.onDidDelete(bindingChanged)
      }
    }

    function watchBindings() {
      if (bindingWatcher) return
      const directory = Uri.joinPath(doc.uri, '..')
      bindingWatcher = workspace.createFileSystemWatcher(new vscode.RelativePattern(directory, '*_nodes.{py,pyi}'))
      const check = uri => { if (bindingPaths.has(uri.toString())) bindingChanged() }
      bindingWatcher.onDidCreate(check)
      bindingWatcher.onDidChange(check)
      bindingWatcher.onDidDelete(check)
    }

    function inspectBindingDocument(document) {
      if (document.uri.scheme !== 'file' || !bindingFolder()) return
      if (projectGraphFile && dirname(document.uri.fsPath) === Uri.joinPath(doc.uri, '..', '..', 'node').fsPath &&
          /\.pyi?$/.test(document.uri.fsPath)) return bindingChanged()
      if (!bindingPaths.size) return
      if (bindingPaths.has(document.uri.toString())) bindingChanged()
      else {
        const paths = bindingPaths
        void bindingForDocument([...paths.values()], document).then(related => {
          if (isAlive() && bindingPaths === paths && related) bindingChanged()
        })
      }
    }

    async function verifyState(state) {
      if (!matches(state)) throw outOfDate()
      if (!state.bindings) return
      try {
        await verifyBindings({ ...bindingOptions(lifetime.signal), bindings: state.bindings })
      } catch (error) {
        if (isAlive()) bindingChanged()
        throw error
      }
      if (!matches(state)) throw outOfDate()
    }

    async function refresh() {
      clearTimeout(timer)
      if (!isAlive()) return
      pending?.abort()
      const check = pending = new AbortController()
      const age = generation
      let state
      const current = () => isAlive() && !check.signal.aborted && generation === age
      try {
        await openParameters()
        if (!current()) return
        state = snapshot(null)
        const input = mode === 'python' ? { ...state.input, discover: true } : state.input
        let { project: result, bindingNames } = await project(python(), script, input, check.signal)
        if (!current() || !matches(state)) return
        if (mode === 'python') {
          bindingNames ??= []
          if (!validBindingNames(bindingNames)) throw Error('Python 源码分析返回了无效的 C++ 节点绑定名称')
          checkPolicyBinding(state.nativeBinding, bindingNames)
          checkBindingCount(bindingNames)
          bindingReferences(bindingNames)
          if (bindingNames.length || (projectGraphFile && bindingFolder())) {
            const options = { ...bindingOptions(check.signal), names: bindingNames,
              requireStub: Boolean(state.nativeBinding), watch: bindingNames.length ? watchBindings : undefined }
            const bindings = await readBindings(options)
            if (projectGraphFile) bindings.library = await readProjectNodes(options)
            if (!current() || !matches(state)) return
            state = snapshot(bindings)
            const bound = await project(python(), script, state.input, check.signal)
            result = bound.project
            if (!current() || !matches(state)) return
            await verifyBindings({ ...bindingOptions(check.signal), bindings })
          }
        }
        if (mode === 'xml') {
          const folder = bindingFolder()
          watchGraphLinks(folder)
          let links, issue
          try {
            if (folder) links = await loadGraphLinks(folder.fsPath, doc.uri.fsPath)
          } catch (error) {
            issue = `无法加载 Python 蓝图绑定：${error.message}`
          }
          if (!current() || !matches(state)) return
          graphLinks = links
          graphLinkIssue = issue
        }
        if (current() && matches(state)) publish(result, state)
      } catch (e) {
        if (current() && (!state || matches(state)) && e.name !== 'AbortError') {
          stale = true
          send({ event: 'sourceError', error: e.message, stale, ...stamp(state), dirty: dirty() })
        }
      } finally { if (pending === check) pending = undefined }
    }

    function refreshSoon() {
      invalidate()
      clearTimeout(timer)
      if (isAlive()) timer = setTimeout(refresh, 160)
    }

    function checked(request) {
      const state = snapshot()
      if (stale || !sameStamp(latest, state) || (request && !sameStamp(request, state))) throw outOfDate()
      return state
    }

    const runtime = bindRuntime?.({ mode, send, nativeGraph: projectGraphFile,
      available: () => isAlive() && panel.visible !== false,
      async resolve(request) {
        if (playtests.get(doc.uri)) throw Error('该蓝图正在跟随比赛调试')
        const state = checked(request)
        const scope = bindingFolder()?.fsPath
        const source = doc.uri.fsPath
        async function verify() {
          if (!scope || scope !== bindingFolder()?.fsPath) throw Error('请在受信任的本地工作区中运行')
          if (doc.isDirty || dirty()) throw Error('请先保存源码和参数，再启动调试')
          if (state.nativeBinding) {
            const saved = await readGraphSource(scope, relative(scope, source))
            if (saved.text !== state.input.text) throw outOfDate()
            await saved.verify()
          }
          await verifyState(state)
          const stub = state.bindings?.files.find(file => file.runtimePath)
          if (stub && !(request?.target === 'roboverse' && projectGraphFile))
            throw Error(`当前仅有静态定义 ${stub.fileName}，请先构建 C++ 节点再运行`)
          if (stale || !matches(state)) throw outOfDate()
        }
        await verify()
        stopFollowing()
        return { project: latest, source, scope, hostPython: python(), verify }
      } })

    function replaceText(source, before, after) {
      const edit = replacement(before, after)
      const batch = new vscode.WorkspaceEdit()
      batch.replace(source.uri, new vscode.Range(source.positionAt(edit.start), source.positionAt(edit.end)), edit.text)
      return workspace.applyEdit(batch)
    }

    async function revertBoundWrite(state, before, written) {
      if (isAlive()) bindingChanged()

      const { source, targetVersion } = state
      const stillExact = (text, version) => !source.isClosed && workspace.textDocuments.includes(source) &&
        source.version === version && source.getText() === text
      const conflict = () => Error('C++ 节点绑定在写入期间变化，无法安全撤回，已保留现有编辑，请检查源码')
      if (!stillExact(written, targetVersion + 1)) throw conflict()
      let applied
      try {
        // The bulk edit also carries the open document's version into VS Code.
        applied = await replaceText(source, written, before)
      } catch { throw Error('C++ 节点绑定在写入期间变化，无法确认是否已撤回，请检查源码') }
      if (!applied) throw conflict()
      if (!stillExact(before, targetVersion + 2)) throw Error('撤回蓝图修改后源码又发生变化，请检查源码')
      throw Error('C++ 节点绑定在写入期间变化，已撤回本次蓝图修改')
    }

    async function patch(request) {
      if (!request?.edit || typeof request.edit !== 'object' || Array.isArray(request.edit) ||
          typeof request.hash !== 'string' || typeof request.version !== 'string') throw outOfDate()
      const state = checked(request)
      const { source, input } = state
      const age = generation
      const target = ['branch', 'branch-condition'].includes(request.edit.op)
        ? request.edit.condition?.target : request.edit.target
      const shared = latest.catalog?.find(item => item.shared && item.id === target)
      const dependency = shared && state.bindings?.library?.files.get(shared.binding)
      if (shared && !dependency && !(shared.binding === 'brain.std' && shared.provider === 'standard')) throw outOfDate()
      if (dependency) await dependency.verify()
      if (state.bindings) await verifyState(state)
      const { project: result, changed } = await project(python(), script, { ...input, edit: request.edit }, lifetime.signal)
      if (dependency) await dependency.verify()
      if (state.bindings) await verifyState(state)
      if (generation !== age || !matches(state)) throw outOfDate()

      const before = booster ? input.parameters : input.text
      if (changed !== before) {
        if (!await replaceText(source, before, changed)) throw Error('源码修改未写入，文件可能已变化')
        if (state.bindings) {
          try {
            await verifyBindings({ ...bindingOptions(), bindings: state.bindings })
            if (dependency) await dependency.verify()
          } catch { return revertBoundWrite(state, before, changed) }
          if (bindingGeneration !== state.bindingGeneration) return revertBoundWrite(state, before, changed)
        }
        const after = snapshot(state.bindings ?? null)
        const expected = booster ? { ...input, parameters: changed } : { ...input, text: changed }
        if (after.source !== source || after.targetVersion !== state.targetVersion + 1 ||
            after.documentVersion !== state.documentVersion + (booster ? 0 : 1) || after.hash !== fingerprint(expected))
          throw Error('写入期间源码发生变化，正在重新读取')
        // The change event invalidates any in-flight projection before this publish.
        invalidate()
        clearTimeout(timer)
        // An inserted import changes the set of watched files and the runtime fingerprint.
        if (dependency || request.edit.op === 'delete') return refresh()
        publish(result, after)
      } else {
        publish(result, state)
      }
    }

    const related = d => d === doc || d === params
    const dirtyChanged = () => send({ event: 'sourceDirty', ...stamp(latest), dirty: dirty() })
    const changes = workspace.onDidChangeTextDocument(e => {
      if (!related(e.document)) {
        if (e.contentChanges.length) inspectBindingDocument(e.document)
        return
      }
      if (e.contentChanges.length) refreshSoon()
      dirtyChanged()
    })
    const saves = workspace.onDidSaveTextDocument(d => {
      if (related(d)) dirtyChanged()
      else inspectBindingDocument(d)
    })
    const closes = workspace.onDidCloseTextDocument(d => {
      if (!related(d)) return inspectBindingDocument(d)
      if (d === params) params = undefined
      refreshSoon()
    })
    const config = workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('brainStudio.sourcePython')) {
        invalidate()
        void refresh()
      }
    })
    const trust = workspace.onDidGrantWorkspaceTrust?.(() => {
      if (bindingPaths.size || projectGraphFile) bindingChanged()
      if (xml) void refresh()
    })
    const folders = workspace.onDidChangeWorkspaceFolders?.(() => {
      if (bindingPaths.size || projectGraphFile) bindingChanged()
      if (xml) void refresh()
    })

    async function loadTrace(file, state = checked()) {
      if (stale || !matches(state)) throw outOfDate()
      if (!traceExtension.test(file.path)) throw Error('请选择 .json、.jsonl 或 .ndjson 轨迹文件')
      const stat = await workspace.fs.stat(file)
      if (stale || !matches(state)) throw outOfDate()
      if (!(stat.type & vscode.FileType.File)) throw Error('请选择轨迹文件')
      if (stat.size > traceLimit) throw Error('轨迹超过 32 MiB，请按场景裁剪')
      const bytes = await workspace.fs.readFile(file)
      if (state.bindings) await verifyState(state)
      if (stale || !matches(state)) throw outOfDate()
      if (bytes.byteLength > traceLimit) throw Error('轨迹超过 32 MiB，请按场景裁剪')
      let text
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      catch { throw Error('轨迹文件不是有效的 UTF-8') }
      const { readTrace } = require('./source_trace.cjs')
      return readTrace(text, latest)
    }

    function stopFollowing(error, owner = following) {
      if (!following || owner !== following) return
      following = undefined
      owner.abort()
      send({ event: 'traceStopped', error })
    }

    async function startFollowing() {
      if (playtests.get(doc.uri)) throw Error('该蓝图正在跟随比赛调试')
      const state = checked()
      await runtime?.stop()
      stopFollowing()
      const owner = following = new AbortController()
      try {
        const file = (await window.showOpenDialog({ canSelectMany: false, openLabel: '跟随实时轨迹', availableFileSystems: ['file'],
          filters: { '逐帧执行轨迹': ['jsonl', 'ndjson'] } }))?.[0]
        if (owner.signal.aborted) return false
        if (!file) { following = undefined; return false }
        if (file.scheme !== 'file' || !/\.(jsonl|ndjson)$/i.test(file.path))
          throw Error('实时跟随只支持本地 .jsonl 或 .ndjson 轨迹')
        if (!matches(state)) throw outOfDate()
        if (state.bindings) await verifyState(state)
        const { followTrace } = require('./source_follow.cjs')
        const active = await followTrace(file.fsPath, latest, { signal: owner.signal,
          onTrace: trace => { if (following === owner && matches(state)) send({ event: 'traceLive', trace }) },
          onStop: error => stopFollowing(error, owner) })
        return active && following === owner
      } catch (e) {
        if (following === owner) following = undefined
        if (owner.signal.aborted) return false
        throw e
      }
    }

    let playtestState, playtestTape, playtestHit
    const playtestListener = playtests.listen(doc.uri, session => {
      if (disposed) return
      if (!session) {
        if (playtestState) send({ event: 'playtestState', id: playtestState.id, phase: 'stopped' })
        playtestState = playtestTape = playtestHit = undefined
        return
      }
      if (!latest || stale) return
      if (playtestState?.id !== session.id) {
        playtestTape = playtestHit = undefined
        stopFollowing()
        void runtime?.stop()
      }
      session.start(latest)
      const valid = !session.hash || session.hash === latest.hash
      const next = { id: session.id, player: session.player, phase: valid ? session.phase : 'error',
        error: valid ? session.error : '当前蓝图与比赛运行版本不同。请应用策略更新或恢复比赛版本。' }
      if (!playtestState || Object.keys(next).some(key => next[key] !== playtestState[key])) {
        playtestState = next
        send({ event: 'playtestState', ...next })
      }
      if (valid && playtestTape !== session.tape && session.tape) {
        playtestTape = session.tape
        send({ event: 'playtestTrace', id: session.id, trace: session.tape })
      }
      if (valid && playtestHit !== session.hit) {
        playtestHit = session.hit
        if (playtestHit) send({ event: 'playtestHit', id: session.id, hit: playtestHit })
      }
      // A source edit clears the Webview tape, so allow an undo to restore it.
      if (!valid) playtestTape = playtestHit = undefined
    })

    async function openSubtree(request, asText = false) {
      if (!request || typeof request.version !== 'string' || typeof request.hash !== 'string') throw outOfDate()
      const state = checked(request)
      const age = generation
      const source = doc.uri
      const folder = mode === 'xml' && source.scheme === 'file' && workspace.isTrusted && workspace.getWorkspaceFolder(source)
      if (!folder || folder.uri.scheme !== 'file') throw Error('外部子树导航仅支持本地受信任的工作区')
      const graph = latest.graphs.find(tree => tree.id === request.graph)
      const node = graph?.nodes.find(item => item.id === request.node)
      if (!node?.externalRef) throw Error('请选择当前蓝图中的外部子树节点')
      const { findSubtree } = require('./source_tree.cjs')
      const workspacePath = folder.uri.fsPath
      const openDocuments = workspace.textDocuments.filter(item => item.uri.scheme === 'file')
      const chosen = await findSubtree({
        sourcePath: source.fsPath, workspacePath, includes: latest.includes, name: node.externalRef,
        openDocuments, signal: lifetime.signal,
        index: data => project(python(), script, data, lifetime.signal)
      })
      const existing = openDocuments.find(item => !item.isClosed && item.uri.fsPath === chosen)
      let file = existing?.uri
      if (!file) {
        // VS Code identifies workspace folders by URI, not by real path.
        const rel = relative(await realpath(workspacePath), chosen)
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw outOfDate()
        const path = resolve(workspacePath, rel)
        if (path !== chosen && await realpath(path).catch(() => undefined) !== chosen) throw outOfDate()
        file = Uri.file(path)
      }
      if (!workspace.isTrusted || generation !== age || !matches(state)) throw outOfDate()
      if (asText) {
        const document = await workspace.openTextDocument(file)
        const version = document.version
        const { project: trees } = await project(python(), script, { mode: 'xml', text: document.getText() }, lifetime.signal)
        if (version !== document.version) throw outOfDate()
        return revealDefinition(state, document, trees.graphs.find(tree => tree.id === node.externalRef)?.line)
      }
      return openProjectedGraph(file, node.externalRef)
    }

    async function openPythonGraph(request, asText = false) {
      if (!request || typeof request.version !== 'string' || typeof request.hash !== 'string') throw outOfDate()
      const state = checked(request), age = generation
      const folder = mode === 'xml' && bindingFolder()
      if (!folder) throw Error('Python 蓝图导航仅支持本地受信任的工作区')
      const node = latest.graphs.find(tree => tree.id === request.graph)?.nodes.find(item => item.id === request.node)
      const displayed = node?.pythonGraph && graphLinks?.bindings.get(node.kind)
      if (!displayed) throw Error('请选择当前蓝图中已绑定 Python 蓝图的节点')
      if ((asText ? latest.graphLinksVersion : request.linksVersion) !== graphLinks.version)
        throw Error('Python 蓝图绑定已更新，请刷新当前蓝图后重试')
      const workspacePath = folder.fsPath
      const links = await loadGraphLinks(workspacePath, doc.uri.fsPath)
      const link = links?.bindings.get(node.kind)
      if (!link || links.version !== graphLinks?.version)
        throw Error('Python 蓝图绑定已更新，请刷新当前蓝图后重试')

      const owner = lifetime.signal
      const source = await readGraphSource(workspacePath, link.source)
      const file = Uri.file(source.path)
      const sourceBuffer = () => workspace.textDocuments.find(item => !item.isClosed &&
        item.uri.scheme === 'file' && item.uri.toString() === file.toString())
      const buffer = sourceBuffer(), version = buffer?.version
      const text = buffer?.getText() ?? source.text
      if (Buffer.byteLength(text) > 2_000_000) throw Error('Python 源文件超过 2 MB')

      // Use the same static projection as a Python editor, including generated C++ definitions.
      const nativeBinding = policyBinding(workspacePath, source.path)
      const input = { mode: 'python', text, nativePolicy: Boolean(nativeBinding) }
      let { project: target, bindingNames } = await project(python(), script, { ...input, discover: true }, owner)
      checkPolicyBinding(nativeBinding, bindingNames)
      if (bindingNames?.length) {
        const options = { names: bindingNames, sourcePath: source.path, workspacePath,
          documents: () => workspace.textDocuments, signal: owner, requireStub: Boolean(nativeBinding) }
        const bindings = await readBindings(options)
        ;({ project: target } = await project(python(), script,
          { ...input, bindings: bindings.texts, binding_stubs: bindings.stubs }, owner))
        await verifyBindings({ ...options, bindings })
      }
      if (!target?.graphs.some(graph => graph.id === link.graph))
        throw Error(`${link.source} 中找不到 Python 蓝图 ${link.graph}`)
      await Promise.all([links.verify(), source.verify()])
      if (buffer !== sourceBuffer() || buffer?.version !== version ||
          links.version !== graphLinks?.version || workspacePath !== bindingFolder()?.fsPath ||
          generation !== age || !matches(state)) throw outOfDate()
      if (asText) {
        const document = buffer || await workspace.openTextDocument(file)
        if (document.getText() !== text) throw outOfDate()
        return revealDefinition(state, document, target.catalog.find(item => item.id === link.graph)?.line)
      }
      return openProjectedGraph(file, link.graph)
    }

    async function revealDefinition(state, document, line, standard = false) {
      if (!document || document.isClosed || !Number.isInteger(line) || line < 1 || line > document.lineCount)
        throw Error('无法定位定义行，请刷新蓝图')
      const bundled = standard && document.uri.toString() === standardLibrary.toString()
      if (document !== doc && !bundled && !bindingFolder()) throw Error('跨文件跳转需要受信任的本地工作区')
      if (stale || !matches(state)) throw outOfDate()
      const adjacent = pairedEditor()?.viewColumn ?? pairedColumn ?? vscode.ViewColumn.Beside
      const options = { viewColumn: adjacent, selection: document.lineAt(line - 1).range, preview: false }
      const editor = document === doc ? await workspaceView.showSource(options) : await window.showTextDocument(document, options)
      if (editor.document !== document || document.isClosed) throw outOfDate()
      pairedColumn = editor.viewColumn ?? adjacent
    }

    async function openStandardDefinition(state, line) {
      const document = await workspace.openTextDocument(standardLibrary)
      await verifyState(state)
      return revealDefinition(state, document, line, true)
    }

    async function openDefinition(request) {
      if (!sameStamp(request, latest)) throw outOfDate()
      const state = checked(request)
      const graph = latest.graphs.find(item => item.id === request.graph)
      const site = !request.definition && graph?.nodes.find(item => item.id === request.node)
      const entry = latest.catalog?.find(item => item.id === (request.definition || site?.function))
      if (request.definition ? !entry : !site) throw Error('请选择当前蓝图中的节点')
      if (site?.externalRef) return openSubtree(request, true)
      if (site?.pythonGraph) return openPythonGraph(request, true)
      if (site?.ref) {
        const target = latest.graphs.find(item => item.id === site.ref)
        return revealDefinition(state, doc, entry?.line ?? target?.line ?? target?.nodes[0]?.line)
      }
      if (entry?.binding === 'brain.std' && entry.provider === 'standard')
        return openStandardDefinition(state, entry.definitionLine)
      const root = bindingFolder()?.fsPath
      let destination
      if (root && mode === 'xml') destination = await taskDefinition(root, doc.uri.fsPath, site.kind)
      if (root && entry?.binding) {
        await verifyState(state)
        if (entry.binding === 'C++') {
          destination = await nativeDefinition(root, doc.uri.fsPath, basename(doc.uri.fsPath, '.py'), entry.id)
        } else {
          destination = await bindingDefinition(root, doc.uri.fsPath, state.bindings, entry)
        }
      }
      if (!destination) return revealDefinition(state, doc, entry?.line ?? site.line)
      const { file, line } = destination
      const document = await workspace.openTextDocument(Uri.file(file.path))
      await file.verify()
      if (root !== bindingFolder()?.fsPath || document.getText().replace(/\r\n/g, '\n') !== file.text.replace(/\r\n/g, '\n'))
        throw Error('节点定义存在未保存的修改，请保存后重试')
      await verifyState(state)
      return revealDefinition(state, document, line)
    }

    let creatingGraph
    async function createGraph() {
      const column = panel.viewColumn
      const file = await window.showSaveDialog({
        title: '新建 Python 蓝图', saveLabel: '创建蓝图', availableFileSystems: ['file'],
        filters: { Python: ['py'] },
        defaultUri: doc.uri.scheme === 'file' ? Uri.joinPath(doc.uri, '..', 'new_graph.py') : undefined
      })
      if (!file || !isAlive()) return null
      if (file.scheme !== 'file' || !/\.py$/i.test(file.path)) throw Error('请选择本地 .py 文件')
      const exists = () => Error('目标文件已存在，请选择其他文件名')
      const id = file.toString()
      if (workspace.textDocuments.some(document => !document.isClosed && document.uri.toString() === id)) throw exists()
      try { await writeFile(file.fsPath, starterGraph, { flag: 'wx' }) }
      catch (error) { if (error.code === 'EEXIST') throw exists(); throw error }
      await workspaceView.openGraph(file, column)
      return { id }
    }

    async function openProjectedGraph(file, graph) {
      const column = panel.viewColumn
      const sourceColumn = pairedEditor()?.viewColumn
      const key = openingKey(file, column)
      const job = { graph, sourceColumn }
      graphOpenings.set(key, job)
      try {
        await commands.executeCommand('vscode.openWith', file, viewType, column)
        if (!job.destination) {
          job.destination = [...panels.values()].find(item => item.key() === key)
          if (job.destination) job.destination.select(job.graph, sourceColumn)
          else throw Error(`未能打开蓝图 ${graph}`)
        }
        if (sourceColumn && sourceColumn !== column && pairedEditor()?.viewColumn === sourceColumn &&
            job.destination === graphOpenings.get(key)?.destination && !lifetime.signal.aborted) {
          await window.showTextDocument(file, { viewColumn: sourceColumn, preserveFocus: true, preview: false })
        }
      } finally { if (graphOpenings.get(key) === job) graphOpenings.delete(key) }
    }

    const destination = {
      uri: doc.uri.toString(),
      activation: panel.active ? ++activation : 0,
      key: () => openingKey(doc.uri, panel.viewColumn),
      matchesHash: hash => !stale && isAlive() && latest?.hash === hash,
      select(graph, column) {
        if (column) pairedColumn = column
        pendingGraph = graph
        showGraph()
      },
      async attach(file) {
        if (playtests.get(doc.uri)) throw Error('该蓝图正在跟随比赛调试')
        const trace = await loadTrace(file)
        if (isAlive()) {
          await runtime?.stop()
          stopFollowing()
          send({ event: 'trace', trace })
        }
      }
    }
    panels.set(panel, destination)
    const job = graphOpenings.get(destination.key())
    if (job) {
      job.destination = destination
      destination.select(job.graph, job.sourceColumn)
    }
    const visibleEditors = window.onDidChangeVisibleTextEditors(showLocation)
    const views = panel.onDidChangeViewState(() => {
      if (panel.active) destination.activation = ++activation
      if (panel.visible === false) void runtime?.stop()
      showLocation()
    })
    panel.onDidDispose(() => {
      disposed = true
      void runtime?.dispose()
      panels.delete(panel)
      playtestListener.dispose()
      clearTimeout(timer)
      pending?.abort()
      stopFollowing()
      lifetime.abort()
      visibleEditors.dispose()
      highlight.dispose()
      bindingWatcher?.dispose(); projectWatcher?.dispose(); graphLinkWatcher?.dispose(); trust?.dispose(); folders?.dispose()
      changes.dispose(); saves.dispose(); closes.dispose(); config.dispose(); views.dispose()
    })

    async function dispatch(method, data) {
      if (workspaceView.handles(method)) return workspaceView.dispatch(method, data)
      switch (method) {
        case 'runtimeInfo': case 'runtimeStart': case 'runtimeAttach': case 'runtimeStop':
          if (!runtime) throw Error('运行宿主不可用')
          return runtime.dispatch(method, data)
        case 'experiments': case 'submitExperiment': case 'cancelExperiment':
        case 'experimentLog': case 'experimentFile': case 'importExperiment': case 'export':
          if (!experiment) throw Error('实验服务不可用')
          return experiment(method, data, doc.uri)
        case 'inspect': return refresh()
        case 'compile': {
          const state = checked(data)
          await verifyState(state)
          const result = await project(python(), script, { ...state.input, compile: true }, lifetime.signal)
          await verifyState(state)
          return result.compiled
        }
        case 'openSubtree': return openSubtree(data)
        case 'openPythonGraph': return openPythonGraph(data)
        case 'openDefinition': return openDefinition(data)
        case 'createGraph':
          creatingGraph ??= createGraph().finally(() => { creatingGraph = undefined })
          return creatingGraph
        case 'patch': return write(writeUri, () => patch(data))
        case 'save': return write(writeUri, async () => {
          const state = checked(data)
          if (state.bindings) await verifyState(state)
          if (!await state.source.save()) throw Error('源码未保存')
          if (state.bindings) await verifyState(state)
          if (!matches(state)) throw Error('保存期间源码发生变化，正在重新读取')
          dirtyChanged()
        })
        case 'undo': case 'redo':
          return write(writeUri, async () => {
            if (isAlive() && !booster && panel.active) await commands.executeCommand(method)
          })
        case 'locate': {
          // Keep the webview focused, and never open a new tab just for a trace step.
          if (stale || !sameStamp(data, latest)) return
          const node = data.definition ? latest.catalog?.find(item => item.id === data.definition)
            : latest.graphs.find(g => g.id === data.graph)?.nodes.find(n => n.id === data.node)
          location = node && !node.shared && node.line >= 1 && node.line <= doc.lineCount
            ? { ...stamp(latest), line: node.line } : undefined
          showLocation()
          return
        }
        case 'reveal': {
          const state = data?.line !== undefined || data?.version !== undefined || data?.hash !== undefined
            ? checked(data?.version !== undefined || data?.hash !== undefined ? data : undefined) : undefined
          if (data?.parameter && !state) await openParameters()
          const source = data?.parameter ? target() : doc
          if (!isAlive() || !source || source.isClosed) throw outOfDate()
          const line = Math.max(0, Math.min(source.lineCount - 1, (Math.trunc(Number(data?.line)) || 1) - 1))
          const editor = source === doc ? pairedEditor() : window.visibleTextEditors.find(item => item.document === source)
          const options = { viewColumn: editor?.viewColumn || vscode.ViewColumn.Beside,
            selection: source.lineAt(line).range, preview: false }
          const opened = source === doc ? await workspaceView.showSource(options) : await window.showTextDocument(source, options)
          if (!isAlive() || opened.document !== source || source.isClosed || (state && !matches(state))) throw outOfDate()
          return
        }
        case 'loadTrace': {
          if (playtests.get(doc.uri)) throw Error('该蓝图正在跟随比赛调试')
          const state = checked()
          const file = (await window.showOpenDialog({ canSelectMany: false, openLabel: '打开执行轨迹',
            filters: { '执行轨迹': ['jsonl', 'ndjson', 'json'] } }))?.[0]
          if (!file || !isAlive()) return null
          const trace = await loadTrace(file, state)
          await runtime?.stop()
          stopFollowing()
          return trace
        }
        case 'followTrace': return startFollowing()
        case 'stopTrace': return stopFollowing()
        case 'playtestSeat': {
          const session = playtests.get(doc.uri)
          if (session && session.id === data?.id) session.selectSeat(data.player, true)
          return
        }
        default: throw Error('未知源码操作')
      }
    }
    web.onDidReceiveMessage(async ({ id, method, data }) => {
      if (!isAlive()) return
      try { send({ id, result: await dispatch(method, data) }) }
      catch (e) {
        send({ id, error: e.message })
        if (method === 'patch' && stale) void refresh()
      }
    })
    web.html = html(web, media, 'source')
  }
  context.subscriptions.push(
    playtests,
    commands.registerCommand('brainStudio.source', open),
    commands.registerCommand('brainStudio.attachTrace', attachTrace),
    window.registerCustomEditorProvider(viewType, { resolveCustomTextEditor }, {
      webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: true
    })
  )
  return { followPlaytestTrace: playtests.follow }
}

module.exports = { registerSources, projectSource, replacement, fingerprint, defaultPython }
