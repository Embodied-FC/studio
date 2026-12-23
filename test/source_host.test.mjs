import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, symlink, truncate, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import sources from '../vscode/sources.cjs'
import { policySession, treeFolder } from '../vscode/t2_policies.cjs'

const { registerSources, projectSource, replacement } = sources
const root = fileURLToPath(new URL('..', import.meta.url))
const runtime = mkdtempSync(join(tmpdir(), 'brain-studio-source-tests-'))
const script = join(runtime, 'inspect_source.py')
copyFileSync(join(root, 'vscode/inspect_source.py'), script)
for (const folder of ['brain', 'adapters']) symlinkSync(join(root, folder), join(runtime, folder), 'junction')
after(() => rmSync(runtime, { recursive: true, force: true }))

const xml = readFileSync(join(root, 'vscode/examples/python-source/tree.xml'), 'utf8')
const edit = { op: 'param', graph: 'Striker', node: '0.3', param: 'speed', value: '5.5' }
const request = ({ version, hash }, extra = {}) => ({ version, hash, edit, ...extra })
function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const events = () => {
  const listeners = new Set()
  return {
    subscribe(listener) {
      listeners.add(listener)
      return { dispose: () => listeners.delete(listener) }
    },
    fire(message) { return Promise.all([...listeners].map(listener => listener(message))) }
  }
}

class Uri {
  constructor(path, scheme = 'file') { Object.assign(this, { path, scheme }) }
  static joinPath(uri, ...parts) { return new Uri(posix.join(uri.path, ...parts), uri.scheme) }
  static file(path) { return new Uri(path) }
  get fsPath() { return this.path }
  toString() { return `${this.scheme}://${this.path}` }
}

function host(t, project = projectSource, { workspacePath = runtime, isTrusted = true, bindRuntime } = {}) {
  const docs = new Map(), commands = new Map(), files = new Map(), panels = [], dialogs = [], reads = [],
    failures = [], edits = [], reveals = [], actions = [], opened = [], saveDialogs = []
  const editors = [], groups = new Map()
  const change = events(), saved = events(), closed = events(), config = events(), visibility = events(), disk = events(), trust = events()
  let provider, onApply, afterApply, onRead

  class TabInputText {
    constructor(uri) { this.uri = uri }
  }

  function document(path, text) {
    const doc = {
      uri: new Uri(path), text, version: 1, isClosed: false, isDirty: false,
      getText() { return this.text },
      get lineCount() { return this.text.split('\n').length },
      positionAt(offset) { return offset },
      lineAt(line) { return { range: { line } } },
      async save() { this.isDirty = false; await saved.fire(this); return true },
      set(text) {
        this.text = text
        this.version++
        this.isDirty = true
        void change.fire({ document: this, contentChanges: [{}] })
      },
      close() {
        this.isClosed = true
        docs.delete(this.uri.toString())
        void closed.fire(this)
      }
    }
    docs.set(doc.uri.toString(), doc)
    return doc
  }

  const vscode = {
    Uri, TabInputText, ViewColumn: { Beside: -2 }, FileType: { File: 1, Directory: 2 },
    RelativePattern: class { constructor(baseUri, pattern) { Object.assign(this, { baseUri, pattern }) } },
    ThemeColor: class {},
    TextEditorRevealType: { InCenterIfOutsideViewport: 2 },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }) } },
    WorkspaceEdit: class { replace(uri, range, text) { this.entry = { uri, range, text } } },
    commands: {
      registerCommand(name, callback) { commands.set(name, callback) },
      async executeCommand(name, file, view, column) {
        if (name !== 'vscode.openWith') { actions.push(name); return }
        const existing = panels.find(item => item.doc.uri.toString() === file.toString() && item.viewColumn === column)
        const target = existing || await panel(
          docs.get(file.toString()) || document(file.fsPath, await readFile(file.fsPath, 'utf8')), true, column)
        await target.focus()
        if (!existing) await target.inspect()
        opened.push({ file, view, column, panel: target })
      }
    },
    window: {
      get visibleTextEditors() {
        return [...editors, ...[...groups.values()].flatMap(group => group.activeTab?.editor ?? [])]
      },
      onDidChangeVisibleTextEditors: visibility.subscribe,
      tabGroups: {
        get all() { return [...groups.values()] },
        async close(tab) {
          const group = this.all.find(item => item.tabs.includes(tab))
          if (!group) return false
          group.tabs = group.tabs.filter(item => item !== tab)
          if (group.activeTab === tab) group.activeTab = group.tabs.at(-1)
          await visibility.fire()
          return true
        }
      },
      createTextEditorDecorationType: () => ({ dispose() {} }),
      async showOpenDialog() { return dialogs.shift() },
      async showSaveDialog(options) { saveDialogs.push(options); return dialogs.shift() },
      showErrorMessage(message) { failures.push(message) },
      async showTextDocument(document, options) {
        reveals.push({ document, options })
        if (document instanceof Uri) document = await vscode.workspace.openTextDocument(document)
        const viewColumn = options.viewColumn === vscode.ViewColumn.Beside
          ? (panels.find(panel => panel.active)?.viewColumn ?? 1) + 1 : options.viewColumn
        const group = groups.get(viewColumn) ?? { viewColumn, tabs: [] }
        const tab = group.tabs.find(item => item.input.uri.toString() === document.uri.toString()) ??
          { input: new TabInputText(document.uri), editor: { document, viewColumn, setDecorations() {}, revealRange() {} } }
        if (!group.tabs.includes(tab)) group.tabs.push(tab)
        group.activeTab = tab
        groups.set(viewColumn, group)
        await visibility.fire()
        return tab.editor
      },
      registerCustomEditorProvider(_name, value) { provider = value }
    },
    workspace: {
      isTrusted, getWorkspaceFolder: () => workspacePath ? { uri: new Uri(workspacePath) } : undefined,
      get textDocuments() { return [...docs.values()] },
      getConfiguration() { return { get: () => process.env.BRAIN_SOURCE_PYTHON } },
      async openTextDocument(uri) {
        return docs.get(uri.toString()) || document(uri.fsPath, await readFile(uri.fsPath, 'utf8'))
      },
      onDidChangeTextDocument: change.subscribe, onDidSaveTextDocument: saved.subscribe,
      onDidCloseTextDocument: closed.subscribe, onDidChangeConfiguration: config.subscribe,
      onDidGrantWorkspaceTrust: trust.subscribe,
      createFileSystemWatcher({ baseUri, pattern }) {
        assert.ok(['*_nodes.{py,pyi}', 'node/*.{py,pyi}', '.brain-studio/graphs.json'].includes(pattern))
        const create = events(), change = events(), remove = events()
        const sub = disk.subscribe(({ type, uri }) => {
          const matches = pattern === '.brain-studio/graphs.json' ? uri.path === join(baseUri.path, pattern)
            : pattern === 'node/*.{py,pyi}' ? posix.dirname(uri.path) === join(baseUri.path, 'node') && /\.pyi?$/.test(uri.path)
              : posix.dirname(uri.path) === baseUri.path && /_nodes\.pyi?$/.test(uri.path)
          if (matches)
            return { create, change, remove }[type].fire(uri)
        })
        return { onDidCreate: create.subscribe, onDidChange: change.subscribe, onDidDelete: remove.subscribe,
          dispose: sub.dispose }
      },
      async applyEdit(batch) {
        const { uri, range, text } = batch.entry
        const doc = docs.get(uri.toString())
        const version = doc.version
        await onApply?.(doc)
        // VS Code's bulk edit protects the target version across the host call.
        if (doc.isClosed || doc.version !== version) return false
        edits.push(batch.entry)
        doc.set(doc.text.slice(0, range.start) + text + doc.text.slice(range.end))
        await afterApply?.(doc)
        return true
      },
      fs: {
        async stat(uri) { return { type: 1, size: files.get(uri.path).length } },
        async readFile(uri) { reads.push(uri.path); await onRead?.(); return files.get(uri.path) }
      }
    }
  }
  const subscriptions = []
  const source = registerSources(vscode, { subscriptions, extensionUri: Uri.file('/extension'), asAbsolutePath: () => script },
    () => '', undefined, project, bindRuntime)
  t.after(() => subscriptions[0].dispose())
  t.after(() => Promise.all(panels.map(panel => panel.dispose())))

  async function panel(doc, active = true, viewColumn = 1) {
    const messages = [], inbox = events(), views = events(), dispose = events()
    let messageId = 0
    const p = {
      doc, active, viewColumn, messages,
      webview: { onDidReceiveMessage: inbox.subscribe, postMessage: message => messages.push(message) },
      onDidDispose: dispose.subscribe, onDidChangeViewState: views.subscribe,
      dispose: () => dispose.fire(),
      reveal() { return p.focus() },
      focus() {
        for (const panel of panels) panel.active = panel === p
        return views.fire()
      },
      async rpc(method, data) {
        const id = ++messageId
        await inbox.fire({ id, method, data })
        return messages.find(m => m.id === id)
      },
      last(event) { return messages.findLast(m => m.event === event) },
      async inspect() {
        await this.rpc('inspect')
        return this.last('source')?.project
      }
    }
    panels.push(p)
    await provider.resolveCustomTextEditor(doc, p)
    return p
  }
  return { source, panel, document, commands, files, dialogs, reads, failures, edits, reveals, actions, opened, saveDialogs,
    editors, visibility, groups,
    showText: (doc, viewColumn) => vscode.window.showTextDocument(doc, { viewColumn }),
    disk(type, path) { return disk.fire({ type, uri: Uri.file(path) }) },
    grantTrust() { vscode.workspace.isTrusted = true; return trust.fire() },
    onApply(callback) { onApply = callback },
    afterApply(callback) { afterApply = callback },
    onRead(callback) { onRead = callback } }
}

test('split source views serialize edits on their shared document and reject a bad hash', async t => {
  const started = deferred(), unblock = deferred()
  let patchCalls = 0
  const h = host(t, async (...args) => {
    if (args[2].edit) {
      patchCalls++
      started.resolve()
      await unblock.promise
    }
    return projectSource(...args)
  })
  const doc = h.document('/work/tree.xml', xml)
  const a = await h.panel(doc), b = await h.panel(doc, false)
  const [a0, b0] = await Promise.all([a.inspect(), b.inspect()])
  assert.equal(a0.version, b0.version)
  assert.match((await a.rpc('patch', request(a0, { hash: 'wrong' }))).error, /已更新/)
  const first = a.rpc('patch', request(a0))
  await started.promise
  const second = b.rpc('patch', request(b0, { edit: { ...edit, value: '6.5' } }))
  unblock.resolve()
  assert.equal((await first).error, undefined)
  assert.match((await second).error, /已更新/)
  assert.equal(patchCalls, 1)
  assert.equal(h.edits.length, 1)
  assert.equal(doc.text, xml.replace('speed="4.5"', 'speed="5.5"'))
  assert.equal(b.last('sourceStale').dirty, true)
  assert.equal(a.last('source').project.dirty, true)
  assert.equal((await a.rpc('save', request(a.last('source').project))).error, undefined)
  assert.equal(a.last('sourceDirty').dirty, false)
  await a.rpc('undo')
  await b.rpc('redo')
  assert.deepEqual(h.actions, ['undo'])
})

test('a reopened param.py cannot accept an old patch even when its version and content match', async t => {
  const started = deferred(), unblock = deferred()
  const h = host(t, async (_python, _script, input) => {
    if (input.edit) { started.resolve(); await unblock.promise }
    return { project: { graphs: [] }, changed: input.edit ? 'KICK_EXIT_M = 2\n' : null }
  })
  const player = h.document('/work/src/player.py', 'class Player:\n    threshold = KICK_EXIT_M\n')
  const parameters = h.document('/work/src/param.py', 'KICK_EXIT_M = 1\n')
  const panel = await h.panel(player)
  const initial = await panel.inspect()
  const pending = panel.rpc('patch', request(initial))
  await started.promise
  parameters.close()
  const reopened = h.document(parameters.uri.path, parameters.text)
  const current = await panel.inspect()
  assert.equal(current.hash, initial.hash)
  assert.equal(reopened.version, parameters.version)
  assert.notEqual(current.version, initial.version)
  unblock.resolve()
  assert.match((await pending).error, /已更新/)
  assert.match((await panel.rpc('patch', request(initial))).error, /已更新/)
  assert.equal(h.edits.length, 0)
  assert.equal((await panel.rpc('reveal', { parameter: true })).error, undefined)
  assert.equal(h.reveals[0].document, reopened)
  await panel.rpc('undo')
  assert.deepEqual(h.actions, [])
})

test('a delayed WorkspaceEdit cannot overwrite a raw editor change', async t => {
  const h = host(t)
  const doc = h.document('/work/tree.xml', xml)
  const panel = await h.panel(doc)
  const initial = await panel.inspect()
  h.onApply(source => source.set(source.text.replace('speed="4.5"', 'speed="7.5"')))
  assert.match((await panel.rpc('patch', request(initial))).error, /未写入/)
  assert.equal(h.edits.length, 0)
  assert.match(doc.text, /speed="7.5"/)
  assert.match((await panel.rpc('reveal', { line: 8, ...request(initial) })).error, /已更新/)
})

test('invalid syntax shows a diagnostic and the next valid inspection recovers', async t => {
  const h = host(t)
  const doc = h.document('/work/tree.xml', xml)
  const panel = await h.panel(doc)
  const first = await panel.inspect()
  doc.set('<root><BehaviorTree></root>')
  await panel.rpc('inspect')
  assert.match(panel.last('sourceError').error, /mismatch/i)
  assert.equal(panel.last('sourceError').stale, true)
  assert.match((await panel.rpc('patch', request(first))).error, /已更新/)
  doc.set(xml)
  const repaired = await panel.inspect()
  assert.equal(repaired.hash, first.hash)
  assert.notEqual(repaired.version, first.version)
  assert.equal((await panel.rpc('reveal', { line: 8, ...request(repaired) })).error, undefined)
  assert.deepEqual(h.reveals[0].options.selection, { line: 7 })
})

const bindingGraph = `import brain as br
from football_nodes import can_shoot
from distance_nodes import distance

@br.behavior_graph
def striker(x: float) -> bool:
    value = distance(x)
    return can_shoot(value, limit=0.8)
`
const bindingText = label => `# Generated by brain.cpp v1
import brain as br
raise RuntimeError("this source must not run")
@br.node(label="${label}")
def can_shoot(value: float, limit: float = 0.7) -> bool:
    raise RuntimeError("native code must not load")
`
const distanceText = `# Generated by brain.cpp v1
import brain as br
@br.node
def distance(value: float) -> float:
    raise RuntimeError("native code must not load")
`
const sha = text => createHash('sha256').update(text).digest('hex')
function boundPatch(project, value) {
  const graph = project.graphs[0]
  const node = graph.nodes.find(node => node.function === 'can_shoot')
  return request(project, { edit: { op: 'param', graph: graph.id, node: node.id, param: 'limit', value } })
}
async function boundFixture(t, project, options) {
  const dir = mkdtempSync(join(runtime, 'native-'))
  const h = host(t, project, options)
  const path = join(dir, 'football_nodes.py')
  await writeFile(join(dir, 'distance_nodes.py'), distanceText)
  const doc = h.document(join(dir, 'graph.py'), bindingGraph)
  return { h, dir, path, doc, panel: await h.panel(doc) }
}

test('native bindings project and patch call sites without importing or modifying the modules', async t => {
  const { h, path, doc, panel } = await boundFixture(t)
  const football = bindingText('Can Shoot')
  await writeFile(path, football)
  const source = await panel.inspect()
  assert.deepEqual(source.diagnostics, [])
  assert.equal(source.hash, sha(`${bindingGraph}\0distance_nodes\0${distanceText}\0football_nodes\0${football}`))
  const definition = source.catalog.find(item => item.id === 'can_shoot')
  assert.equal(definition.line, 2)
  assert.equal(definition.params[0].editable, false)

  assert.equal((await panel.rpc('patch', boundPatch(source, 0.6))).error, undefined)
  assert.equal(doc.text, bindingGraph.replace('limit=0.8', 'limit=0.6'))
  assert.deepEqual(h.edits.map(edit => edit.uri.path), [doc.uri.path])
  assert.equal(await readFile(path, 'utf8'), football)
  const updated = panel.last('source').project
  assert.equal(updated.hash, sha(`${doc.text}\0distance_nodes\0${distanceText}\0football_nodes\0${football}`))
  const call = updated.graphs[0].nodes.find(node => node.function === 'can_shoot')
  const tape = new Uri(join(runtime, 'bound.json'))
  h.files.set(tape.path, Buffer.from(JSON.stringify({
    result: true, sourceHash: updated.hash,
    events: [{ graph: 'striker', node: call.id, function: 'can_shoot', inputs: { value: 0.5, limit: 0.6 }, output: true }]
  })))
  h.dialogs.push([tape])
  const replay = await panel.rpc('loadTrace')
  assert.equal(replay.error, undefined)
  assert.equal(replay.result.verified, true)
  assert.equal(replay.result.frames[0].events[0].node, call.id)
})

test('a static native stub supports editing and needs matching generated signatures for runtime', async t => {
  const { h, path, panel } = await boundFixture(t, undefined, {
    bindRuntime: context => ({ stop() {}, dispose() {}, dispatch: (_method, data) => context.resolve(data) })
  })
  const stub = `${path}i`
  await writeFile(stub, bindingText('Static shooting'))
  let source = await panel.inspect()
  assert.equal(source.catalog.find(definition => definition.id === 'can_shoot').label, 'Static shooting')
  assert.match((await panel.rpc('runtimeStart', request(source))).error, /仅有静态定义.*\.pyi/)
  assert.equal((await panel.rpc('patch', boundPatch(source, 0.6))).error, undefined)
  assert.equal((await panel.rpc('save', request(panel.last('source').project))).error, undefined)

  const compiled = `${bindingText('Static shooting')}\n# runtime wrapper\n`
  await writeFile(path, compiled.replace('limit: float = 0.7', 'limit: float = 0.9'))
  assert.match((await panel.rpc('patch', boundPatch(panel.last('source').project, 0.5))).error, /绑定已更新/)
  await panel.inspect()
  assert.match(panel.last('sourceError').error, /football_nodes\.pyi/)
  await writeFile(path, compiled)
  await h.disk('create', path)
  source = await until(() => {
    const current = panel.last('source')?.project
    return current?.hash === sha(`${panel.doc.text}\0distance_nodes\0${distanceText}\0football_nodes\0${compiled}`) && current
  })
  assert.equal((await panel.rpc('runtimeStart', request(source))).error, undefined)
  await unlink(stub)
  assert.equal((await panel.inspect()).hash, source.hash)
  await writeFile(stub, bindingText('Static shooting'))

  await unlink(path)
  await symlink(stub, path)
  await panel.inspect()
  assert.match(panel.last('sourceError').error, /符号链接.*\.py/)
  await unlink(path)
  const external = join(runtime, 'external_nodes.pyi')
  await rename(stub, external)
  await symlink(external, stub)
  await panel.inspect()
  assert.match(panel.last('sourceError').error, /符号链接.*\.pyi/)
})

test('rebuilding a binding during a patch invalidates the snapshot before write', async t => {
  const started = deferred(), unblock = deferred()
  const { h, path, doc, panel } = await boundFixture(t, async (...args) => {
    if (args[2].edit) { started.resolve(); await unblock.promise }
    return projectSource(...args)
  })
  await writeFile(path, bindingText('Can Shoot'))
  const initial = await panel.inspect()
  const patch = panel.rpc('patch', boundPatch(initial, 0.6))
  await started.promise
  await writeFile(`${path}.new`, bindingText('Shoot Now'))
  await rename(`${path}.new`, path)
  // Keep the watcher notification pending to exercise the pre-write disk check.
  unblock.resolve()
  assert.match((await patch).error, /绑定已更新/)
  assert.equal(h.edits.length, 0)
  assert.equal(doc.text, bindingGraph)
  const current = await panel.inspect()
  assert.notEqual(current.hash, initial.hash)
  assert.notEqual(current.version, initial.version)
  assert.match((await panel.rpc('patch', boundPatch(initial, 0.6))).error, /源码已更新/)
})

for (const conflict of [null, 'before rollback', 'while applying rollback']) {
  test(`a binding rebuilt inside WorkspaceEdit ${conflict ? `keeps user edits ${conflict}` : 'reverts only the patch'}`, async t => {
    const { h, path, doc, panel } = await boundFixture(t)
    await writeFile(path, bindingText('Can Shoot'))
    const initial = await panel.inspect()
    const userEdit = source => source.set(`# user's edit\n${source.text}`)
    h.onApply(async source => {
      if (h.edits.length) {
        if (conflict === 'while applying rollback') userEdit(source)
        return
      }
      const stricter = bindingText('Shoot Now').replace('label="Shoot Now"',
        'label="Shoot Now", params={"limit": br.param(min=0.7)}')
      await writeFile(`${path}.new`, stricter)
      await rename(`${path}.new`, path)
    })
    if (conflict === 'before rollback') h.afterApply(userEdit)

    const result = await panel.rpc('patch', boundPatch(initial, 0.6))
    assert.deepEqual(h.actions, [])
    if (conflict) {
      assert.match(result.error, /无法安全撤回.*已保留现有编辑.*请检查/)
      assert.equal(h.edits.length, 1)
      assert.equal(doc.text, `# user's edit\n${bindingGraph.replace('limit=0.8', 'limit=0.6')}`)
    } else {
      assert.match(result.error, /已撤回本次蓝图修改/)
      assert.equal(doc.text, bindingGraph)
      assert.equal(h.edits.length, 2)
      assert.equal(h.edits[0].range.start, h.edits[1].range.start)
      assert.equal(h.edits[1].text, '8')
      const refreshed = await panel.inspect()
      assert.deepEqual(refreshed.diagnostics, [])
      assert.notEqual(refreshed.hash, initial.hash)
    }
  })
}

test('bindings recover on generation, reject links and oversized files, and block unsaved aliases', async t => {
  const { h, dir, path, panel } = await boundFixture(t)
  await panel.inspect()
  assert.match(panel.last('sourceError').error, /找不到.*football_nodes\.py/)

  const outside = join(runtime, 'outside_nodes.py')
  await writeFile(outside, bindingText('Can Shoot'))
  await symlink(outside, path)
  await panel.inspect()
  assert.match(panel.last('sourceError').error, /符号链接/)
  await unlink(path)
  await writeFile(path, Buffer.alloc(512 * 1024 + 1))
  await panel.inspect()
  assert.match(panel.last('sourceError').error, /大小限制/)
  await writeFile(path, bindingText('Can Shoot'))
  await h.disk('create', path)
  const initial = await until(() => panel.last('source')?.project)
  assert.deepEqual(initial.diagnostics, [])

  const aliasPath = join(dir, 'edited-binding.py')
  await symlink(path, aliasPath)
  const alias = h.document(aliasPath, bindingText('Can Shoot'))
  alias.set(bindingText('Unsaved'))
  assert.match((await panel.rpc('patch', boundPatch(initial, 0.6))).error, /未保存|源码已更新/)
  await panel.inspect()
  await until(() => /未保存/.test(panel.last('sourceError')?.error || ''))
  assert.match(panel.last('sourceError').error, /未保存/)
  assert.equal(h.edits.length, 0)
  alias.close()
  const recovered = await until(() => {
    const source = panel.last('source')?.project
    return source?.version !== initial.version && source
  })
  assert.equal(recovered.hash, initial.hash)
})

test('bindings cannot read outside the trusted workspace and unchanged Python keeps its source hash', async t => {
  const { dir, path, doc, panel } = await boundFixture(t, undefined, { isTrusted: false })
  await writeFile(path, bindingText('Can Shoot'))
  await panel.inspect()
  assert.match(panel.last('sourceError').error, /受信任/)
  const workspacePath = join(dir, 'workspace')
  await mkdir(workspacePath)
  await symlink(dir, join(workspacePath, 'escaped'))
  const outside = host(t, undefined, { workspacePath })
  const escaped = await outside.panel(outside.document(join(workspacePath, 'escaped', 'graph.py'), bindingGraph))
  await escaped.inspect()
  assert.match(escaped.last('sourceError').error, /工作区之外/)

  const ordinary = 'import brain as br\n@br.behavior_graph\ndef idle() -> bool:\n    return True\n'
  doc.set(ordinary)
  const source = await panel.inspect()
  assert.deepEqual(source.diagnostics, [])
  assert.equal(source.hash, sha(ordinary))
})

test('source focus stays next to the graph and restores only current selections when a tab returns', async t => {
  const h = host(t)
  const doc = h.document('/work/split.xml', xml)
  function editor(viewColumn) {
    return { viewColumn, document: doc, highlights: [], scrolls: [],
      setDecorations(_, ranges) { this.highlights.push(ranges) },
      revealRange(range) { this.scrolls.push(range) } }
  }
  const other = editor(1), beside = editor(2)
  h.editors.push(other)
  const panel = await h.panel(doc, true, 3)
  const state = await panel.inspect()
  const node = state.graphs[0].nodes[1]
  const locate = { ...request(state), graph: state.graphs[0].id, node: node.id }
  await panel.rpc('locate', locate)
  assert.deepEqual(other.highlights, [])
  h.editors.push(beside)
  await h.visibility.fire()
  assert.deepEqual(beside.highlights.at(-1), [{ line: node.line - 1 }])
  h.editors.pop()
  await h.visibility.fire()
  await panel.rpc('locate', locate)
  assert.deepEqual(other.highlights, [])
  const restored = editor(2)
  panel.active = false
  h.editors.push(restored)
  await h.visibility.fire()
  assert.deepEqual(restored.highlights.at(-1), [{ line: node.line - 1 }])
  assert.deepEqual(restored.scrolls, [])
  await panel.focus()
  assert.deepEqual(restored.scrolls, [{ line: node.line - 1 }])
  doc.set(xml.replace('speed="4.5"', 'speed="5"'))
  await h.visibility.fire()
  assert.deepEqual(restored.highlights.at(-1), [])
  assert.deepEqual(h.reveals, [])
})

test('trace dialog decodes its selected file and Explorer attaches to the last active panel', async t => {
  const h = host(t)
  const doc = h.document('/work/tree.xml', xml)
  const a = await h.panel(doc), b = await h.panel(doc, false)
  const loaded = await a.inspect()
  await b.inspect()
  const tape = new Uri('/work/tape.jsonl')
  h.files.set(tape.path, Buffer.from(JSON.stringify({
    graph: 'Striker', tick: 20, player: 9, sourceHash: loaded.hash,
    events: [{ node: '0.3', values: { speed: 4.5 } }]
  })))
  h.dialogs.push([tape])
  const { result } = await a.rpc('loadTrace', { path: '/work/ignored.jsonl' })
  assert.deepEqual(h.reads, [tape.path])
  assert.equal(result.hash, loaded.hash)
  assert.equal(result.verified, true)
  assert.equal(result.frames[0].events[0].node, '0.3')

  await b.focus()
  const attach = h.commands.get('brainStudio.attachTrace')
  await attach(tape)
  assert.deepEqual(b.last('trace').trace, result)
  assert.equal(a.last('trace'), undefined)
  await attach(tape.path)
  await attach(new Uri(tape.path, 'https'))
  assert.deepEqual(h.reads, [tape.path, tape.path])
  assert.equal(h.failures.length, 2)
  h.files.set(tape.path, Buffer.from([0xef, 0x80]))
  h.dialogs.push([tape])
  assert.match((await b.rpc('loadTrace')).error, /UTF-8/)

  h.files.set(tape.path, Buffer.from(streamLine(undefined, 21)))
  h.dialogs.push([tape])
  h.onRead(async () => {
    doc.set(xml.replace('speed="4.5"', 'speed="5.5"'))
    await b.inspect()
  })
  assert.match((await b.rpc('loadTrace')).error, /源码已更新/)
})

async function until(get) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = get()
    if (value) return value
    await wait(20)
  }
  assert.fail('Expected trace event')
}

const streamLine = (hash, tick, data = {}) => JSON.stringify({
  graph: 'Striker', tick, player: 9, sourceHash: hash, events: [{ node: '0.3', values: data }]
})

test('playtest opens the source, tails verified decisions and focuses an exact seat and breakpoint', async t => {
  const h = host(t)
  const doc = h.document('/work/strategy.py', `import brain

@brain.decision_graph
def select_play(distance: float) -> str:
    if distance < 6.0:
        return "shoot"
    return "support"
`)
  const file = Uri.file(join(runtime, 'starter-live.jsonl'))
  const frames = [], seats = [], scopes = []
  const lease = await h.source.followPlaytestTrace(doc.uri, file, {
    column: 1,
    onFrame(frame, hash) { frames.push({ frame, hash }) },
    onSeat(seat) { seats.push(seat) },
    onTargets(targets, hash) { scopes.push({ targets, hash }) },
  })
  t.after(() => lease.dispose())
  const panel = h.opened.at(-1).panel, { hash } = panel.last('source').project
  assert.equal(panel.last('playtestState').phase, 'waiting')
  assert.equal(scopes[0].hash, hash)
  const node = scopes[0].targets.find(item => item.node.startsWith('branch:')).node
  function row(tick, player, taken, sourceHash = hash) {
    return JSON.stringify({ tick, player, sourceHash, graph: 'select_play',
      events: [{ node, values: { taken } }] }) + '\n'
  }
  await writeFile(file.fsPath, row(0, 'blue_2', true) + row(0, 'blue_3', false))
  const tape = await until(() => panel.last('playtestTrace')?.trace)
  assert.deepEqual(tape.frames.map(frame => [frame.player, frame.events[0].node, frame.events[0].values.taken]),
    [['blue_2', node, true], ['blue_3', node, false]])
  assert.deepEqual(frames.map(row => row.hash), [hash, hash])
  assert.equal(tape.verified, true)

  const id = panel.last('playtestState').id
  lease.selectSeat('blue_2')
  assert.equal(panel.last('playtestState').player, 'blue_2')
  assert.deepEqual(seats, [])
  await panel.rpc('playtestSeat', { id, player: 'blue_3' })
  assert.deepEqual(seats, ['blue_3'])
  const hit = { sourceHash: hash, frame: tape.frames[0], step: 0 }
  assert.equal(await lease.focusHit(hit), true)
  assert.deepEqual(panel.last('playtestHit').hit, hit)
  assert.deepEqual(seats, ['blue_3', 'blue_2'])
  const savedSource = doc.text
  doc.set(doc.text.replace('6.0', '5.0'))
  assert.equal(await lease.focusHit(hit), false)
  await panel.inspect()
  assert.match(panel.last('playtestState').error, /版本不同/)
  lease.dispose()
  assert.equal(panel.last('playtestState').phase, 'stopped')

  const failed = await h.source.followPlaytestTrace(doc.uri, file, { column: 1 })
  t.after(() => failed.dispose())
  const rejected = await until(() => panel.last('playtestState')?.phase === 'error' && panel.last('playtestState'))
  assert.match(rejected.error, /源码摘要与当前文件不符/)
  assert.notEqual(rejected.id, id)
  failed.dispose()

  // F5 can finish preparing a snapshot after the user has edited the file.
  // Reopening the match's source version must reconnect the same live session.
  const recovered = await h.source.followPlaytestTrace(doc.uri, file, { column: 1, expectedHash: hash })
  t.after(() => recovered.dispose())
  assert.match(panel.last('playtestState').error, /版本不同/)
  const recoveredId = panel.last('playtestState').id
  doc.set(savedSource)
  await panel.inspect()
  assert.equal((await until(() => panel.last('playtestTrace')?.id === recoveredId && panel.last('playtestTrace'))).trace.hash, hash)
})

test('live follow reads only completed new lines, bounds its window, and stops on source edits', async t => {
  const h = host(t)
  const doc = h.document('/work/tree.xml', xml)
  const panel = await h.panel(doc)
  const { hash } = await panel.inspect()
  const file = new Uri(join(runtime, 'live.jsonl'))
  const rows = Array.from({ length: 300 }, (_, tick) => streamLine(hash, tick, { text: 'a'.repeat(1100) }))
  await writeFile(file.fsPath, `${rows.join('\n')}\n`)
  h.dialogs.push([file])
  assert.equal((await panel.rpc('followTrace', { path: '/work/ignored.jsonl' })).result, true)
  const initial = await until(() => panel.last('traceLive')?.trace)
  assert.equal(initial.frames.length, 128)
  assert.equal(initial.frames[0].tick, 172)
  assert.equal(initial.frames.at(-1).tick, 299)
  assert.equal(initial.verified, true)

  await appendFile(file.fsPath, streamLine(hash, 300, { speed: 4.5 }))
  await wait(400)
  assert.equal(panel.last('traceLive').trace.frames.at(-1).tick, 299)
  await appendFile(file.fsPath, '\n')
  const next = await until(() => {
    const trace = panel.last('traceLive')?.trace
    return trace?.frames.at(-1).tick === 300 && trace
  })
  assert.equal(next.frames.length, 128)
  assert.equal(next.frames[0].tick, 173)

  doc.set(xml.replace('speed="4.5"', 'speed="5.5"'))
  assert.equal(panel.last('traceStopped').error, undefined)
  await appendFile(file.fsPath, `${streamLine(hash, 301)}\n`)
  await wait(400)
  assert.equal(panel.last('traceLive').trace.frames.at(-1).tick, 300)
})

test('live follow rejects T2 logs and detects truncation or replacement', async t => {
  const h = host(t)
  const doc = h.document('/work/tree.xml', xml)
  const panel = await h.panel(doc)
  const { hash } = await panel.inspect()
  const file = new Uri(join(runtime, 'rotate.jsonl'))
  await writeFile(file.fsPath, '{"kind":"header","schema":"brain_teacher_v1"}\n')
  h.dialogs.push([file])
  assert.match((await panel.rpc('followTrace')).error, /Booster.*ROS 2/)
  assert.equal(panel.last('traceLive'), undefined)

  await writeFile(file.fsPath, `${streamLine(hash, 1)}\n`)
  h.dialogs.push([file])
  assert.equal((await panel.rpc('followTrace')).result, true)
  await truncate(file.fsPath, 0)
  const truncated = await until(() => panel.last('traceStopped'))
  assert.match(truncated.error, /截断或替换/)

  await writeFile(file.fsPath, `${streamLine(hash, 2)}\n`)
  h.dialogs.push([file])
  assert.equal((await panel.rpc('followTrace')).result, true)
  await rename(file.fsPath, join(runtime, 'rotate-old.jsonl'))
  await writeFile(file.fsPath, `${streamLine(hash, 3)}\n`)
  const replaced = await until(() => {
    const update = panel.last('traceStopped')
    return update !== truncated && update
  })
  assert.match(replaced.error, /截断或替换/)
  assert.equal(panel.last('traceLive').trace.frames.at(-1).tick, 2)
})

const upstream = treeFolder(process.env.T2_ROOT || '')
const t2Root = process.env.T2_ROOT

function callIn(project, graph, symbol) {
  const node = project.graphs.find(item => item.id === graph)?.nodes.find(item =>
    item.function === symbol || item.kind === symbol)
  assert.ok(node, `Missing ${graph}/${symbol}: ${JSON.stringify(project.diagnostics)}`)
  return { version: project.version, hash: project.hash, graph, node: node.id }
}

function assertDefinition(h, path, text) {
  const reveal = h.reveals.at(-1)
  assert.equal(reveal?.document.uri.fsPath, path)
  assert.match(reveal.document.getText().split(/\r?\n/)[reveal.options.selection.line], text)
}

test('workbench compiles the displayed document and rejects stale compile requests', async t => {
  const text = readFileSync(join(root, 'vscode/examples/python-source/utility.py'), 'utf8')
  const h = host(t)
  const panel = await h.panel(h.document(join(runtime, 'utility.py'), text))
  const { version, hash } = await panel.inspect()
  assert.match((await panel.rpc('compile', { version, hash: 'old' })).error, /已更新/)
  assert.match((await panel.rpc('compile', { version, hash })).result, /Python 字节码/)
  const native = await projectSource('python3', script, { mode: 'python', text, nativePolicy: true, compile: true })
  assert.match(native.compiled, /^C\+\+ 生成通过/)
  const tree = await projectSource('python3', script, { mode: 'xml', text: xml, compile: true })
  assert.match(tree.compiled, /^已校验/)
})

test('standard library insertion imports editable defaults and opens the SDK definition', async t => {
  const h = host(t, projectSource, { workspacePath: null, isTrusted: false })
  const doc = h.document(join(runtime, 'scale.py'), `import brain as br
@br.decision_graph
def scale(x: float) -> float:
    return x
`)
  const panel = await h.panel(doc)
  const { version, hash, graphs } = await panel.inspect()
  const node = graphs[0].nodes.find(n => n.kind === 'Return').id
  const edit = { graph: 'scale', node, op: 'insert', port: 'value', target: 'clamp' }
  assert.equal((await panel.rpc('patch', { version, hash, edit })).error, undefined)
  assert.match(doc.text, /from brain\.std import clamp/)
  assert.match(doc.text, /clamp\(value=x, lower=0\.0, upper=1\.0\)/)
  const updated = panel.last('source').project
  const sdk = join(runtime, 'brain/std.py')
  assert.equal(updated.hash, sha(`${doc.text}\0brain.std\0${sha(readFileSync(sdk, 'utf8'))}`))
  assert.equal((await panel.rpc('openDefinition', callIn(updated, 'scale', 'clamp'))).error, undefined)
  assertDefinition(h, sdk, /^def clamp\(/)
})

test('createGraph opens a valid decision blueprint and never replaces an existing file', async t => {
  const h = host(t, projectSource, { workspacePath: null })
  const directory = mkdtempSync(join(runtime, 'create-graph-'))
  const panel = await h.panel(h.document(join(directory, 'tree.xml'), xml), true, 3)
  assert.equal((await panel.rpc('createGraph')).result, null)
  assert.equal(h.saveDialogs[0].defaultUri.fsPath, join(directory, 'new_graph.py'))
  assert.equal(h.opened.length, 0)

  const existing = Uri.file(join(directory, 'existing.py'))
  await writeFile(existing.fsPath, '# keep this\n')
  h.dialogs.push(existing)
  assert.match((await panel.rpc('createGraph')).error, /已存在/)
  assert.equal(await readFile(existing.fsPath, 'utf8'), '# keep this\n')
  assert.equal(h.opened.length, 0)

  const created = Uri.file(join(directory, 'created.py'))
  h.dialogs.push(created)
  assert.deepEqual((await panel.rpc('createGraph')).result, { id: created.toString() })
  assert.equal(h.opened[0].column, 3)
  assert.equal(h.opened[0].view, 'brainStudio.source')
  const graph = h.opened[0].panel.last('source').project.graphs[0]
  assert.equal(graph.id, 'decide')
  assert.match(await readFile(created.fsPath, 'utf8'), /def decide\(value: float\) -> float:\n    return value/)
  assert.deepEqual((await h.opened[0].panel.rpc('viewMode')).result, { mode: 'blueprint' })
  assert.deepEqual(h.reveals, [])
})

test('createGraph carries Split to the new graph and closes only the old owned source tab', async t => {
  const h = host(t, projectSource, { workspacePath: null })
  const directory = mkdtempSync(join(runtime, 'split-create-graph-'))
  const current = h.document(join(directory, 'tree.xml'), xml)
  const unrelated = h.document(join(directory, 'settings.py'), 'debug = True\n')
  const panel = await h.panel(current, true, 3)
  await h.showText(current, 1)
  await h.showText(unrelated, 4)
  assert.deepEqual((await panel.rpc('viewMode', { mode: 'split' })).result, { mode: 'split' })
  assert.equal(h.groups.get(4).activeTab.input.uri, current.uri)
  assert.equal((await panel.rpc('createGraph')).result, null)
  assert.deepEqual((await panel.rpc('viewMode')).result, { mode: 'split' })

  const created = Uri.file(join(directory, 'new_graph.py'))
  h.dialogs.push(created)
  assert.deepEqual((await panel.rpc('createGraph')).result, { id: created.toString() })
  const [destination] = h.opened
  assert.equal(destination.column, 3)
  assert.deepEqual((await destination.panel.rpc('viewMode')).result, { mode: 'split' })
  assert.deepEqual((await panel.rpc('viewMode')).result, { mode: 'blueprint' })
  assert.deepEqual(h.groups.get(4).tabs.map(tab => tab.input.uri.toString()), [
    unrelated.uri.toString(), created.toString()
  ])
  assert.equal(h.groups.get(4).activeTab.input.uri.toString(), created.toString())
  assert.equal(h.groups.get(1).activeTab.input.uri, current.uri)
})

test('shared Python nodes support source jumps and add imports only when used by a graph', async t => {
  const dir = mkdtempSync(join(runtime, 'project-node-'))
  const graphs = join(dir, 'graph'), library = join(dir, 'node')
  await Promise.all([mkdir(graphs), mkdir(library)])
  const helpers = join(library, 'helpers.py'), unused = join(library, 'unused.py')
  const libraryText = `import brain as br

@br.node
def near(value: float, radius: float = 1.0) -> bool:
    return value < radius

@br.node
def scale(value: float) -> float:
    return value * 2.0
`
  const unusedText = `import brain as br
@br.node(label="Unused")
def other(value: int) -> int:
    return value
`
  await Promise.all([writeFile(helpers, libraryText), writeFile(unused, unusedText)])
  const text = `import brain as br

@br.node
def in_range(value: float, radius: float = 1.0) -> bool:
    return value <= radius

@br.decision_graph
def choose(value: float) -> bool:
    return in_range(value)
`
  const h = host(t, undefined, { workspacePath: dir })
  const doc = h.document(join(graphs, 'decision.py'), text)
  const panel = await h.panel(doc)
  const initial = await panel.inspect()
  const near = initial.catalog.find(node => node.id === 'near')
  assert.equal(near.binding, 'node.helpers')
  assert.equal(near.shared, true)
  assert.notEqual(near.native, true)
  assert.equal(initial.hash, sha(text))
  const selection = { version: initial.version, hash: initial.hash, definition: 'near' }
  assert.match((await panel.rpc('openDefinition', { ...selection, definition: '../unused.py' })).error, /请选择/)
  assert.match((await panel.rpc('openDefinition', { definition: 'near' })).error, /已更新/)
  assert.equal(h.reveals.length, 0)
  assert.equal((await panel.rpc('openDefinition', { ...selection, path: unused, line: 1 })).error, undefined)
  assertDefinition(h, helpers, /^def near\(/)

  await writeFile(unused, unusedText.replace('Unused', 'Refreshed'))
  await h.disk('change', unused)
  const refreshed = await until(() => {
    const current = panel.last('source').project
    return current.catalog.some(node => node.label === 'Refreshed') && current
  })
  assert.equal(refreshed.hash, initial.hash)
  assert.match((await panel.rpc('openDefinition', selection)).error, /已更新/)

  const apply = async (project, op, target, extra = {}) => {
    const { version, hash, graph, node } = callIn(project, 'choose', 'in_range')
    const reply = await panel.rpc('patch', { version, hash, edit: { graph, node, op, target, ...extra } })
    assert.equal(reply.error, undefined)
    return panel.last('source').project
  }
  const inserted = await apply(refreshed, 'insert', 'scale', { port: 'value' })
  assert.equal(doc.text, text.replace('import brain as br\n', 'import brain as br\nfrom node.helpers import scale\n')
    .replace('    return in_range(value)', '    scale_result = scale(value=value)\n    return in_range(scale_result)'))
  assert.equal(inserted.hash, sha(`${doc.text}\0node.helpers\0${libraryText}`))
  assert.equal((await panel.rpc('openDefinition', callIn(inserted, 'choose', 'scale'))).error, undefined)
  assertDefinition(h, helpers, /^def scale\(/)
  const replaced = await apply(inserted, 'replace', 'near')
  assert.match(doc.text, /^from node\.helpers import near$/m)
  assert.match(doc.text, /return near\(scale_result\)/)
  assert.notEqual(replaced.catalog.find(node => node.id === 'near').shared, true)
  assert.equal((await panel.rpc('openDefinition', callIn(replaced, 'choose', 'near'))).error, undefined)
  assertDefinition(h, helpers, /^def near\(/)
  assert.deepEqual(h.edits.map(edit => edit.uri.fsPath), [doc.uri.fsPath, doc.uri.fsPath])
  assert.equal(await readFile(helpers, 'utf8'), libraryText)
})

test('T2 Python and XML nodes jump to their shared definitions and task implementations', {
  skip: !t2Root
}, async t => {
  const h = host(t, undefined, { workspacePath: t2Root })
  const panelFor = async path => h.panel(h.document(path, await readFile(path, 'utf8')))
  const brain = join(t2Root, 'src/brain')
  const graphDir = join(brain, 'src/graph')
  const common = join(brain, 'src/node/cpp/ball_evidence_nodes.h')
  for (const [file, graph] of [['striker', 'StrikerDecide'], ['defender', 'DefenderDecide']]) {
    const panel = await panelFor(join(graphDir, `${file}.py`))
    const project = await panel.inspect()
    const selection = callIn(project, graph, 'has_ball_location')
    assert.equal((await panel.rpc('openDefinition', selection)).error, undefined)
    assertDefinition(h, common, /\bhas_ball_location\(/)
  }
  assert.equal(h.reveals[0].document, h.reveals[1].document)
  assert.deepEqual(h.reveals[0].options.selection, h.reveals[1].options.selection)

  const library = await panelFor(join(graphDir, 'striker.py'))
  const project = await library.inspect()
  for (const [definition, path, signature] of [
    ['receiver_distance', 'native/strategy/pass/receiver_scoring.h', /\bdistance\(/],
    ['striker_zone_vote_passes', 'include/brain/strategy/decision_ball_policy.h', /\bpassesEvidenceThreshold\(/]
  ]) {
    const result = await library.rpc('openDefinition', request(project, { definition }))
    assert.equal(result.error, undefined, definition)
    assertDefinition(h, join(brain, path), signature)
  }

  const striker = await panelFor(join(upstream, 'subtrees/subtree_striker_play.xml'))
  const locate = await panelFor(join(upstream, 'subtrees/subtree_locate.xml'))
  for (const [panel, graph, kind, path, signature] of [
    [striker, 'StrikerPlay', 'StrikerDecide', 'src/graph/striker.py', /^def StrikerDecide\(/],
    [striker, 'StrikerPlay', 'Chase4', 'native/behavior/chase_adapter.cpp', /\bChase4::tick\(/],
    [striker, 'StrikerPlay', 'CrossingBallIntercept', 'include/brain/behavior/crossing_adapter.h', /class CrossingBallIntercept\b/],
    [locate, 'Locate', 'SelfLocate2GP', 'native/behavior/landmark_adapter.cpp', /add\("SelfLocate2GP"/]
  ]) {
    const selection = callIn(await panel.inspect(), graph, kind)
    assert.equal((await panel.rpc('openDefinition', selection)).error, undefined, `${graph}/${kind}`)
    assertDefinition(h, join(brain, path), signature)
  }
  assert.equal(h.opened.length, 0)
  assert.equal(h.edits.length, 0)
})

test('T2 refuses to start or verify a native policy session with an unsaved node header', {
  skip: !t2Root
}, async () => {
  const header = join(t2Root, 'src/brain/src/node/cpp/striker_nodes.h')
  const document = { uri: Uri.file(header), isClosed: false, isDirty: false }
  const session = () => policySession({ textDocuments: [document] }, t2Root, 'a'.repeat(64))
  const clean = await session()
  document.isDirty = true
  await assert.rejects(session(), /尚未保存.*striker_nodes\.h/)
  await assert.rejects(clean.verify(), /尚未保存.*striker_nodes\.h/)
  document.isDirty = false
  await clean.verify()
})

test('T2 game.xml opens the included StrikerPlay tree in the same column', {
  skip: !process.env.T2_ROOT
}, async t => {
  const h = host(t, undefined, { workspacePath: upstream })
  const file = join(upstream, 'game.xml')
  const source = await h.panel(h.document(file, await readFile(file, 'utf8')), true, 2)
  const highlighted = []
  h.editors.push({ document: source.doc, viewColumn: 1, revealRange() {},
    setDecorations(_, ranges) { highlighted.push(ranges) } })
  const current = await source.inspect()
  const graph = current.graphs.find(tree => tree.id === 'MainTree')
  const node = graph.nodes.find(item => item.externalRef === 'StrikerPlay')
  await source.rpc('locate', { ...request(current), graph: graph.id, node: node.id })
  assert.deepEqual(highlighted.at(-1), [{ line: node.line - 1 }])
  assert.equal(h.opened.length, 0)
  const result = await source.rpc('openSubtree', { ...request(current), graph: graph.id, node: node.id, path: '/tmp/ignored.xml' })
  assert.equal(result.error, undefined)
  const [target] = h.opened
  assert.equal(target.file.fsPath, join(upstream, 'subtrees/subtree_striker_play.xml'))
  assert.equal(target.view, 'brainStudio.source')
  assert.equal(target.column, 2)
  assert.equal(target.panel.last('sourceGraph').graph, 'StrikerPlay')
  assert.equal(h.reveals[0].document.fsPath, target.file.fsPath)
  assert.deepEqual(h.reveals[0].options, { viewColumn: 1, preserveFocus: true, preview: false })
  assert.equal(h.edits.length, 0)
})

test('subtree navigation opens new editors through the workspace path alias', async t => {
  const physical = join(runtime, 'physical-workspace'), workspacePath = join(runtime, 'workspace-alias')
  await mkdir(join(physical, 'trees', 'subtrees'), { recursive: true })
  await symlink(physical, workspacePath, 'junction')
  await writeFile(join(physical, 'trees', 'subtrees', 'child.xml'), '<BehaviorTree ID="Child"><Script/></BehaviorTree>')
  const h = host(t, undefined, { workspacePath })
  const doc = h.document(join(workspacePath, 'trees', 'main.xml'),
    '<root><include path="subtrees/child.xml"/><BehaviorTree ID="Main"><SubTree ID="Child"/></BehaviorTree></root>')
  const panel = await h.panel(doc, true, 2)
  h.editors.push({ document: doc, viewColumn: 1, revealRange() {}, setDecorations() {} })

  const result = await panel.rpc('openSubtree', { ...request(await panel.inspect()), graph: 'Main', node: '0' })
  assert.equal(result.error, undefined)
  const child = join(workspacePath, 'trees', 'subtrees', 'child.xml')
  assert.equal(h.opened[0].file.fsPath, child)
  assert.equal(h.opened[0].panel.last('sourceGraph').graph, 'Child')
  assert.equal(h.reveals[0].document.fsPath, child)
})

test('subtree navigation indexes unsaved alias buffers and never opens a second copy', async t => {
  const dir = join(runtime, 'alias-project')
  await mkdir(dir)
  const main = join(dir, 'main.xml'), target = join(dir, 'child.xml'), alias = join(dir, 'alias.xml')
  await writeFile(target, '<BehaviorTree ID="Old"><A/></BehaviorTree>')
  await symlink(target, alias)
  const h = host(t)
  const text = name => `<root><include path="alias.xml"/><BehaviorTree ID="Main"><SubTree ID="${name}"/></BehaviorTree></root>`
  const child = h.document(alias, await readFile(alias, 'utf8'))
  child.set('<BehaviorTree ID="Edited"><B/></BehaviorTree>')
  const parent = h.document(main, text('Old'))
  const panel = await h.panel(parent)
  const navigate = async () => panel.rpc('openSubtree', { ...request(await panel.inspect()), graph: 'Main', node: '0' })
  assert.match((await navigate()).error, /找不到子树/)
  parent.set(text('Edited'))
  assert.equal((await navigate()).error, undefined)
  assert.equal(h.opened[0].panel.doc, child)
  h.document(target, await readFile(target, 'utf8'))
  assert.match((await navigate()).error, /多个路径/)
  assert.equal(h.opened.length, 1)
  const sub = join(dir, 'different-base')
  await mkdir(sub)
  const other = join(sub, 'child.xml')
  await symlink(target, other)
  for (const links of [['child.xml', 'different-base/child.xml'], ['different-base/child.xml', 'child.xml']]) {
    const fresh = host(t)
    const mainText = text('Old').replace('<include path="alias.xml"/>', links.map(file => `<include path="${file}"/>`).join(''))
    const view = await fresh.panel(fresh.document(main, mainText))
    const result = await view.rpc('openSubtree', { ...request(await view.inspect()), graph: 'Main', node: '0' })
    assert.match(result.error, /跨目录别名/)
  }
  const otherHost = host(t)
  otherHost.document(other, child.getText())
  const source = await otherHost.panel(otherHost.document(main, text('Edited')))
  const reply = await source.rpc('openSubtree', { ...request(await source.inspect()), graph: 'Main', node: '0' })
  assert.match(reply.error, /跨目录别名/)
  assert.equal(otherHost.opened.length, 0)
})

test('subtree navigation ignores missing siblings but rejects ambiguous, escaping and stale targets', async t => {
  const dir = join(runtime, 'tree-project'), sourcePath = join(dir, 'main.xml')
  await mkdir(dir)
  const target = '<root><BehaviorTree ID="Other"><Script/></BehaviorTree><BehaviorTree ID="Choice"><Script/></BehaviorTree></root>'
  const source = paths => `<root>${paths.map(path => `<include path="${path}"/>`).join('')}
    <BehaviorTree ID="Main"><SubTree ID="Choice"/></BehaviorTree></root>`
  await writeFile(join(dir, 'good.xml'), target)
  await writeFile(join(dir, 'duplicate.xml'), target)
  await writeFile(join(dir, 'unrelated.xml'), '<BehaviorTree ID="Other"><Script/></BehaviorTree>')
  const outside = join(runtime, 'outside.xml')
  await writeFile(outside, target)
  await symlink(outside, join(dir, 'escape.xml'))

  const h = host(t)
  const doc = h.document(sourcePath, source(['missing.xml', './good.xml']))
  const panel = await h.panel(doc, true, 2)
  const tag = state => ({ version: state.version, hash: state.hash, graph: 'Main', node: '0' })
  const original = tag(await panel.inspect())
  assert.equal((await panel.rpc('openSubtree', original)).error, undefined)
  assert.equal(h.opened[0].panel.last('sourceGraph').graph, 'Choice')
  assert.equal(h.opened[0].panel.last('source').project.entry, 'Other')
  for (const [paths, error] of [
    [['unrelated.xml'], /找不到子树/],
    [['good.xml', 'duplicate.xml'], /多个/],
    [['escape.xml'], /源码目录之外/],
    [['../outside.xml'], /相对 XML/],
    [[outside], /相对 XML/],
    [['unrelated.txt'], /相对 XML/]
  ]) {
    doc.set(source(paths))
    assert.match((await panel.rpc('openSubtree', tag(await panel.inspect()))).error, error)
  }
  assert.match((await panel.rpc('openSubtree', original)).error, /已更新/)
  assert.equal(h.opened.length, 1)

  const restricted = host(t, undefined, { isTrusted: false })
  const other = await restricted.panel(restricted.document(sourcePath, source(['good.xml'])))
  assert.match((await other.rpc('openSubtree', tag(await other.inspect()))).error, /受信任/)
})

test('match policies validate AOT edits before writing and key native sessions by all graph sources', async t => {
  const dir = mkdtempSync(join(runtime, 'match-graph-'))
  const folder = join(dir, 'src/brain/src/strategy/pass')
  await mkdir(folder, { recursive: true })
  await mkdir(join(dir, 'src/brain/cmake'), { recursive: true })
  await writeFile(join(dir, 'src/brain/cmake/policy_graphs.cmake'), 'wired')
  const text = `import brain as br
@br.decision_graph
def decide(samples: int = 3) -> int:
    return samples
`
  const stub = `# Generated by brain.cpp v1
import brain as br
@br.node
def score(samples: int) -> int: ...
`
  const receiver = `import brain as br
from receiver_nodes import score

@br.decision_graph
def receive(samples: int = 3) -> int:
    return score(samples)
`
  await writeFile(join(folder, 'striker.py'), text)
  await writeFile(join(folder, 'receiver.py'), receiver)
  await writeFile(join(folder, 'receiver_nodes.pyi'), stub)
  await writeFile(join(folder, 'unrelated_nodes.pyi'), 'invalid Python')
  const h = host(t, undefined, { workspacePath: dir })
  const doc = h.document(join(folder, 'striker.py'), text)
  const panel = await h.panel(doc)
  const current = await panel.inspect()
  const change = value => panel.rpc('patch', request(current, {
    edit: { op: 'default', node: 'decide', param: 'samples', value }
  }))
  assert.match((await change(2147483648)).error, /未写入.*int32/)
  assert.equal(doc.getText(), text)
  assert.equal((await change(4)).error, undefined)
  assert.equal(doc.getText(), text.replace('= 3', '= 4'))

  const receiverDoc = h.document(join(folder, 'receiver.py'), receiver)
  const receiverPanel = await h.panel(receiverDoc)
  assert.deepEqual((await receiverPanel.inspect()).diagnostics, [])
  receiverDoc.set(receiver.replace('from receiver_nodes', 'from unrelated_nodes'))
  await receiverPanel.rpc('inspect')
  assert.match(receiverPanel.last('sourceError').error, /只能使用.*receiver_nodes/)

  const session = () => policySession({ textDocuments: [] }, dir, 'a'.repeat(64))
  for (const file of ['receiver.py', 'receiver_nodes.pyi']) {
    const before = await session()
    await appendFile(join(folder, file), '# changed')
    assert.notEqual((await session()).hash, before.hash)
    await assert.rejects(before.verify(), /重新构建/)
  }
  const beforeUnrelated = await session()
  await appendFile(join(folder, 'unrelated_nodes.pyi'), 'not part of receiver')
  await beforeUnrelated.verify()
  const source = join(folder, 'receiver.py')
  const beforeRemoval = await session()
  await unlink(source)
  await assert.rejects(beforeRemoval.verify(), /重新构建/)
  await symlink(join(folder, 'striker.py'), source)
  await assert.rejects(session(), /符号链接/)
  await unlink(source)
  await writeFile(source, ' '.repeat(2_000_001))
  await assert.rejects(session(), /大小限制/)
})

test('XML links open the exact registered Python graph using the tag and current workspace', async t => {
  const dir = mkdtempSync(join(runtime, 'graph-link-'))
  const registry = join(dir, '.brain-studio/graphs.json'), xmlFile = join(dir, 'tree.xml')
  await mkdir(join(dir, '.brain-studio'))
  const xml = '<BehaviorTree ID="Play"><Sequence><Shoot name="Choose" ID="Display"/><Aim/><OnlyDisplay name="Shoot"/></Sequence></BehaviorTree>'
  const python = `import brain as br

@br.decision_graph
def aim(x: float) -> float:
    return x

@br.decision_graph
def shoot(x: float) -> float:
    return x
`
  await writeFile(xmlFile, xml)
  await writeFile(join(dir, 'shots.py'), python)
  const manifest = (source = 'shots.py', graph = 'shoot') => JSON.stringify({
    version: 1, bindings: { Shoot: { source, graph }, Aim: { source: 'shots.py', graph: 'aim' } }
  })
  await writeFile(registry, manifest())
  const h = host(t, undefined, { workspacePath: dir })
  const doc = h.document(xmlFile, xml), panel = await h.panel(doc, true, 2)
  let current = await panel.inspect()
  const open = (node, overrides) => panel.rpc('openPythonGraph', {
    version: current.version, hash: current.hash, linksVersion: current.graphLinksVersion, graph: 'Play', node, ...overrides
  })
  assert.deepEqual(current.graphs[0].nodes.map(node => node.pythonGraph), [undefined, 'shoot', 'aim', undefined])
  assert.match((await open('0.2', { source: 'shots.py' })).error, /请选择/)
  assert.match((await open('0.0', { hash: 'forged' })).error, /已更新/)
  assert.equal((await open('0.0', { source: '/tmp/external.py', targetGraph: 'aim' })).error, undefined)
  assert.equal(h.opened[0].file.fsPath, join(dir, 'shots.py'))
  assert.equal(h.opened[0].panel.last('source').project.entry, 'aim')
  assert.equal(h.opened[0].panel.last('sourceGraph').graph, 'shoot')
  assert.equal((await open('0.1')).error, undefined)
  assert.equal(h.opened[1].panel, h.opened[0].panel)
  assert.equal(h.opened[1].panel.last('sourceGraph').graph, 'aim')
  for (const value of ['Choose', 'Renamed']) {
    assert.equal((await panel.rpc('patch', request(current, {
      edit: { op: 'param', graph: 'Play', node: '0.0', param: 'name', value }
    }))).error, undefined)
    current = panel.last('source').project
    assert.equal(current.graphs[0].nodes[1].pythonGraph, 'shoot')
  }
  assert.equal((await open('0.0')).error, undefined)

  await writeFile(registry, manifest('shots.py', 'not_present'))
  assert.match((await open('0.0')).error, /绑定已更新/)
  await h.disk('change', registry)
  current = await until(() => {
    const next = panel.last('source').project
    return next.graphs[0].nodes[1].pythonGraph === 'not_present' && next
  })
  assert.match((await open('0.0')).error, /找不到 Python 蓝图 not_present/)
  const outside = join(runtime, 'not-in-project.py')
  await writeFile(outside, python)
  await symlink(outside, join(dir, 'escape.py'))
  await writeFile(registry, manifest('escape.py'))
  current = await panel.inspect()
  assert.match((await open('0.0')).error, /当前工作区内.*符号链接/)
  for (const path of ['../not-in-project.py', '/tmp/shots.py', 'C:\\shots.py']) {
    await writeFile(registry, manifest(path))
    current = await panel.inspect()
    assert.match(current.diagnostics.at(-1), /工作区相对/)
    assert.match((await open('0.0')).error, /请选择/)
  }
  assert.equal(h.opened.length, 3)

  await writeFile(registry, manifest())
  const restricted = host(t, undefined, { workspacePath: dir, isTrusted: false })
  const other = await restricted.panel(restricted.document(xmlFile, xml))
  assert.equal((await other.inspect()).graphs[0].nodes[1].pythonGraph, undefined)
  await restricted.grantTrust()
  await until(() => other.last('source').project.graphs[0].nodes[1].pythonGraph === 'shoot')
})

test('minimal replacements preserve adjacent UTF-16 and CRLF boundaries', () => {
  for (const [before, after] of [['a\r\nb', 'a\rX\nb'], ['a😀b', 'a😅b'], ['a\r\nb', 'a\nb']]) {
    const { start, end, text } = replacement(before, after)
    assert.equal(before.slice(0, start) + text + before.slice(end), after)
    for (const at of [start, end])
      assert.doesNotMatch(before.slice(Math.max(0, at - 1), at + 1), /\r\n|[\uD800-\uDBFF][\uDC00-\uDFFF]/)
  }
})
