const { posix } = require('node:path')

const sourceView = 'brainStudio.source'
const extensions = '**/*.{py,xml}'
const generated = '**/{.git,.venv,venv,node_modules,__pycache__,out,dist,test-results,install,log,build,build-*}/**'
const maxAssets = 750
const maxSourceBytes = 2_000_000

function assetKind(uri) {
  if (/\.xml$/i.test(uri.path)) return 'xml'
  if (/\.py$/i.test(uri.path)) return 'python'
}

function openBlueprint(vscode, uri, column) {
  const kind = assetKind(uri)
  if (!kind) throw Error('请选择 Python 或 BehaviorTree.CPP XML')
  return vscode.commands.executeCommand('vscode.openWith', uri, sourceView, column)
}

function hasBlueprint(kind, text, path) {
  if (kind === 'xml') return /<BehaviorTree(?:\s|>)/.test(text.replace(/<!--[\s\S]*?-->/g, ''))
  if (kind !== 'python') return true
  const decorator = '(?:behavior_graph|decision_graph|skill_graph)'
  if (new RegExp(`^\\s*@(?:\\w+\\.)*${decorator}\\b`, 'm').test(text)) return true
  for (const match of text.matchAll(new RegExp(`\\b${decorator}\\s+as\\s+(\\w+)`, 'g'))) {
    if (new RegExp(`^\\s*@${match[1]}\\b`, 'm').test(text)) return true
  }
  return /(?:^|\/)src\/player\.py$/.test(path) && /\bclass\s+Player\b/.test(text) && text.includes('KICK_EXIT_M')
}

function createWorkbench(vscode) {
  const { workspace, window, commands, Uri, ViewColumn } = vscode
  const destinations = new Set()
  const key = (uri, column) => `${column}:${uri.toString()}`
  const groups = () => window.tabGroups?.all ?? []
  const nativeTab = (group, uri) => group?.tabs.find(tab =>
    tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString())
  const groupAt = column => groups().find(group => group.viewColumn === column)
  const rootFor = uri => workspace.getWorkspaceFolder(uri)?.uri ?? Uri.joinPath(uri, '..')

  function bind(doc, panel, send) {
    let assets = new Map(), generation = 0, disposed = false, pairedColumn, pairedTab, emitted
    let queue = Promise.resolve()
    function mode() {
      const group = groupAt(pairedColumn)
      return pairedColumn !== undefined && ((pairedTab && group?.activeTab === pairedTab) ||
        window.visibleTextEditors.some(editor => editor.document === doc && editor.viewColumn === pairedColumn)) ?
        'split' : 'blueprint'
    }

    function publish(force = false) {
      if (disposed) return
      const next = mode()
      if (force || emitted !== next) { emitted = next; send({ event: 'viewMode', mode: next }) }
    }

    function inOrder(action) {
      const result = queue.then(() => {
        if (disposed) throw Error('蓝图编辑器已关闭')
        return action()
      })
      queue = result.catch(() => {})
      return result
    }

    let ownsTab = false
    async function showSource(options) {
      const before = new Set(groups().flatMap(group => group.tabs))
      const editor = await window.showTextDocument(doc, options)
      if (disposed || editor.document !== doc || editor.viewColumn === panel.viewColumn) return editor
      pairedColumn = editor.viewColumn
      const tab = nativeTab(groupAt(pairedColumn), doc.uri)
      ownsTab = tab === pairedTab ? ownsTab : !!tab && !before.has(tab)
      pairedTab = tab
      publish()
      return editor
    }

    async function split(column = ViewColumn.Beside) {
      const editor = await showSource({ viewColumn: column, preserveFocus: true, preview: false })
      if (disposed || editor.document !== doc || editor.viewColumn === panel.viewColumn)
        throw Error('无法打开源码分屏')
      return { mode: 'split' }
    }

    async function blueprint() {
      const tab = ownsTab && pairedTab
      if (tab && groups().some(group => group.tabs.includes(tab)) && !await window.tabGroups.close(tab, true))
        throw Error('源码标签页未关闭')
      pairedColumn = pairedTab = undefined
      ownsTab = false
      publish()
      return { mode: 'blueprint' }
    }

    async function listAssets() {
      const ticket = ++generation
      const root = rootFor(doc.uri)
      const candidates = new Map()
      const include = file => {
        const path = posix.relative(root.path, file.path)
        if (root.scheme === file.scheme && root.authority === file.authority && path && path !== '..' &&
            !path.startsWith('../') && assetKind(file)) candidates.set(file.toString(), { file, path })
      }
      for (const file of await workspace.findFiles(new vscode.RelativePattern(root, extensions), generated, maxAssets)) include(file)
      include(doc.uri)

      const buffers = new Map(workspace.textDocuments.filter(item => !item.isClosed).map(item => [item.uri.toString(), item]))
      const entries = []
      const inputs = Array.from(candidates)
      for (let i = 0; i < inputs.length && !disposed && ticket === generation; i += 16) {
        const batch = await Promise.all(inputs.slice(i, i + 16).map(async ([id, { file, path }]) => {
          const kind = assetKind(file), active = id === doc.uri.toString()
          if (!active) {
            try {
              const buffer = buffers.get(id)
              const stat = buffer ? undefined : await workspace.fs.stat(file)
              if (stat && (stat.type !== vscode.FileType.File || stat.size > maxSourceBytes)) return
              const text = buffer?.getText() ?? Buffer.from(await workspace.fs.readFile(file)).toString('utf8')
              if (text.length > maxSourceBytes || !hasBlueprint(kind, text, path)) return
            } catch { return }
          }
          return { asset: { id, name: posix.basename(path), path, kind, active }, file }
        }))
        entries.push(...batch.filter(Boolean))
      }
      if (disposed || ticket !== generation || root.toString() !== rootFor(doc.uri).toString()) return []
      entries.sort((a, b) => a.asset.path.localeCompare(b.asset.path))
      assets = new Map(entries.map(item => [item.asset.id, item]))
      return entries.map(item => item.asset)
    }

    async function openGraph(file, column = panel.viewColumn) {
      const paired = mode() === 'split' ? pairedColumn : undefined
      await openBlueprint(vscode, file, column)
      if (paired === undefined) return
      const nextKey = key(file, column)
      const next = [...destinations].find(destination => destination.key() === nextKey)
      if (next && !disposed) {
        await next.split(paired)
        await blueprint()
      }
    }

    async function openAsset(data) {
      const item = assets.get(data?.id)
      if (!item) throw Error('蓝图资源不在当前项目索引中，请刷新列表')
      if (item.asset.active) return
      const root = rootFor(doc.uri)
      if (Uri.joinPath(root, item.asset.path).toString() !== item.file.toString())
        throw Error('蓝图资源已移出当前项目')
      await openGraph(item.file)
    }

    const destination = { key: () => key(doc.uri, panel.viewColumn), split }
    destinations.add(destination)
    const tabs = window.tabGroups?.onDidChangeTabs?.(() => publish())
    const visible = window.onDidChangeVisibleTextEditors?.(() => publish())
    const views = panel.onDidChangeViewState?.(() => { if (panel.active) publish(true) })
    panel.onDidDispose(() => {
      disposed = true
      destinations.delete(destination)
      tabs?.dispose(); visible?.dispose(); views?.dispose()
    })
    return {
      showSource,
      openGraph: (file, column) => inOrder(() => openGraph(file, column)),
      handles: method => ['projectAssets', 'openAsset', 'viewMode'].includes(method),
      dispatch(method, data) {
        if (method === 'projectAssets') return listAssets()
        if (method === 'openAsset') return inOrder(() => openAsset(data))
        if (data === undefined) return { mode: mode() }
        return inOrder(async () => {
          switch (data?.mode) {
            case 'blueprint': return blueprint()
            case 'split': return split(groupAt(pairedColumn)?.viewColumn)
            case 'code':
              await commands.executeCommand('vscode.openWith', doc.uri, 'default', panel.viewColumn)
              if (pairedColumn !== undefined) await blueprint()
              return { mode: 'code' }
            default: throw Error('未知的蓝图视图')
          }
        })
      },
      pairedEditor() {
        if (mode() === 'split')
          return window.visibleTextEditors.find(editor => editor.document === doc && editor.viewColumn === pairedColumn)
      }
    }
  }
  return { bind }
}

module.exports = { assetKind, createWorkbench, openBlueprint, sourceView }
