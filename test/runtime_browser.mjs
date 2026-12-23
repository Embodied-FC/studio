// npm run build && node test/runtime_browser.mjs
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright'

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
const graph = 'Match'
const hash = 'runtime-test-hash'
const ep = 'https://brain-studio.test'
const target = (id, label, launch, attach) => ({
  id, label, launch, attach, observe: 'Trace frames', control: 'No commands', pause: 'Local view', debug: 'Call values',
  ...(!launch && !attach ? { reason: 'Adapter is not configured' } : {})
})
const info = {
  state: { target: 'offline', phase: 'idle' },
  targets: [target('offline', 'Offline', true, true),
    target('booster', 'Booster', false, true), target('ros2', 'ROS 2', false, false)]
}
const projectFor = mode => ({
  name: `match.${mode === 'xml' ? 'xml' : 'py'}`, mode, target: '', version: '19', hash, dirty: false, entry: graph,
  graphs: [{
    id: graph, kind: 'Behavior', links: [['begin', 'next', 'actor', 'in']],
    nodes: [
      { id: 'begin', kind: 'Entry', line: 1, label: 'Entry', inputs: [], outputs: [{ id: 'next', label: '', type: 'exec' }], params: [] },
      {
        id: 'actor', kind: mode === 'python' ? 'Call' : 'Action', line: 2,
        label: mode === 'python' ? 'Run forward' : 'Action \u00b7 RunForward',
        ...(mode === 'python' ? { function: 'run_forward' } : {}),
        inputs: [{ id: 'in', label: '', type: 'exec' }], outputs: [], params: []
      }
    ]
  }]
})
const frame = tick => ({
  tick, player: '2', events: [
    { graph, node: 'begin', label: 'Entry', values: {} },
    { graph, node: 'actor', label: 'RunForward', values: { tick }, status: 'SUCCESS' }
  ]
})
const trace = (...ticks) => ({ hash, verified: true, origin: 'test adapter', frames: ticks.map(frame) })
async function webview(project, viewport) {
  const page = await browser.newPage({ viewport })
  page.setDefaultTimeout(3500)
  const pageErrors = []
  page.on('pageerror', e => pageErrors.push(e.message))
  const runtimeInfo = project?.mode === 'booster' ? {
    ...info, state: { target: 'booster', phase: 'idle' },
    targets: info.targets.map(t => t.id === 'booster' ? { ...t, launch: true } : t)
  } : project?.mode === 'xml' ? { ...info,
    targets: [...info.targets, target('roboverse', 'RoboVerse', true, true)] } : info
  await page.addInitScript(({ info, project }) => {
    window.requests = []
    window.reply = (id, result, error) => window.postMessage({ id, result, error }, '*')
    window.push = data => window.postMessage(data, '*')
    window.acquireVsCodeApi = () => ({
      postMessage(message) {
        window.requests.push(message)
        const { method, id } = message
        if (method === 'runtimeInfo') window.reply(id, info)
        if (method === 'inspect') { window.push({ event: 'source', project }); window.reply(id, true) }
        if (method === 'viewMode') window.reply(id, { mode: 'blueprint' })
        if (method === 'projectAssets') window.reply(id, [])
        if (['locate', 'reveal'].includes(method)) window.reply(id, true)
      }
    })
  }, { info: runtimeInfo, project })
  await page.route(`${ep}/**`, async route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/') return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/main.css"></head><body class="vscode-dark" style="margin:0"><div id="root"></div><script src="/main.js" type="module"></script></body></html>'
    })
    return route.fulfill({ path: new URL(`../dist${path}`, import.meta.url).pathname })
  })
  await page.goto(ep)
  return {
    page, pageErrors, tool: name => page.getByRole('button', { name, exact: true }),
    node: id => page.locator(`.react-flow__node[data-id="${id}"]`),
    push: data => page.evaluate(data => window.push(data), data),
    request: async (method, count = 1) => {
      const pending = await page.waitForFunction(({ method, count }) => window.requests.filter(r => r.method === method)[count - 1], { method, count })
      return pending.jsonValue()
    },
    reply: (id, result, error) => page.evaluate(data => window.reply(...data), [id, result, error]),
  }
}

async function fit(page, selector) {
  const boxes = await page.locator(selector).evaluateAll(elements => elements.map(element => {
    const { left, right, top, bottom } = element.getBoundingClientRect()
    return { left, right, top, bottom, vw: innerWidth, vh: innerHeight, text: element.textContent }
  }))
  for (const { left, right, top, bottom, vw, vh, text } of boxes) {
    assert.ok(left >= 0 && right <= vw && top >= 0 && bottom <= vh, `Out of viewport: ${text}`)
  }
}

async function capture(page, name) {
  if (!process.env.RUNTIME_UI_SCREENSHOTS) return
  mkdirSync('test-results', { recursive: true })
  await page.screenshot({ path: `test-results/runtime-ui-${name}.png` })
}

try {
  const xml = await webview(projectFor('xml'), { width: 1180, height: 770 })
  const selector = xml.page.getByRole('combobox', { name: '运行目标' })
  const status = xml.page.getByRole('status', { name: '运行状态' })
  const start = xml.tool('启动调试')
  const attach = xml.tool('附加进程')
  const waitingForTick = tick => xml.page.locator('.source-trace .tick b').getByText(String(tick), { exact: true }).waitFor()
  await start.waitFor()
  assert.deepEqual(await selector.locator('option').allTextContents(), ['Offline', 'Booster', 'ROS 2', 'RoboVerse'])
  await selector.selectOption('ros2')
  await xml.tool('运行能力').click()
  const caps = xml.page.getByRole('region', { name: '运行能力' })
  await caps.getByText('Adapter is not configured').waitFor()
  for (const cap of ['Trace frames', 'No commands', 'Local view', 'Call values']) await caps.getByText(cap, { exact: true }).waitFor()
  assert.ok(await start.isDisabled())
  assert.ok(await attach.isDisabled())
  await xml.page.keyboard.press('Escape')
  await caps.waitFor({ state: 'detached' })
  await selector.selectOption('offline')
  await start.click()
  const launch = await xml.request('runtimeStart')
  assert.deepEqual(launch.data, { graph, target: 'offline', hash, version: '19' })
  await xml.push({ event: 'runtimeState', phase: 'starting', target: 'offline' })
  await status.getByText('连接中', { exact: true }).waitFor()
  await xml.push({ event: 'runtimeState', phase: 'running', pid: 42, target: 'offline' })
  await status.getByText('运行中 · PID 42', { exact: true }).waitFor()
  await xml.push({ event: 'traceLive', trace: trace(10, 11) })
  await waitingForTick(11)
  await xml.reply(launch.id, true)
  await xml.node('actor').locator('.block.current').waitFor()
  assert.equal(await xml.page.locator('.runtime-path').count(), 1)
  assert.ok(await xml.tool('跟随执行轨迹').isDisabled())
  assert.ok(await xml.tool('打开执行轨迹').isDisabled())
  await capture(xml.page, 'desktop-live')
  await xml.tool('冻结实时视图').click()
  await xml.push({ event: 'traceLive', trace: trace(10, 11, 12) })
  await waitingForTick(11)
  await xml.tool('上一帧').click()
  await waitingForTick(10)
  await xml.tool('恢复实时视图').click()
  await waitingForTick(12)
  await xml.tool('停止运行').click()
  const stop = await xml.request('runtimeStop')
  await xml.push({ event: 'traceStopped' })
  await xml.push({ event: 'runtimeState', phase: 'ended', target: 'offline' })
  await xml.reply(stop.id, true)
  await status.getByText('已结束', { exact: true }).waitFor()
  await waitingForTick(12)
  await xml.node('actor').locator('.block.current').waitFor()
  assert.equal(await selector.inputValue(), 'offline')
  await attach.click()
  const attaching = await xml.request('runtimeAttach')
  assert.equal(attaching.data.target, 'offline')
  await xml.push({ event: 'runtimeState', phase: 'attached', target: 'offline', pid: 37 })
  await xml.reply(attaching.id, true)
  await xml.tool('分离进程').click()
  const detaching = await xml.request('runtimeStop', 2)
  await xml.push({ event: 'runtimeState', phase: 'ended', target: 'offline' })
  await xml.reply(detaching.id, true)
  await xml.tool('跟随执行轨迹').click()
  const following = await xml.request('followTrace')
  await xml.push({ event: 'traceLive', trace: trace(15) })
  await waitingForTick(15)
  await xml.push({ event: 'traceStopped' })
  await xml.reply(following.id, true)
  await xml.tool('跟随执行轨迹').waitFor()
  await start.click()
  const failed = await xml.request('runtimeStart', 2)
  await xml.push({ event: 'runtimeState', phase: 'error', target: 'offline', detail: 'process exited with 7' })
  await xml.reply(failed.id, false)
  await status.getByText('process exited with 7', { exact: true }).waitFor()
  await selector.selectOption('roboverse')
  await xml.tool('部署并调试').click()
  const deploy = await xml.request('runtimeStart', 3)
  assert.deepEqual(deploy.data, { graph, target: 'roboverse', hash, version: '19' })
  await xml.reply(deploy.id, true)
  await xml.push({ event: 'runtimeState', phase: 'running', target: 'roboverse' })
  await xml.push({ event: 'traceLive', trace: trace(91) })
  await xml.push({ event: 'spectatorState', phase: 'live', frame: { simTime: 9, generation: 1,
    ball: { position: [2, 1, 0.1], velocity: [0, 0, 0] },
    seats: [{ id: 'blue_2', team: 1, player: 2, position: [-2, 1, 0.6], yaw: 0.25 }] } })
  await xml.tool('调试器').click()
  await xml.page.getByText('仿真真值 · 实时', { exact: true }).waitFor()
  await xml.page.getByRole('img', { name: '仿真真值球场' }).waitFor()
  await waitingForTick(91)
  await capture(xml.page, 'roboverse-spectator')
  await xml.push({ event: 'spectatorState', phase: 'error', detail: '观战连接已断开' })
  await xml.page.getByText('观战连接已断开', { exact: true }).waitFor()
  await waitingForTick(91)
  assert.deepEqual(xml.pageErrors, [])
  await xml.page.close()

  const py = await webview(projectFor('python'), { width: 320, height: 640 })
  await py.tool('启动调试').waitFor()
  await fit(py.page, '.source-tools button, .runtime-tools button, .runtime-target')
  const pyTarget = py.page.getByRole('combobox', { name: '运行目标' })
  await pyTarget.selectOption('offline')
  await py.tool('启动调试').getByText('启动调试', { exact: true }).waitFor()
  await py.tool('附加进程').waitFor()
  await py.tool('启动调试').click()
  await py.reply((await py.request('runtimeStart')).id, true)
  await py.push({ event: 'traceLive', trace: trace(52) })
  await py.page.locator('.source-trace .tick b').getByText('52', { exact: true }).waitFor()
  await py.push({ event: 'runtimeState', phase: 'ended', target: 'offline' })
  await py.tool('附加进程').click()
  await py.reply((await py.request('runtimeAttach')).id, true)
  await py.push({ event: 'runtimeState', phase: 'idle', target: 'offline' })
  await py.tool('运行能力').click()
  await fit(py.page, '.runtime-capability-list')
  await py.page.keyboard.press('Escape')
  await capture(py.page, 'python-narrow')
  assert.deepEqual(py.pageErrors, [])
  await py.page.close()

  const booster = await webview(projectFor('booster'), { width: 530, height: 640 })
  await booster.tool('启动调试').click()
  const boosterLaunch = await booster.request('runtimeStart')
  assert.equal(boosterLaunch.data.target, 'booster')
  assert.deepEqual(booster.pageErrors, [])
  await booster.page.close()

  console.log('Source runtime toolbar and trace lifecycle passed')
} finally {
  await browser.close()
}
