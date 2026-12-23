import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { readManifest } from '../cli/project.cjs'
import { readySession, registerPlaytests } from '../vscode/playtest.cjs'

const marker = `version: 1
name: Test Team
playtest:
  blueprint: strategy.py
  build: build.py
`
const hash = 'f'.repeat(64)

test('Playtest manifest paths are relative and legacy team projects remain valid', () => {
  assert.deepEqual(readManifest(marker).playtest, { blueprint: 'strategy.py', build: 'build.py' })
  assert.equal(readManifest('version: 1\nname: Ordinary project\n').playtest, undefined)
  assert.throws(() => readManifest(marker.replace('strategy.py', '../strategy.py')), /relative/)
  assert.throws(() => readManifest(marker.replace('build.py', 'build.sh')), /build script/)
})

test('ready message accepts only local, isolated resources', () => {
  const root = join(tmpdir(), 'playtests')
  const session = join(root, 'playtest-fixture')
  const payload = {
    sessionDir: session, matchDir: join(session, 'match'), logPath: join(session, 'arena.log'),
    browserUrl: 'http://127.0.0.1:23456/watch', port: 23456,
  }
  assert.equal(readySession(payload, root).id, session)
  assert.throws(() => readySession({ ...payload, browserUrl: 'http://example.com:23456/watch' }, root), /本机/)
  assert.throws(() => readySession({ ...payload, logPath: join(root, 'foreign.log') }, root), /之外/)
  assert.throws(() => readySession({ ...payload, browserUrl: 'http://127.0.0.1:23456/watch#token' }, root), /凭据/)
})

async function waitFor(check) {
  for (let index = 0; index < 160; index++) {
    const result = check()
    if (result) return result
    await sleep(25)
  }
  throw Error('Playtest fixture did not reach the expected state')
}

test('Play auto-opens, Debug docks beside its source, and restart and stop wait for Arena cleanup',
  { timeout: 15000, skip: process.platform === 'win32' }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'studio-playtest-')))
    t.after(() => rm(root, { recursive: true, force: true }))
    const project = join(root, 'nested', 'team')
    const arena = join(root, 'arena')
    const storage = join(root, 'storage')
    const install = join(root, 'extension')
    await Promise.all([project, join(arena, 'scripts'), join(install, 'out', 'brain')].map(path => mkdir(path, { recursive: true })))
    const launcher = `
import json, os, socket, sys, tempfile
from pathlib import Path
from signal import SIGTERM, signal
from threading import Event
args = sys.argv[1:]
session = Path(tempfile.mkdtemp(prefix="playtest-", dir=args[args.index("--session-root")+1]))
stop = Event()
signal(SIGTERM, lambda *_: stop.set())
sock = socket.socket()
sock.bind(("127.0.0.1", 0))
port = sock.getsockname()[1]
paths = dict(sessionDir=str(session), matchDir=str(session/"match"), logPath=str(session/"arena.log"))
debug = "--debug" in args
if debug: paths.update(tracePath=str(session/"trace.jsonl"), controlToken="test_token", clockUrl=f"http://127.0.0.1:{port}/api/playtest/clock")
print(json.dumps(dict(event="ready", browserUrl=f"http://127.0.0.1:{port}/watch", port=port, **paths)), flush=True)
stop.wait()
sock.close()
(session/"stopped").write_text(str(os.getpid()))
`
    const builder = `
import json, sys
from pathlib import Path
args = sys.argv[1:]
session = Path(args[args.index("--session-root")+1])
(session/"match.json").write_text(json.dumps(dict(schema="efc_playtest_v1", source=str(Path("strategy.py").resolve()), sourceHash="${hash}")))
`
    await Promise.all([
      writeFile(join(project, 'efc.yaml'), marker),
      writeFile(join(project, 'strategy.py'), ''),
      writeFile(join(project, 'build.py'), builder),
      writeFile(join(arena, 'scripts', 'playtest.py'), launcher),
      writeFile(join(install, 'out', 'brain', '__init__.py'), ''),
    ])

    const calls = new Map(), state = new Map(), opened = [], embedded = [], followed = [], disposed = [], reports = [], lines = []
    const file = fsPath => ({ scheme: 'file', fsPath })
    const off = () => ({ dispose() {} })
    const watcher = { onDidChange: off, onDidCreate: off, onDidDelete: off, dispose() {} }
    const folder = { uri: file(root) }
    let editorChanged, presentation, blueprintGate
    const vscode = {
      Uri: { file, parse: url => new URL(url) },
      env: { openExternal: async url => { opened.push(url); return true } },
      StatusBarAlignment: { Left: 1 },
      workspace: {
        isTrusted: true, workspaceFolders: [folder], findFiles: async () => [file(join(project, 'efc.yaml'))],
        getConfiguration: () => ({ get: key => key === 'playtestArenaRoot' ? arena : key === 'playtestView' ? presentation : undefined }),
        createFileSystemWatcher: () => watcher, onDidGrantWorkspaceTrust: off, onDidChangeWorkspaceFolders: off,
      },
      window: {
        createOutputChannel: () => ({ appendLine: line => lines.push(line), show() {} }),
        createStatusBarItem: () => ({ show() {}, hide() {} }),
        onDidChangeActiveTextEditor: listener => { editorChanged = listener; return off() },
        tabGroups: { onDidChangeTabs: off, onDidChangeTabGroups: off },
        showErrorMessage: async error => { reports.push(error) },
      },
      commands: {
        executeCommand: async (_, key, value) => state.set(key, value),
        registerCommand: (id, action) => { calls.set(id, action); return off() },
      },
    }
    const context = {
      asAbsolutePath: path => join(install, path), extensionUri: file(install),
      globalStorageUri: file(storage), subscriptions: [],
    }
    const controller = registerPlaytests(vscode, context, {
      view: {
        show: (session, options) => embedded.push({ session, options }),
        end() {},
        dispose() {},
      },
      browserUrl: session => {
        const url = new URL(session.browserUrl)
        if (session.controlToken) url.hash = session.controlToken
        return url.href
      },
      followTrace: async (source, trace, options) => {
        followed.push({ source, trace, options })
        if (blueprintGate) await blueprintGate
        return { dispose: () => disposed.push(trace.fsPath) }
      },
    })
    t.after(() => controller.shutdown())
    const command = name => calls.get(`brainStudio.playtest.${name}`)()
    await waitFor(() => state.get('brainStudio.playtestAvailable'))
    vscode.window.activeTextEditor = { document: { uri: file(join(root, 'other.py')) } }
    editorChanged()
    assert.equal(state.get('brainStudio.playtestKeyboard'), false)
    vscode.window.activeTextEditor = { document: { uri: { scheme: 'untitled', fsPath: 'Untitled-1' } } }
    editorChanged()
    assert.equal(state.get('brainStudio.playtestKeyboard'), false)
    vscode.window.activeTextEditor = undefined
    editorChanged()
    assert.equal(state.get('brainStudio.playtestKeyboard'), true)
    vscode.window.tabGroups.activeTabGroup = { activeTab: { input: { viewType: 'unrelated-webview' } } }
    editorChanged()
    assert.equal(state.get('brainStudio.playtestKeyboard'), false)
    vscode.window.tabGroups.activeTabGroup = { activeTab: { input: { uri: file(join(project, 'strategy.py')) } } }
    editorChanged()
    assert.equal(state.get('brainStudio.playtestKeyboard'), true)
    vscode.window.tabGroups.activeTabGroup = undefined
    vscode.window.activeTextEditor = { document: { uri: file(join(project, 'strategy.py')) } }
    editorChanged()
    assert.equal(state.get('brainStudio.playtestKeyboard'), true)
    await command('play')
    const first = await waitFor(() => controller.getSession()?.ready)
    assert.equal(opened.length, 1)
    assert.equal(opened[0].hash, '')
    assert.equal(followed.length, 0)
    await command('stop')
    await access(join(first.sessionDir, 'stopped'))
    assert.equal(controller.getSession(), undefined)

    await command('debug')
    const second = await waitFor(() => controller.getSession()?.ready)
    await waitFor(() => followed[0])
    assert.equal(opened.length, 2)
    assert.equal(opened[1].hash, '#test_token')
    assert.equal(followed[0].options.expectedHash, hash)
    assert.equal(followed[0].trace.fsPath, second.tracePath)
    await command('restart')
    await access(join(second.sessionDir, 'stopped'))
    const third = await waitFor(() => controller.getSession()?.ready)
    await waitFor(() => followed[1])
    assert.notEqual(third.sessionDir, second.sessionDir)
    assert.deepEqual(disposed, [second.tracePath])
    await command('stop')
    await access(join(third.sessionDir, 'stopped'))
    assert.deepEqual(disposed, [second.tracePath, third.tracePath])
    assert.equal(state.get('brainStudio.playtestActive'), false)
    assert.equal(controller.getLastMatchDir(), third.matchDir)

    presentation = 'embedded'
    vscode.window.activeTextEditor = undefined
    editorChanged()
    let blueprintOpened
    blueprintGate = new Promise(resolve => { blueprintOpened = resolve })
    await command('debug')
    const fourth = await waitFor(() => controller.getSession()?.ready)
    await waitFor(() => followed[2])
    assert.equal(embedded.length, 0)
    blueprintOpened()
    assert.equal((await waitFor(() => embedded[0])).session.id, fourth.id)
    assert.equal(embedded[0].options.preserveFocus, true)
    assert.equal(opened.length, 3)
    await command('stop')

    blueprintGate = new Promise(resolve => { blueprintOpened = resolve })
    await command('debug')
    const fifth = await waitFor(() => controller.getSession()?.ready)
    await waitFor(() => followed[3])
    await command('stop')
    blueprintOpened()
    await waitFor(() => disposed.includes(fifth.tracePath))
    assert.equal(embedded.length, 1)
    assert.equal(lines.some(line => line.includes('test_token')), false)
    assert.deepEqual(reports, [])
  })
