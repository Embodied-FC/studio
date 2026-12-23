import assert from 'node:assert/strict'
import { posix } from 'node:path'
import { test } from 'node:test'
import { createWorkbench, openBlueprint } from '../vscode/workbench.cjs'

class Uri {
  constructor(path, scheme = 'file') { Object.assign(this, { path, scheme, authority: '' }) }
  static joinPath(uri, ...parts) { return new Uri(posix.join(uri.path, ...parts), uri.scheme) }
  toString() { return `${this.scheme}://${this.path}` }
}

function events() {
  const listeners = new Set()
  return {
    on(listener) { listeners.add(listener); return { dispose: () => listeners.delete(listener) } },
    emit() { for (const listener of listeners) listener() }
  }
}

function fixture() {
  const files = new Map(), views = new Map(), groups = new Map(), calls = [], changes = events()
  class TabInputText { constructor(uri) { this.uri = uri } }
  const documents = () => [...groups.values()].flatMap(group => {
    const uri = group.activeTab?.input.uri
    const document = uri && files.get(uri.toString())
    return document && group.activeTab.input instanceof vscode.TabInputText ? [{ document, viewColumn: group.viewColumn }] : []
  })
  function group(column) {
    if (!groups.has(column)) groups.set(column, { viewColumn: column, tabs: [] })
    return groups.get(column)
  }
  const vscode = {
    Uri, TabInputText, ViewColumn: { Active: -1, Beside: -2 }, FileType: { File: 1 },
    RelativePattern: class { constructor(root, glob) { Object.assign(this, { root, glob }) } },
    workspace: {
      getWorkspaceFolder: () => ({ uri: new Uri('/work') }),
      get textDocuments() { return [...files.values()].filter(doc => doc.isOpen) },
      async findFiles() { return [...files.values()].map(doc => doc.uri) },
      fs: {
        async stat(uri) { return { type: 1, size: files.get(uri.toString()).text.length } },
        async readFile(uri) { return Buffer.from(files.get(uri.toString()).text) }
      }
    },
    window: {
      get visibleTextEditors() { return documents() },
      onDidChangeVisibleTextEditors: changes.on,
      tabGroups: {
        get all() { return [...groups.values()] },
        onDidChangeTabs: changes.on,
        async close(tab) {
          const owner = vscode.window.tabGroups.all.find(item => item.tabs.includes(tab))
          if (!owner) return false
          owner.tabs = owner.tabs.filter(item => item !== tab)
          if (owner.activeTab === tab) owner.activeTab = owner.tabs.at(-1)
          changes.emit()
          return true
        }
      },
      async showTextDocument(doc, options) {
        const column = options.viewColumn === -2 ? 2 : options.viewColumn
        const owner = group(column)
        const tab = owner.tabs.find(item => item.input instanceof TabInputText && item.input.uri === doc.uri)
          ?? { input: new TabInputText(doc.uri) }
        if (!owner.tabs.includes(tab)) owner.tabs.push(tab)
        owner.activeTab = tab
        calls.push({ op: 'text', doc, column, options })
        changes.emit()
        return { document: doc, viewColumn: column }
      }
    },
    commands: {
      async executeCommand(name, uri, type, column) {
        calls.push({ op: name, uri, type, column })
        const doc = files.get(uri.toString())
        if (type === 'default') return vscode.window.showTextDocument(doc, { viewColumn: column })
        return panel(doc, column)
      }
    }
  }
  const workbench = createWorkbench(vscode)
  function panel(doc, column = 1) {
    const id = `${column}:${doc.uri}`
    if (!views.has(id)) {
      const send = [], disposed = events(), changed = events()
      const panel = { active: true, viewColumn: column, onDidDispose: disposed.on, onDidChangeViewState: changed.on }
      const view = workbench.bind(doc, panel, msg => send.push(msg))
      views.set(id, { rpc: view.dispatch, send, focus: changed.emit, dispose: disposed.emit, doc })
    }
    return views.get(id)
  }
  function file(path, text, edit) {
    const uri = new Uri(path)
    const doc = { uri, text, isOpen: edit !== undefined, getText: () => edit ?? text }
    files.set(uri.toString(), doc)
    return doc
  }
  return { vscode, file, panel, calls, group }
}

test('Split leaves pre-existing same-document tabs intact', async () => {
  const h = fixture(), doc = h.file('/work/demo.py', '@br.decision_graph\ndef demo(): pass')
  await h.vscode.window.showTextDocument(doc, { viewColumn: 2 })
  const view = h.panel(doc)
  await view.rpc('viewMode', { mode: 'split' })
  await view.rpc('viewMode', { mode: 'blueprint' })
  assert.equal(h.group(2).activeTab.input.uri, doc.uri)
})

test('switching assets preserves pre-existing source tabs across the Split handoff', async () => {
  const h = fixture(), original = h.file('/work/original.py', '@br.decision_graph\ndef demo(): pass')
  const target = h.file('/work/target.xml', '<BehaviorTree ID="Target"/>')
  await h.vscode.window.showTextDocument(original, { viewColumn: 2 })
  await h.vscode.window.showTextDocument(target, { viewColumn: 2 })
  const existing = [...h.group(2).tabs]
  const view = h.panel(original)
  await view.rpc('projectAssets')
  await view.rpc('viewMode', { mode: 'split' })
  await view.rpc('openAsset', { id: target.uri.toString() })
  assert.equal(h.group(2).activeTab, existing[1])
  assert.deepEqual(view.rpc('viewMode'), { mode: 'blueprint' })
  const next = h.panel(target)
  assert.deepEqual(next.rpc('viewMode'), { mode: 'split' })
  await next.rpc('viewMode', { mode: 'blueprint' })
  assert.deepEqual(h.group(2).tabs, existing)
})

test('Blueprint starts alone, Split owns the matching Code tab, and Code can reopen Blueprint', async () => {
  const h = fixture(), doc = h.file('/work/demo.py', '@br.decision_graph\ndef demo(): pass')
  const unrelated = h.file('/work/settings.py', 'setting = 1')
  const view = h.panel(doc)
  assert.deepEqual(view.rpc('viewMode'), { mode: 'blueprint' })
  assert.deepEqual(h.calls, [])

  await h.vscode.window.showTextDocument(unrelated, { viewColumn: 2 })
  assert.deepEqual(await view.rpc('viewMode', { mode: 'split' }), { mode: 'split' })
  assert.equal(h.calls.at(-1).options.preserveFocus, true)
  assert.equal(h.group(2).activeTab.input.uri, doc.uri)
  assert.deepEqual(view.send.at(-1), { event: 'viewMode', mode: 'split' })

  await h.vscode.window.tabGroups.close(h.group(2).activeTab)
  assert.deepEqual(view.rpc('viewMode'), { mode: 'blueprint' })
  assert.deepEqual(view.send.at(-1), { event: 'viewMode', mode: 'blueprint' })
  await view.rpc('viewMode', { mode: 'split' })
  await view.rpc('viewMode', { mode: 'blueprint' })
  assert.deepEqual(h.group(2).tabs.map(tab => tab.input.uri), [unrelated.uri])

  await view.rpc('viewMode', { mode: 'split' })
  assert.deepEqual(await view.rpc('viewMode', { mode: 'code' }), { mode: 'code' })
  assert.equal(h.group(1).activeTab.input.uri, doc.uri)
  assert.deepEqual(h.group(2).tabs.map(tab => tab.input.uri), [unrelated.uri])
  await openBlueprint(h.vscode, doc.uri, 1)
  view.focus()
  assert.equal(h.calls.at(-1).type, 'brainStudio.source')
  assert.equal(h.calls.at(-1).column, 1)
  assert.deepEqual(view.send.at(-1), { event: 'viewMode', mode: 'blueprint' })
})

test('project assets use current buffers, reject arbitrary URIs, and cross formats in the same group', async () => {
  const h = fixture(), py = h.file('/work/main.py', 'unfinished', '@br.decision_graph\ndef choose(): pass')
  const xml = h.file('/work/trees/main.xml', '<root><BehaviorTree ID="Main"/></root>')
  h.file('/work/legacy.brain.json', '{}')
  h.file('/work/constants.py', 'AIR = 1')
  h.file('/work/launch.xml', '<launch/>')
  h.file('/work/comment.xml', '<!-- <BehaviorTree ID="Not a tree"/> -->')
  h.file('/outside/sibling.brain.json', '{}')
  const view = h.panel(py)
  const assets = await view.rpc('projectAssets')
  assert.deepEqual(assets.map(({ path, kind, active }) => [path, kind, active]), [
    ['main.py', 'python', true], ['trees/main.xml', 'xml', false]
  ])
  await assert.rejects(view.rpc('openAsset', { id: 'file:///outside/sibling.brain.json' }), /索引/)

  await view.rpc('viewMode', { mode: 'split' })
  await view.rpc('openAsset', { id: assets.find(asset => asset.kind === 'xml').id })
  assert.equal(h.calls.at(-2).type, 'brainStudio.source')
  assert.equal(h.calls.at(-2).column, 1)
  assert.equal(h.group(2).activeTab.input.uri, xml.uri)
  assert.deepEqual(h.panel(xml).rpc('viewMode'), { mode: 'split' })
  assert.deepEqual(h.group(2).tabs.map(tab => tab.input.uri), [xml.uri])
  assert.deepEqual(view.rpc('viewMode'), { mode: 'blueprint' })

  const tree = h.panel(xml)
  const destination = await tree.rpc('projectAssets')
  await tree.rpc('viewMode', { mode: 'blueprint' })
  await tree.rpc('openAsset', { id: destination.find(asset => asset.kind === 'python').id })
  assert.equal(h.calls.at(-1).type, 'brainStudio.source')
  assert.equal(h.calls.at(-1).column, 1)
  assert.deepEqual(h.panel(py).rpc('viewMode'), { mode: 'blueprint' })
})
