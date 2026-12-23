// Run a packaged-source equivalent of EFC Studio in a throwaway VS Code profile.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const arena = resolve(process.env.PLAYTEST_ARENA || join(root, 'arena'))
const python = resolve(process.env.PLAYTEST_PYTHON || join(arena, '.venv/bin/python'))
const studio = resolve(process.env.PLAYTEST_STUDIO || join(root, 'studio'))
const exe = process.env.PLAYTEST_CODE || '/Applications/Visual Studio Code.app/Contents/MacOS/Code'
const viewMode = process.env.PLAYTEST_VIEW || 'embedded'
assert.ok(['embedded', 'external'].includes(viewMode))
const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
const output = resolve(process.env.PLAYTEST_RESULTS || join(root, 'playtest-checks/output/playwright', timestamp))
const tmp = mkdtempSync(join(realpathSync(tmpdir()), 'efc-playtest-'))
const projects = join(tmp, 'workspaces')
const projectName = 'Playtest Starter'
const project = join(projects, projectName)
const extension = join(tmp, 'studio')
const starterAssetRoot = join(extension, 'templates/starter-team')
const user = join(tmp, 'vscode-user')
const strategy = 'efc_starter_team/strategy.py'
const studioSession = join(user, 'User/globalStorage/zgdllt.brain-studio/playtest')
const copyExcludes = new Set(['.git', '.DS_Store', '.pytest_cache', '__pycache__', 'node_modules',
  '.venv', 'build', 'dist', 'out', 'test-results'])
const evidence = {}
let code, host, page, frame, chrome
let phase = 'Preparing isolated workspace'
let hostLog = ''
let failed = false

function note(value) {
  phase = value
  console.log(value)
}

async function until(label, check, ms = 15_000) {
  const end = Date.now() + ms
  do {
    const value = await check()
    if (value) return value
    await delay(100)
  } while (Date.now() < end)
  throw new Error(`Timed out waiting for ${label}`)
}

function copy(source, target) {
  cpSync(source, target, {
    recursive: true,
    filter: path => !copyExcludes.has(basename(path)) && !path.endsWith('.egg-info')
  })
}

const text = file => readFileSync(file, 'utf8')
const hash = value => createHash('sha256').update(value).digest('hex')
const json = file => JSON.parse(text(file))
const files = directory => existsSync(directory) ? readdirSync(directory, { recursive: true }).map(file => join(directory, file)) : []
const shot = frame => frame.locator('.react-flow__node').filter({ has: frame.locator('[title^="open_limit ="]') }).first()
const screenshot = (name, target = page) => target.screenshot({ path: join(output, `${name}.png`) })
const quick = () => page.locator('.quick-input-widget input:visible').first()
const notifications = () => page.locator('.notifications-toasts').innerText({ timeout: 500 }).catch(() => '')

function stage() {
  mkdirSync(output, { recursive: true })
  mkdirSync(extension, { recursive: true })
  mkdirSync(join(user, 'User'), { recursive: true })
  mkdirSync(projects)
  for (const folder of ['vscode', 'web', 'docs', 'jobs', 'lab', 'trainers', 'brain', 'adapters', 'cli', 'templates']) {
    copy(join(studio, folder), join(extension, folder))
  }
  for (const name of ['package.json', 'tsconfig.json']) {
    copy(join(studio, name), join(extension, name))
  }
  symlinkSync(join(studio, 'node_modules'), join(extension, 'node_modules'))
  symlinkSync(arena, join(tmp, 'arena'))
  const env = { ...process.env }
  delete env.VSCODE_IPC_HOOK_CLI
  delete env.ELECTRON_RUN_AS_NODE
  // Use the checked-in SDK for this source checkout while retaining Arena's installed physics stack.
  env.PYTHONPATH = [studio, env.PYTHONPATH].filter(Boolean).join(':')
  env.PYTHONDONTWRITEBYTECODE = '1'
  writeFileSync(join(user, 'User/settings.json'), JSON.stringify({
    'telemetry.telemetryLevel': 'off',
    'workbench.startupEditor': 'none',
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'window.restoreWindows': 'none',
    'window.dialogStyle': 'custom',
    'update.mode': 'none',
    'extensions.autoUpdate': false,
    'files.simpleDialog.enable': true,
    'files.autoSave': 'off',
    'brainStudio.sourcePython': python,
    'brainStudio.playtestPython': python,
    'brainStudio.playtestArenaRoot': arena,
    'brainStudio.playtestView': viewMode,
  }))
  execFileSync('npm', ['run', 'build:ide'], { cwd: extension, env, stdio: 'inherit' })
  return env
}

async function launch(env) {
  code = spawn(exe, [
    `--user-data-dir=${user}`, `--extensions-dir=${join(tmp, 'extensions')}`,
    `--extensionDevelopmentPath=${join(extension, 'vscode')}`,
    '--disable-workspace-trust', '--disable-updates', '--skip-welcome', '--skip-release-notes',
    '--remote-debugging-port=0', '--new-window'
  ], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  code.on('error', error => { hostLog += error.message })
  for (const pipe of [code.stdout, code.stderr]) pipe.on('data', chunk => {
    hostLog = (hostLog + chunk).slice(-15_000)
  })
  const ws = await until('VS Code renderer endpoint', () => {
    if (code.exitCode !== null) throw Error(`VS Code exited: ${hostLog}`)
    return /DevTools listening on (ws:\/\/\S+)/.exec(hostLog)?.[1]
  }, 20_000)
  host = await chromium.connectOverCDP(ws)
  page = await until('VS Code workbench', () => host.contexts()[0].pages().find(p => p.url().includes('workbench')))
  page.setDefaultTimeout(10_000)
  await page.addInitScript(trackWebGL)
  await page.setViewportSize({ width: 1540, height: 1000 })
  await page.locator('.monaco-workbench').waitFor()
}

async function createTeam() {
  note('Creating Starter Team from the real VS Code new-project wizard')
  await page.locator('.activitybar [aria-label^="EFC Studio"]').first().click()
  await page.getByRole('button', { name: '新建项目', exact: true }).click()
  await page.locator('.quick-input-list .monaco-list-row').filter({ hasText: 'Starter Team · 射门试玩' }).click()
  await quick().fill(projectName)
  await quick().press('Enter')
  await page.getByText('EFC Studio · 新建项目 (3/3) · 选择父文件夹', { exact: true }).waitFor()
  await quick().fill(projects + sep)
  await quick().press('Enter')
  const marker = join(project, '.efc-studio.json')
  await until('Starter Team template materialized', () => existsSync(marker))
  assert.equal(json(marker).template, 'starter-team')
  assert.equal(hash(text(join(project, strategy))), hash(text(join(starterAssetRoot, strategy))))
  await waitForBlueprint(strategy, 'select_play')
  evidence.template = { id: json(marker).template, openedBlueprint: strategy }
  await screenshot('00-new-starter-team')
}

async function waitForBlueprint(source, graph) {
  frame = await until(`blueprint ${basename(source)}`, async () => {
    for (const f of page.frames()) {
      const panel = f.locator('.studio.source')
      if (!await panel.isVisible().catch(() => false)) continue
      const fault = await panel.locator('.source-error').textContent({ timeout: 100 }).catch(() => '')
      if (fault) throw Error(fault)
      if (await panel.locator('.source-file').textContent({ timeout: 200 }).catch(() => '') === basename(source)) return f
    }
  })
  if (graph) {
    const picker = frame.getByLabel('蓝图', { exact: true })
    const value = await until(`graph ${graph}`, () => picker.locator('option').evaluateAll(
      (options, wanted) => options.find(o => o.value === wanted || o.value.endsWith(`:${wanted}`))?.value, graph
    ))
    await picker.selectOption(value)
  }
}

async function editParameter() {
  const source = join(project, strategy)
  const before = text(source)
  await frame.getByTitle('定位射门距离参数', { exact: true }).click()
  const knob = frame.getByLabel('open_limit', { exact: true })
  const previous = Number(await knob.inputValue())
  assert.equal(previous, 6)
  const next = Number(process.env.PLAYTEST_SHOT_LIMIT || '20')
  assert.notEqual(next, previous)
  await knob.fill(String(next))
  await knob.press('Enter')
  const save = frame.getByTitle('保存源码', { exact: true }).first()
  await save.click()
  await until('updated keyword argument saved to Python', () =>
    new RegExp(`\\bopen_limit\\s*=\\s*${String(next).replace('.', '\\.')}(?:\\.0)?\\s*[,)]`).test(text(source)))
  const after = text(source)
  assert.notEqual(after, before)
  evidence.shotParameter = { from: previous, to: next, beforeSha256: hash(before), afterSha256: hash(after) }
  await screenshot('01-saved-shot-parameter')
}

function findSessions() {
  return files(studioSession).filter(path => basename(path) === 'session.json' || basename(path) === 'ready.json')
    .flatMap(path => {
      try {
        const data = json(path)
        return data.browserUrl ? [{ ...data, record: path }] : []
      } catch {
        return []
      }
    })
}

function publicSession(session) {
  const url = new URL(session.browserUrl)
  return { sessionDir: session.sessionDir, origin: url.origin, pathname: url.pathname, pid: session.pid }
}

async function playtest() {
  note('Editing and saving the shot parameter in the Studio blueprint')
  await editParameter()
  note('Starting an actual Playtest Debug with F5')
  await page.bringToFront()
  await page.keyboard.press('F5')
  const first = await waitForSession()
  evidence.firstSession = publicSession(first)
  await verifyHighlight()
  await verifyRuntimeSource(first)
  if (viewMode === 'embedded') await verifyEmbedded(first)
  else await verifyExternal(first)

  note('Restarting the match with the VS Code shortcut')
  await focusBlueprint()
  await page.keyboard.press('Control+Shift+F5')
  const second = await waitForSession([first.record])
  evidence.secondSession = publicSession(second)
  assert.notEqual(second.sessionDir, first.sessionDir)
  await until('old Arena listener closed', async () => !await serving(first))
  await until('replacement Arena listener running', () => serving(second))

  note('Stopping the replacement match with Shift+F5')
  await focusBlueprint()
  await page.keyboard.press('Shift+F5')
  await until('replacement Arena listener closed', async () => !await serving(second))
  await waitForIdle()
  evidence.lifecycle = { firstStoppedOnRestart: true, secondStoppedOnShiftF5: true }
  await screenshot('04-stopped')

  if (viewMode === 'embedded') {
    note('Checking Ctrl+F5 starts an untraced Play session')
    await focusBlueprint()
    await page.keyboard.press('Control+F5')
    const third = await waitForSession([first.record, second.record])
    assert.equal(third.tracePath, undefined)
    assert.ok(!existsSync(join(third.sessionDir, 'trace.jsonl')))
    await until('untraced Play listener running', () => serving(third))
    await focusBlueprint()
    await page.keyboard.press('Shift+F5')
    await until('untraced Play listener closed', async () => !await serving(third))
    await waitForIdle()
    evidence.plainPlay = { startedByControlF5: true, emittedTrace: false, stopped: true }
  }
}

async function waitForIdle() {
  await page.locator('.part.statusbar').getByText('本地比赛', { exact: true }).first().waitFor({ timeout: 15_000 })
}

async function focusBlueprint() {
  await page.bringToFront()
  await page.locator('.tabs-container .tab')
    .filter({ has: page.getByText('strategy.py', { exact: true }) }).first().click()
}

async function waitForSession(previous = []) {
  return until(previous.length ? 'new Arena session' : 'first Arena session', async () => {
    const ready = findSessions().find(session => !previous.includes(session.record))
    if (ready) return ready
    const error = page.locator('.notifications-toasts .notification-list-item')
      .filter({ hasText: /EFC Studio · Playtest ·/ }).filter({ has: page.locator('.codicon-error') }).first()
    if (await error.isVisible().catch(() => false)) throw new Error(await error.innerText())
  }, 100_000)
}

async function serving(session) {
  const response = await fetch(session.browserUrl, { signal: AbortSignal.timeout(1000) }).catch(() => undefined)
  return Boolean(response?.ok)
}

function traceRows(session) {
  const paths = session.tracePath ? [session.tracePath] : files(session.sessionDir).filter(path => basename(path) === 'trace.jsonl')
  return paths.flatMap(path => {
    if (!existsSync(path)) return []
    // Ignore the tail: the producer may be appending a line while this process reads it.
    return text(path).split('\n').slice(0, -1).flatMap(line => {
      try { return [JSON.parse(line)] } catch { return [] }
    })
  })
}

async function verifyRuntimeSource(session) {
  const observed = await until('runtime trace generated from saved source', () =>
    traceRows(session).find(row => row.sourceHash === evidence.shotParameter.afterSha256 &&
      row.graph === 'select_play' && row.events?.length && Number.isFinite(row.tick)), 25_000)
  evidence.runtimeTrace = {
    sourceHash: observed.sourceHash,
    graph: observed.graph,
    tick: observed.tick,
    player: observed.player,
    events: observed.events.length,
  }
}

function trackWebGL() {
  const stats = window.__playtestEvidence = { draws: 0 }
  for (const Klass of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!Klass) continue
    for (const method of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced']) {
      const original = Klass.prototype[method]
      if (!original) continue
      Klass.prototype[method] = function (...args) {
        if (this.canvas?.classList.contains('arena-canvas')) stats.draws++
        return original.apply(this, args)
      }
    }
  }
}

async function verifyEmbedded(session) {
  note('Checking the embedded live 3D match and seat selection in both directions')
  const wanted = new URL(session.browserUrl)
  const viewer = await until('Arena iframe in VS Code', () => page.frames().find(frame => {
    const url = new URL(frame.url() || 'about:blank')
    return url.origin === wanted.origin && url.pathname === wanted.pathname
  }), 25_000)
  await viewer.parentFrame().getByRole('status').filter({ hasText: /^Arena 已连接$/ }).waitFor()
  const roster = viewer.locator('#playtest-player')
  await roster.selectOption('blue_2')
  const players = frame.getByLabel('球员', { exact: true })
  await until('Arena player selection follows in the blueprint', async () =>
    await players.inputValue({ timeout: 350 }).catch(() => '') === 'blue_2')
  await verifyShotNode(session)
  await verifyLiveMatch(session, viewer)
  await players.selectOption('blue_3')
  await until('blueprint player selection follows in Arena', async () =>
    await roster.inputValue({ timeout: 350 }).catch(() => '') === 'blue_3')
  evidence.seats = { arenaToBlueprint: 'blue_2', blueprintToArena: 'blue_3' }
  await screenshot('02-live-arena')
}

async function verifyExternal(session) {
  note('Checking the external live 3D match')
  const sessionPort = Number(new URL(session.browserUrl).port)
  // The test browser has not been launched yet: look for the native browser connection
  // triggered by F5 through VS Code's `openExternal` on a brand-new loopback port.
  const nativeClient = await until('default browser connected automatically', () => {
    let sockets
    try {
      sockets = execFileSync('lsof', ['-nP', '+c', '0', `-iTCP:${sessionPort}`, '-sTCP:ESTABLISHED', '-Fpcn'],
        { encoding: 'utf8', timeout: 3000 })
    } catch {
      return undefined
    }
    return sockets.split(/\n(?=p)/).find(record =>
      record.includes(`->127.0.0.1:${sessionPort}`) && !/^c(?:node|Python|Code)$/m.test(record))
      ?.split('\n').find(field => field.startsWith('c'))?.slice(1)
  }, 20_000)
  evidence.externalOpen = { automaticBrowserClient: nativeClient }
  chrome ??= await chromium.launch({ channel: 'chrome', headless: false })
  const viewer = await chrome.newPage({ viewport: { width: 1470, height: 930 } })
  await viewer.addInitScript(trackWebGL)
  await viewer.goto(session.browserUrl, { waitUntil: 'domcontentloaded' })
  await verifyLiveMatch(session, viewer)
  await screenshot('02-live-arena', viewer)
}

async function verifyShotNode(session) {
  note('Locating the saved shooting range in blue #2’s recorded decision')
  const id = await shot(frame).getAttribute('data-id')
  const observed = await until('blue #2 actually called the modified node', () => traceRows(session).findLast(row =>
    row.player === 'blue_2' && row.events?.some(event =>
      event.node === id && event.values?.inputs?.open_limit === evidence.shotParameter.to)
  ), 20_000)
  const tick = frame.locator('.source-trace .tick b')
  const currentTick = async () => Number(await tick.textContent({ timeout: 500 }).catch(() => NaN))
  await until('Studio consumed the recorded shot decision', async () => await currentTick() >= observed.tick)
  await frame.getByTitle('冻结实时视图', { exact: true }).click()
  await frame.getByRole('button', { name: '执行轨迹', exact: true }).click()
  const slider = frame.getByLabel('轨迹帧', { exact: true })
  for (let i = 0; i < 128 && await currentTick() !== observed.tick; i++) {
    const before = await currentTick()
    await slider.press(before > observed.tick ? 'ArrowLeft' : 'ArrowRight')
    if (await currentTick() === before) break
  }
  assert.equal(await currentTick(), observed.tick, 'Studio can reach the actual blue #2 decision frame')
  const event = frame.locator(`.trace-events button[data-node="${id}"]`)
  await event.click()
  const highlighted = shot(frame).locator('.block.executed.current')
  await highlighted.waitFor()
  await until('highlighted shot node is visible on the actual graph canvas', () => highlighted.evaluate(node => {
    const canvas = node.closest('.canvas')?.getBoundingClientRect()
    const box = node.getBoundingClientRect()
    return canvas && box.width > 35 && box.left >= canvas.left && box.top >= canvas.top &&
      box.right <= canvas.right && box.bottom <= canvas.bottom
  }))
  const actual = observed.events.find(item => item.node === id)
  evidence.shotNode = { player: observed.player, tick: observed.tick, node: id,
    label: await highlighted.locator('strong').textContent(), ...actual.values }
  await screenshot('03b-shooting-range-highlight')
  await frame.getByTitle('恢复实时视图', { exact: true }).click()
}

async function verifyLiveMatch(session, viewer) {
  await viewer.locator('.arena-canvas').waitFor({ timeout: 35_000 })
  await viewer.waitForFunction(() => window.__playtestEvidence?.draws > 40, undefined, { timeout: 35_000 })
  const poses = await readPosePair(session)
  const draws = await viewer.evaluate(() => window.__playtestEvidence.draws)
  evidence.live3D = { view: viewMode, draws, firstSimTime: poses[0].sim_time, secondSimTime: poses[1].sim_time,
    seats: Object.keys(poses[1].poses), canvas: await viewer.locator('.arena-canvas').boundingBox() }
  assert.ok(evidence.live3D.canvas?.width > 100 && evidence.live3D.canvas?.height > 100)
}

async function readPosePair(session) {
  const url = new URL(session.browserUrl)
  const token = url.hash.slice(1)
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 15_000)
  try {
    const stream = await fetch(new URL('/api/game/watch', url), {
      headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: abort.signal
    })
    assert.ok(stream.ok, `pose stream HTTP ${stream.status}`)
    let buffer = ''
    let first
    for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        if (!line.trim()) continue
        const next = JSON.parse(line)
        if (!Object.keys(next.poses || {}).length || !Number.isFinite(next.sim_time)) continue
        first ??= next
        if (next.sim_time > first.sim_time) return [first, next]
      }
    }
    throw Error('Arena pose stream exited before time advanced')
  } finally {
    clearTimeout(timer)
    abort.abort()
  }
}

async function verifyHighlight() {
  note('Checking that live runtime data highlights an actual blueprint node')
  await page.bringToFront()
  const where = await until('a visible executed node with live trace ticks', async () => {
    for (const f of page.frames()) {
      const executed = f.locator('.studio.source .react-flow__node .block.executed').first()
      if (!await executed.isVisible().catch(() => false)) continue
      const label = await executed.locator('strong').textContent({ timeout: 300 }).catch(() => '')
      const tick = await f.locator('.source-trace .tick b').textContent({ timeout: 300 }).catch(() => '')
      if (label && tick) return { f, label, tick }
    }
  }, 35_000)
  await until('the live blueprint tick advances', async () => {
    const tick = await where.f.locator('.source-trace .tick b').textContent({ timeout: 500 }).catch(() => '')
    return tick && tick !== where.tick && tick
  }, 20_000)
  frame = where.f
  evidence.blueprint = { highlightedNode: where.label, firstTick: where.tick }
  await screenshot('03-live-blueprint')
}

try {
  note('Preparing the temporary VS Code profile and Studio extension')
  const env = stage()
  await launch(env)
  await createTeam()
  if (!process.argv.includes('--probe')) await playtest()
  console.log(JSON.stringify(evidence, null, 2))
} catch (error) {
  failed = true
  evidence.failure = { phase, message: error.message, notifications: page ? await notifications() : '' }
  if (page) await screenshot('error').catch(() => {})
  if (hostLog) appendFileSync(join(output, 'vscode.log'), hostLog)
  throw error
} finally {
  writeFileSync(join(output, 'result.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  await chrome?.close().catch(() => {})
  if (failed && page && findSessions().length) {
    await page.bringToFront().catch(() => {})
    await page.keyboard.press('Shift+F5').catch(() => {})
  }
  await host?.close().catch(() => {})
  if (code?.pid && code.exitCode === null && code.signalCode === null) {
    const exit = once(code, 'exit')
    code.kill('SIGTERM')
    const timer = setTimeout(() => code.kill('SIGKILL'), 7000)
    await exit
    clearTimeout(timer)
  }
  if (process.env.PLAYTEST_KEEP_PROFILE) console.log(`Preserved scratch workspace: ${tmp}`)
  else rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
  console.log(`Evidence: ${output}`)
}
