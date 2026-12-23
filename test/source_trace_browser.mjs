// Run with node test/source_trace_browser.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { basename } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright'

const url = 'https://source-trace.test'
const graph = 'Decide'
const hash = 'test-source-hash'
const score = {
  id: 'call:5', kind: 'Call', role: 'scorer', label: 'Pass score', line: 5, function: 'score',
  inputs: [{ id: 'distance', label: 'distance', type: 'float' }], outputs: [{ id: 'result', label: 'result', type: 'float' }], params: [],
}
const entry = {
  id: 'entry', kind: 'Entry', label: 'Entry', line: 4, inputs: [], params: [],
  outputs: [['next', 'exec'], ['distance', "'float'"], ['count', '"int"'], ['visible', "'bool'"], ['label', '"str"'],
    ['ball_x', 'float'], ['ball_y', 'float']]
    .map(([id, type]) => ({ id, label: id, type })),
}
const project = {
  name: 'source.py', mode: 'python', target: '', version: '1', hash, dirty: false, entry: graph,
  graphs: [{ id: graph, kind: 'Decision', nodes: [entry, score], links: [] }],
}
const trace = {
  hash, origin: 'recorded adapter', verified: true,
  frames: [.25, .4, .75, .9].map((output, i) => ({
    tick: 100 + i * 10, player: 'Python',
    events: (i === 3 ? [output, .1] : [output])
      .map(output => ({ graph, node: score.id, label: score.label, values: { inputs: { distance: i }, output } })),
    result: { output: i < 2 ? 'Chase' : 'Pass',
      observation: { ms: i * 100, phase: 'PLAY', source: 'camera', bx: 4 - i, by: 0 } },
  })),
}
const bundle = await build({
  entryPoints: ['web/main.tsx'], bundle: true, outdir: 'dist', minify: true, write: false,
  loader: { '.woff2': 'file', '.woff': 'file', '.svg': 'dataurl' },
})
const assets = new Map(bundle.outputFiles.map(file => [basename(file.path), file.contents]))
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
try {
  const page = await browser.newPage({ viewport: { width: 1240, height: 800 } })
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  page.setDefaultTimeout(4000)
  await page.addInitScript(({ project, trace }) => {
    window.requests = []
    const job = { id: 'source-score', name: '重算 · Tick 120', state: 'succeeded', backend: 'local',
      createdAt: '2026-12-20T00:00:00.000Z' }
    window.acquireVsCodeApi = () => ({
      postMessage(message) {
        window.requests.push(message)
        const { id, method } = message
        if (method === 'inspect') window.postMessage({ event: 'source', project }, '*')
        if (method === 'createGraph') {
          const ret = { id: 'return:6', kind: 'Return', label: 'Return', line: 6, outputs: [], params: [],
            inputs: [{ id: 'value', type: 'float', label: 'value', insertions: ['clamp'] }] }
          const clamp = { ...project.graphs[0].nodes[1], id: 'clamp', label: 'Clamp', role: 'pure', provider: 'standard' }
          window.postMessage({ event: 'source', project: { ...project, entry: 'decide', catalog: [clamp],
            graphs: [{ id: 'decide', kind: 'Decision', nodes: [project.graphs[0].nodes[0], ret], links: [] }] } }, '*')
        }
        const result = method === 'loadTrace' ? (window.single ? { ...trace, frames: trace.frames.slice(2, 3) } : trace) : method === 'runtimeInfo'
          ? { targets: [{ id: 'offline', label: 'Offline', launch: true }], state: { phase: 'idle', target: 'offline' }, skills: [] }
          : method === 'projectAssets' ? []
          : method === 'submitExperiment' ? job
          : method === 'experiments' ? [job]
          : method === 'experimentLog' ? 'same trajectory scored'
          : method === 'importExperiment' ? window.scenarioFile
          : true
        window.postMessage({ id, result }, '*')
      },
    })
  }, { project, trace })
  await page.route(`${url}/**`, route => {
    const path = new URL(route.request().url()).pathname.slice(1)
    if (!path) return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8">
      <link rel="stylesheet" href="/main.css"><body style="margin:0">
      <div id="root" data-mode="source"></div><script src="/main.js" type="module"></script></body>` })
    const body = assets.get(path)
    if (!body) return route.fulfill({ status: 404 })
    const contentType = path.endsWith('.js') ? 'application/javascript'
      : path.endsWith('.css') ? 'text/css' : path.endsWith('.woff2') ? 'font/woff2' : 'font/woff'
    return route.fulfill({ contentType, body: Buffer.from(body) })
  })
  await page.goto(url)
  const dock = page.getByRole('region', { name: '调试台', exact: true })
  const tool = name => dock.getByRole('button', { name, exact: true })
  await page.getByRole('button', { name: '打开执行轨迹', exact: true }).click()
  await dock.getByRole('img', { name: '录制评分曲线', exact: true }).waitFor()
  await dock.getByRole('img', { name: '录制球距', exact: true }).waitFor()
  await dock.getByRole('img', { name: /动作区间.*Chase/ }).waitFor()
  await dock.locator('.trace-events button').click()
  await page.getByRole('button', { name: '添加回放断点', exact: true }).click()
  await tool('断点').click()
  await tool('编辑断点条件').click()
  await dock.getByLabel('断点字段').fill('output')
  await dock.getByLabel('断点运算符').selectOption('gte')
  await dock.getByLabel('断点值').fill('"0.6"')
  await tool('保存断点条件').click()
  await dock.getByRole('alert').getByText('比较值与运算符不匹配').waitFor()
  await dock.getByLabel('断点值').fill('0.6')
  await tool('保存断点条件').click()
  await dock.getByLabel('播放速度').selectOption('4')
  await tool('播放').click()
  await dock.getByRole('status').getByText('断点暂停 · Pass score').waitFor()
  assert.equal(await dock.locator('.tick b').textContent(), '120')
  await tool('执行轨迹').click()
  await dock.locator('.trace-events button[aria-pressed=true]').getByText(/"output":0.75/).waitFor()
  await tool('播放').click()
  await dock.locator('.tick b').getByText('130', { exact: true }).waitFor()
  await dock.getByRole('status').getByText('断点暂停 · Pass score').waitFor()
  await tool('播放').click()
  assert.equal(await dock.locator('.tick b').textContent(), '130')
  assert.equal(await dock.locator('.trace-events button[aria-pressed=true]').count(), 0)
  assert.equal(await dock.getByRole('status').count(), 0)
  await tool('播放').click()
  await dock.getByRole('status').getByText('断点暂停 · Pass score').waitFor()
  assert.equal(await dock.locator('.tick b').textContent(), '120')
  await tool('下一帧').click()
  await tool('上一帧').click()
  await tool('单步节点').click()
  assert.equal(await dock.getByRole('status').count(), 0)
  assert.equal(await dock.locator('.tick b').textContent(), '120')
  await tool('从当前帧创建实验').click()
  const experiment = page.getByRole('dialog', { name: '实验工作台' })
  await experiment.getByText(/Tick 120 · 3 帧/).waitFor()
  await experiment.getByLabel('失败标记').fill('lost after pass')
  await experiment.getByRole('button', { name: 'AO 训练' }).click()
  await experiment.getByText('起点 Tick 120 · 距离 2 m · 方位 0 rad').waitFor()
  assert.equal(await experiment.getByRole('button', { name: '提交训练' }).isEnabled(), true)
  await experiment.getByRole('button', { name: '导出实验场景' }).click()
  const exported = await page.evaluate(() => window.requests.find(entry => entry.method === 'export').data.contents)
  assert.equal('project' in exported, false)
  assert.deepEqual(exported.frames.map(frame => frame.tick), [100, 110, 120])
  assert.equal(exported.reason, 'lost after pass')
  await experiment.getByRole('button', { name: '奖励诊断' }).click()
  await experiment.getByRole('button', { name: '提交重算' }).click()
  await experiment.getByText('same trajectory scored').waitFor()
  await experiment.getByRole('button', { name: '关闭实验' }).click()

  await page.getByRole('button', { name: '实验工作台', exact: true }).click()
  await experiment.getByText('尚未选择失败帧或导入实验场景。').waitFor()
  await page.evaluate(scenario => {
    window.scenarioFile = JSON.stringify({ ...scenario,
      frames: scenario.frames.map(frame => ({ ...frame, source: 'unknown' })) })
  }, exported)
  await experiment.getByRole('button', { name: '导入实验场景' }).click()
  await experiment.getByText(/已导入 · Tick 120/).waitFor()
  assert.equal(await experiment.getByLabel('失败标记').inputValue(), 'lost after pass')
  await experiment.getByRole('button', { name: 'AO 训练' }).click()
  await experiment.getByRole('status').getByText('本段没有 1 m 外的 PLAY 相机观测，无法派生 AO 目标。').waitFor()
  assert.equal(await experiment.getByRole('button', { name: '提交训练' }).isDisabled(), true)
  await experiment.getByRole('button', { name: '关闭实验' }).click()

  await tool('时间轴').click()
  await page.setViewportSize({ width: 320, height: 640 })
  const overflowing = await dock.locator('.dock-head button, .tracks, .scrub').evaluateAll(elements =>
    elements.filter(e => {
      const box = e.getBoundingClientRect()
      return box.width > 0 && (box.left < 0 || box.right > innerWidth || box.top < 0 || box.bottom > innerHeight)
    }).map(e => e.textContent || e.title))
  assert.deepEqual(overflowing, [])
  await tool('收起调试台').click()
  assert.equal(await dock.getByRole('slider', { name: '轨迹帧' }).count(), 0)
  await tool('展开调试台').click()
  await dock.getByRole('slider', { name: '轨迹帧' }).waitFor()
  const library = page.getByRole('button', { name: '节点库', exact: true })
  const inspector = page.getByRole('button', { name: '切换检查器', exact: true })
  await library.click()
  assert.equal(await inspector.getAttribute('aria-pressed'), 'false')
  await library.click()
  await inspector.click()
  assert.equal(await library.getAttribute('aria-pressed'), 'false')
  await page.setViewportSize({ width: 1240, height: 800 })
  await tool('关闭轨迹').click()
  await page.evaluate(() => { window.single = true })
  await page.getByRole('button', { name: '打开执行轨迹', exact: true }).click()
  await tool('单步节点').click()
  assert.equal(await tool('单步节点').isEnabled(), false)
  await tool('播放').click()
  await dock.getByRole('status').getByText('断点暂停 · Pass score').waitFor()
  await tool('关闭轨迹').click()
  await page.getByRole('button', { name: '调试器', exact: true }).click()
  const world = page.locator('.world-debugger')
  const pitch = await world.locator('.world-pitch.editable').boundingBox()
  assert.ok(pitch)
  await page.mouse.move(pitch.x + pitch.width / 2, pitch.y + pitch.height / 2)
  await page.mouse.down()
  await page.mouse.move(pitch.x + pitch.width * .7, pitch.y + pitch.height * .3, { steps: 6 })
  await page.mouse.up()
  const ball_x = Number(await world.getByLabel('ball_x', { exact: true }).inputValue())
  const ball_y = Number(await world.getByLabel('ball_y', { exact: true }).inputValue())
  assert.ok(ball_x > 0 && ball_y > 0)
  await world.getByRole('spinbutton', { name: 'distance' }).fill('1.25')
  await world.getByRole('spinbutton', { name: 'count' }).fill('3')
  await world.getByRole('checkbox', { name: 'visible' }).check()
  await world.getByRole('checkbox', { name: 'visible' }).uncheck()
  await world.getByRole('textbox', { name: 'label' }).fill('false')
  await world.getByRole('button', { name: '运行手动帧 · Offline', exact: true }).click()
  const run = await page.waitForFunction(() => window.requests.find(r => r.method === 'runtimeStart'))
  assert.deepEqual((await run.jsonValue()).data.inputs, { distance: 1.25, count: 3, visible: false, label: 'false', ball_x, ball_y })
  await page.reload()
  await page.getByRole('button', { name: '新建 Python 蓝图' }).click()
  await page.getByLabel('搜索节点').fill('Clamp')
  const clamp = page.locator('.source-library-row .asset').filter({ hasText: 'Clamp' })
  await clamp.dragTo(page.locator('.canvas'), { targetPosition: { x: 40, y: 40 } })
  const edit = await page.waitForFunction(() => window.requests.find(r => r.method === 'patch')?.data.edit)
  assert.deepEqual(await edit.jsonValue(), { op: 'insert', graph: 'decide', node: 'return:6', port: 'value', target: 'clamp' })
  let text = 'import brain as br\n@br.decision_graph\ndef decide(value: float) -> float:\n    return value\n'
  let revision = 1
  async function publish(edit) {
    const result = JSON.parse(execFileSync('python3', ['-B', '-c', `
import json, sys
from brain.source import inspect_source, edit_source
text, edit = json.load(sys.stdin)
if edit: text = edit_source(text, edit)
print(json.dumps([text, inspect_source(text)]))
`], { input: JSON.stringify([text, edit]), encoding: 'utf8' }))
    text = result[0]
    const version = String(++revision)
    await page.evaluate(project => {
      window.requests = []
      window.postMessage({ event: 'source', project }, '*')
    }, { ...project, ...result[1], hash: version, version })
  }
  const apply = async () => publish(await (await page.waitForFunction(() =>
    window.requests.find(r => r.method === 'patch')?.data.edit)).jsonValue())
  const button = name => page.getByRole('button', { name, exact: true })
  const field = name => page.getByLabel(name, { exact: true })
  await publish()
  await button('图签名与子图').waitFor()
  await clamp.dragTo(page.locator('.canvas'), { targetPosition: { x: 40, y: 40 } })
  assert.equal(await button('写入调用').isEnabled(), false)
  await field('草稿输入 value').selectOption('value')
  await field('草稿输出').selectOption('value')
  await button('写入调用').click()
  await apply()
  assert.match(text, /return clamp_result/)
  await button('图签名与子图').click()
  await button('编辑图签名').click()
  await field('返回类型').selectOption('str')
  await field('返回常量').fill('Chase')
  await button('保存签名').click()
  await apply()
  assert.match(text, /-> str:/)
  await field('定位源码节点').selectOption(await field('定位源码节点').locator('option').filter({ hasText: 'Return' }).getAttribute('value'))
  assert.equal(await button('在返回前创建条件分支').count(), 0)
  await field('操作数类型').selectOption('int')
  await field('右操作数常量').fill('2.5')
  await field('操作数类型').selectOption('str')
  assert.equal(await field('右操作数常量').inputValue(), '')
  await field('操作数类型').selectOption('float')
  assert.equal(await field('右操作数常量').inputValue(), '0')
  await field('左操作数').selectOption('value')
  await field('比较运算符').selectOption('<')
  await field('右操作数常量').fill('1')
  await field('分别返回常量').check()
  await field('True 返回值').fill('Shoot')
  await field('False 返回值').fill('Chase')
  await button('创建分支').click()
  await apply()
  assert.deepEqual(JSON.parse(execFileSync('python3', ['-B', '-c', `${text}\nimport json\nprint(json.dumps([decide(0.5), decide(2.0)]))`],
    { encoding: 'utf8' })), ['Shoot', 'Chase'])
  assert.deepEqual(errors, [])
  console.log('Source trace: plots, breakpoint replay, frame stepping, experiment import/export, AO gates, jobs, and 320 px dock fit passed')
} finally {
  await browser.close()
}
