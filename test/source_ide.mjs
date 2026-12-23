// Run against a packaged VSIX: node test/source_ide.mjs [--booster] [--runtime] [--graph-links].
// For the standard VS Code activity bar and empty-window onboarding: node test/source_ide.mjs --new-project.
// For the Team Project activity view: node test/source_ide.mjs --team-project.
// For the real Lab skill workflow: set EFC_LAB_TEST_PYTHON, EFC_LAB_TEST_SKILL_PACKAGE and EFC_ARENA_ROOT, then pass --lab-skills.
// Set BOOSTER_3V3_ROOT and BOOSTER_SOURCE_TRACE to exercise the official Python project.
// Set T2_SOURCE_XML and T2_SOURCE_TRACE to exercise the recorded T2 fallback.
// Add T2_MAIN_TREE_XML to open StrikerPlay from the original main tree and its includes.
// Set T2_GRAPH_NAV_ROOT with --graph-links to check a clean copy of its real XML/Python.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { discoverPolicies } from '../vscode/t2_policies.cjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const booster = process.argv.includes('--booster')
const runtimeOnly = process.argv.includes('--runtime')
const graphLinksOnly = process.argv.includes('--graph-links')
const labSkillsOnly = process.argv.includes('--lab-skills')
const newProjectOnly = process.argv.includes('--new-project') || labSkillsOnly
const teamProjectOnly = process.argv.includes('--team-project')
if ((newProjectOnly || teamProjectOnly) && booster) throw Error('This check uses the standard VS Code activity bar')
const t2Workspace = graphLinksOnly && process.env.T2_GRAPH_NAV_ROOT
const name = booster ? 'booster' : 'vscode'
const app = `/Applications/${booster ? 'Booster Studio' : 'Visual Studio Code'}.app/Contents`
const exe = process.env.IDE_BIN || join(app, 'MacOS', booster ? 'Booster Studio' : 'Code')
const cli = process.env.IDE_CLI || join(app, 'Resources/app/bin/code')
const vsix = resolve(process.env.BRAIN_STUDIO_VSIX || join(repo, 'efc-studio.vsix'))
const results = resolve(process.env.SOURCE_IDE_RESULTS || join(repo, 'test-results'))
const env = { ...process.env }
delete env.VSCODE_IPC_HOOK_CLI
delete env.ELECTRON_RUN_AS_NODE
if (labSkillsOnly) {
  assert.ok(env.EFC_LAB_TEST_PYTHON && existsSync(env.EFC_LAB_TEST_PYTHON), 'Set EFC_LAB_TEST_PYTHON')
  assert.ok(env.EFC_LAB_TEST_SKILL_PACKAGE && existsSync(join(env.EFC_LAB_TEST_SKILL_PACKAGE, 'manifest.json')),
    'Set EFC_LAB_TEST_SKILL_PACKAGE to a skill exported for the local Arena')
}

const fixturePair = (label, a, b) => {
  if (!a && !b) return
  assert.ok(a && b, `${label}: provide both the upstream source and its trace`)
  a = resolve(a)
  b = resolve(b)
  assert.ok(existsSync(a), `${label}: missing ${a}`)
  assert.ok(existsSync(b), `${label}: missing ${b}`)
  return [a, b]
}
const boosterFixture = fixturePair('Booster', env.BOOSTER_3V3_ROOT, env.BOOSTER_SOURCE_TRACE)
const t2Fixture = fixturePair('T2', env.T2_SOURCE_XML, env.T2_SOURCE_TRACE)
const t2MainTree = env.T2_MAIN_TREE_XML ? resolve(env.T2_MAIN_TREE_XML) : undefined
if (t2MainTree) assert.ok(t2Fixture && existsSync(t2MainTree), 'T2_MAIN_TREE_XML needs an existing game.xml and the T2 fixture')
const standalone = [
  'import brain as br',
  '',
  '@br.node(label="Scale", params={"gain": br.param(label="Gain", min=0.0, max=5.0),',
  '                                "steps": br.param(label="Steps", min=1, max=10)})',
  'def scale(value: float, gain: float = 2.0, steps: int = 4) -> float:',
  '    return value * gain * steps',
  ''
].join('\n')
const tmp = mkdtempSync(join(tmpdir(), 'brain-source-ide-'))
const workspace = join(tmp, 'project')
const user = join(tmp, 'user')
const jobRoot = join(tmp, 'jobs')
const args = [`--user-data-dir=${user}`, `--extensions-dir=${join(tmp, 'extensions')}`]
let child, browser, page, frame
let phase = 'starting desktop'
const screenshot = suffix => page.screenshot({ path: join(results, `${name}-source-${suffix}.png`) })
const read = file => readFileSync(file, 'utf8')
const canvasFailures = []

async function until(label, check, ms = 10000) {
  const end = Date.now() + ms
  do {
    const value = await check()
    if (value) return value
    await delay(100)
  } while (Date.now() < end)
  throw Error(`Timeout: ${label}`)
}

function copy(source, relative) {
  const destination = join(workspace, relative)
  mkdirSync(dirname(destination), { recursive: true })
  copyFileSync(source, destination)
  return destination
}

function atomicEdit(file, text) {
  writeFileSync(`${file}.tmp`, text)
  renameSync(`${file}.tmp`, file)
}

const control = label => frame.getByLabel(label, { exact: true })
const tool = title => frame.locator(`[title="${title}"]`).first()
const graph = () => frame.locator('select[aria-label="蓝图"]')
const trace = () => frame.locator('.source-trace')
const tick = () => trace().locator('.tick b')
const event = id => trace().locator(`.trace-events button[data-node="${id}"]`)
const node = label => frame.locator('.react-flow__node').filter({
  has: frame.getByText(label, { exact: true })
})
const sourceJump = scope => scope.getByRole('button', { name: '跳转到源码', exact: true })
const quick = () => page.locator('.quick-input-widget input:visible').first()

async function expectSourceDefinition(file, text) {
  const filename = file.split('/').at(-1)
  const line = read(resolve(workspace, file)).split(/\r?\n/).findIndex(source => source.includes(text)) + 1
  assert.ok(line, `${file}: missing the expected definition ${text}`)
  await page.locator('.tabs-container .tab.active').filter({ has: page.getByText(filename, { exact: true }) }).first().waitFor()
  const editor = page.locator(`.monaco-editor[data-uri$="/${filename}"]:visible`)
  await editor.locator('.view-line').filter({ hasText: text }).first().waitFor()
  await editor.locator('.line-numbers.active-line-number').filter({ hasText: new RegExp(`^${line}$`) }).first().waitFor()
}

async function command(text) {
  await page.keyboard.press('F1')
  await quick().fill(`>${text}`)
  await page.locator('.quick-input-list .monaco-list-row')
    .filter({ hasText: text }).first().click()
}

async function waitForSource(file, entry) {
  const filename = file.split('/').at(-1)
  frame = await until(`source blueprint ${entry || filename}`, async () => {
    for (const f of page.frames()) {
      const source = f.locator('.studio.source')
      if (!await source.isVisible().catch(() => false)) continue
      const fault = await source.locator('.source-error').textContent({ timeout: 50 }).catch(() => '')
      if (fault) throw Error(fault)
      const name = await source.locator('.source-file').textContent({ timeout: 50 }).catch(() => '')
      const selected = await source.locator('select[aria-label="蓝图"]').inputValue({ timeout: 50 }).catch(() => '')
      if (name === filename && (entry === null ? Boolean(selected) : selected === (entry || ''))) return f
    }
  }, 16000)
}

async function closePreviousEditors() {
  if (frame) {
    await command('Close All Editors')
    await until('previous project tabs closed', async () => await page.locator('.tabs-container .tab').count() === 0)
  }
}

async function openSource(file, entry) {
  await closePreviousEditors()
  const filename = file.split('/').at(-1)
  if (t2Workspace) {
    phase = `opening ${entry || filename} from the T2 project explorer`
    const row = (name, depth) => page.locator(`.explorer-viewlet .monaco-list-row${depth === undefined ? '' : `[aria-level="${depth}"]`}`)
      .filter({ has: page.getByText(name, { exact: true }) }).first()
    const directories = relative(workspace, dirname(file)).split(sep)
    const level = Number(await row(directories[0]).getAttribute('aria-level'))
    assert.ok(level > 0, 'could not resolve the Explorer folder depth')
    for (const [index, dir] of directories.entries()) {
      const folder = row(dir, level + index)
      if (await folder.getAttribute('aria-expanded') !== 'true') await folder.click()
    }
    await row(filename, level + directories.length).click()
  } else if (dirname(file) === workspace) {
    await page.locator('.explorer-viewlet .monaco-list-row')
      .filter({ has: page.getByText(filename, { exact: true }) }).click()
  } else {
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+p' : 'Control+p')
    await quick().fill(file)
    await page.locator('.quick-input-list .monaco-list-row').filter({ hasText: filename }).first().click()
  }
  if (!t2Workspace) await page.locator('.editor-actions .codicon-type-hierarchy').first().click()
  await waitForSource(file, entry)
}

async function pickSource(label) {
  const picker = control('定位源码节点')
  const id = await until(`node ${label} listed in blueprint`, () => picker.locator('option').evaluateAll(
    (options, label) => options.find(option => option.textContent.startsWith(`${label} · L`))?.value, label
  ))
  await picker.selectOption(id)
}

async function captureBlueprint(suffix, label, { focused = false } = {}) {
  let consecutive = 0
  try {
    await until(`stable visible canvas node ${label}`, async () => {
      const visible = await node(label).evaluate((n, focused) => {
        const canvas = n.closest('.canvas')?.getBoundingClientRect()
        const { left, right, top, bottom, width, height } = n.getBoundingClientRect()
        if (!canvas || getComputedStyle(n).visibility !== 'visible' || width <= 2 || height <= 2) return false
        if (!focused) return right > canvas.left && left < canvas.right && bottom > canvas.top && top < canvas.bottom
        return width >= 90 && left >= canvas.left && right <= canvas.right &&
          top >= canvas.top && bottom <= canvas.bottom &&
          Math.abs((left + right - canvas.left - canvas.right) / 2) <= 35 &&
          Math.abs((top + bottom - canvas.top - canvas.bottom) / 2) <= 35
      }, focused, { timeout: 500 }).catch(() => false)
      consecutive = visible ? consecutive + 1 : 0
      return consecutive >= 3
    }, 3200)
  } catch (error) {
    canvasFailures.push(`${suffix}: ${error.message}`)
    console.error(`${name}: ${canvasFailures.at(-1)}`)
  }
  await screenshot(suffix)
}

async function editField(label, from, to) {
  const input = control(label)
  await until(`initial ${label}=${from}`, async () => await input.inputValue() === from)
  await input.fill(to)
  await input.press('Enter')
}

async function save(file, expected) {
  // Editing a sidecar can open a tab and move the webview before the click.
  const button = tool('保存源码')
  let previous
  await until('unsaved source and stable save button', async () => {
    const bounds = await button.boundingBox()
    const ready = bounds && await button.isEnabled() &&
      await frame.locator('.studio.source[aria-busy="false"] footer').getByText('未保存', { exact: true }).isVisible()
    const stable = ready && previous?.x === bounds.x && previous?.y === bounds.y
    previous = ready ? bounds : undefined
    return stable
  })
  await button.click()
  await until(`saved ${file.split('/').at(-1)}`, () => read(file) === expected)
  await frame.locator('.studio.source[aria-busy="false"] footer').getByText('已同步', { exact: true }).waitFor()
}

async function chooseFile(file) {
  await quick().waitFor()
  await quick().fill(file)
  await quick().press('Enter')
}

async function loadTrace(file, player, frameCount) {
  await tool('打开执行轨迹').click()
  await chooseFile(file)
  // A stopped live recording remains visible until the new tape is loaded.
  await trace().locator('.scrub').getByText(`1 / ${frameCount}`, { exact: true }).waitFor()
  const playerSelect = trace().getByLabel('球员', { exact: true })
  if (await playerSelect.count()) {
    await playerSelect.selectOption(player)
    assert.equal(await playerSelect.inputValue(), player)
  } else {
    const label = player === 'Python' ? player : `#${player}`
    await trace().locator('.dock-head').getByText(label, { exact: true }).waitFor()
  }
}

async function exerciseStandalone(file) {
  phase = 'standalone Python node default parameter'
  await openSource(file)
  const definition = frame.locator('.definitions button.definition[aria-pressed="true"]').filter({ hasText: 'Scale' })
  await definition.waitFor()
  await frame.locator('.inspector').getByText('函数定义').waitFor()
  await frame.locator('.inspect-name').filter({ hasText: /^Scale$/ }).waitFor()
  await frame.locator('.inspector .row').filter({ hasText: /^steps\s*int$/ }).waitFor()
  await editField('gain', '2', '2.5')
  const expected = standalone.replace('gain: float = 2.0', 'gain: float = 2.5')
  await save(file, expected)
  await editField('steps', '4', '8.0000000000000001')
  await frame.getByRole('alert').filter({ hasText: '请输入十进制整数' }).waitFor()
  assert.equal(await tool('保存源码').isDisabled(), true)
  assert.equal(read(file), expected)
  await control('steps').press('Escape')
  assert.equal(await control('steps').inputValue(), '4')
  await screenshot('python-standalone')
  console.log(`${name}: standalone Python defaults saved, decimal integer input rejected`)
}

async function exercisePython(file, recording) {
  phase = 'Python trace from the original trusted striker example'
  const original = read(file)
  await openSource(file, 'striker')
  await tool('Split').click()
  await loadTrace(recording, 'Python', 1)
  await trace().getByText(/实录.*源码一致/).waitFor()
  await tool('单步节点').click()
  await event('entry').and(trace().locator('[aria-pressed="true"]')).waitFor()
  await tool('单步节点').click()
  await frame.locator('.block.current').filter({ hasText: 'Ball distance' }).waitFor()
  await captureBlueprint('python-recording', 'Ball distance', { focused: true })
  await trace().getByRole('button', { name: /Send intent/ }).click()
  await page.locator('.monaco-editor .view-line').filter({ hasText: 'return intent(action)' }).first().waitFor()
  await captureBlueprint('python-source-location', 'Send intent', { focused: true })
  await tool('关闭轨迹').click()

  phase = 'Python parameter save and undo'
  await graph().selectOption('choose_action')
  await node('In shooting range').click()
  const initial = 'radius=0.65'
  const newValue = 'radius=1.5'
  const updated = original.replace(initial, newValue)
  assert.notEqual(updated, original)
  await editField('radius', '0.65', '1.5')
  await save(file, updated)
  await captureBlueprint('python-parameter', 'In shooting range')
  await tool('撤销').click()
  await until('undo restored Python parameter', async () => await control('radius').inputValue() === '0.65')
  await save(file, original)

  phase = 'Python pin rewiring, node insertion and external refresh'
  await graph().selectOption('striker')
  await pickSource('Ball distance')
  await control('连接 y').selectOption({ label: 'ball_x' })
  const rewired = original.replace('ball_distance(ball_x, ball_y)', 'ball_distance(ball_x, ball_x)')
  assert.notEqual(rewired, original)
  await save(file, rewired)
  await graph().selectOption('choose_action')
  await node('In shooting range').click()
  await control('插入 distance').selectOption('add_margin')
  const inserted = rewired.replace('    close = in_range(distance, radius=0.65)',
    '    add_margin_result = add_margin(distance=distance)\n    close = in_range(add_margin_result, radius=0.65)')
  assert.notEqual(inserted, rewired)
  await save(file, inserted)
  await captureBlueprint('python-wiring', 'Add safety margin')

  atomicEdit(file, inserted.replace(initial, 'radius=1.8'))
  await pickSource('In shooting range')
  await until('external Python change updated the blueprint', async () => await control('radius').inputValue() === '1.8')
  assert.equal(read(file), inserted.replace(initial, 'radius=1.8'))
  await captureBlueprint('python-refresh', 'In shooting range')
  phase = 'filtering and inserting a standard node'
  if (!await control('搜索节点').isVisible()) await tool('节点库').click()
  await control('节点来源').selectOption('standard')
  await control('节点类型').selectOption('pure')
  await frame.locator('.source-library-row .asset').filter({ hasText: 'Clamp' }).click()
  await control('插入所选节点的输入').selectOption('distance')
  const changed = inserted.replace(initial, 'radius=1.8')
    .replace('import brain as br', 'import brain as br\nfrom brain.std import clamp')
    .replace('    close = in_range(add_margin_result,', '    clamp_result = clamp(value=add_margin_result, lower=0.0, upper=1.0)\n    close = in_range(clamp_result,')
  await save(file, changed)
  await pickSource('Clamp')
  await captureBlueprint('standard-clamp', 'Clamp')
  phase = 'bypass a standard node, undo and drag it back onto the consumer'
  const bypassed = inserted.replace(initial, 'radius=1.8')
  await tool('删除节点并接回首个输入').click()
  await save(file, bypassed)
  await tool('撤销').click()
  await save(file, changed)
  await pickSource('Clamp')
  await tool('删除节点并接回首个输入').click()
  await save(file, bypassed)
  await tool('Blueprint').click()
  await pickSource('In shooting range')
  if (!await control('搜索节点').isVisible()) await tool('节点库').click()
  await node('In shooting range').hover()
  await frame.locator('.source-library-row .asset').filter({ hasText: 'Clamp' }).dragTo(node('In shooting range'))
  await save(file, changed)
  console.log(`${name}: Python real trace, parameter, save/undo, rewire, insert and external refresh OK`)
}

async function exercisePythonRuntime(file) {
  phase = 'Python Offline runtime input and confirmation'
  await openSource(file, 'striker')
  const target = control('运行目标')
  assert.deepEqual(await target.locator('option').allTextContents(), ['Offline', 'Booster', 'ROS 2'])
  assert.equal(await target.inputValue(), 'offline')
  await tool('启动调试').click()
  const input = page.locator('.quick-input-widget').filter({ hasText: '参数对象或连续帧数组' }).locator('input')
  await input.waitFor()
  const defaults = JSON.parse(await input.inputValue())
  assert.deepEqual(defaults, { ball_x: 0.3, ball_y: 0.2, visible: true })
  await input.fill(JSON.stringify([defaults, { ...defaults, ball_x: 2 }, { ...defaults, visible: false }]))
  await input.press('Enter')
  const dialog = page.locator('.monaco-dialog-box').filter({ hasText: '启动 striker' })
  await dialog.waitFor()
  await screenshot('python-runtime-confirmation')
  await dialog.getByRole('button', { name: '启动调试', exact: true }).click()

  phase = 'Python Offline real process result and execution path'
  const status = frame.getByRole('status', { name: '运行状态' })
  await status.getByText('已结束', { exact: false }).waitFor({ timeout: 20000 })
  assert.match(await status.innerText(), /3 帧/)
  await trace().getByText(/实录.*源码一致/).waitFor()
  await trace().locator('.scrub').getByText('3 / 3', { exact: true }).waitFor()
  const output = frame.locator('.source-result')
  await frame.locator('.inspector .tabs').getByText('属性', { exact: true }).click()
  if (!await output.locator('pre').isVisible()) await output.locator('summary').click()
  const seen = []
  for (const [i, expected] of ['Search', 'Chase', 'Shoot'].entries()) {
    await until(`runtime frame result ${expected}`, async () => JSON.parse(await output.locator('pre').textContent()) === expected)
    seen.push([await tick().textContent(), expected])
    if (i < 2) await tool('上一帧').click()
  }
  await frame.locator('.block.current').waitFor()
  await frame.locator('.block.executed').filter({ hasText: 'Ball distance' }).waitFor()
  await frame.locator('.inspector .tabs').getByText('调试器', { exact: true }).click()
  await frame.getByText('帧观察', { exact: true }).first().click()
  await screenshot('python-runtime-frames')
  console.log(`${name}: Python Offline checked starter input, three hash-verified frames ${JSON.stringify(seen)}, and ended process status`)
}

async function exerciseXml(file) {
  phase = 'XML blackboard port and sibling ordering'
  const original = read(file)
  await openSource(file, 'Striker')
  await graph().selectOption('Approach')
  const policy = node('ChasePolicy')
  await policy.click()
  await frame.locator('.inspector').getByText('端口与黑板', { exact: true }).waitFor()
  await sourceJump(frame.locator('.inspector')).click()
  await expectSourceDefinition(file, '<ChasePolicy target="{ball}"')
  await editField('target', '{ball}', '{tracked_ball}')
  const withPort = original.replace('<ChasePolicy target="{ball}" />', '<ChasePolicy target="{tracked_ball}" />')
  assert.notEqual(withPort, original)
  await save(file, withPort)
  await captureBlueprint('xml-port', 'ChasePolicy')

  const first = '<ChasePolicy target="{tracked_ball}" />'
  const second = '<Chase target="{ball}" vx_limit="1.2" distance="0.3" />'
  const swapped = withPort.replace(first, '\0').replace(second, first).replace('\0', second)
  assert.notEqual(swapped, withPort)
  await tool('下移节点').click()
  await save(file, swapped)
  await until('graph reordered siblings', async () => {
    const labels = await frame.locator('.block-title strong').allTextContents()
    return labels.includes('Chase') && labels.indexOf('Chase') < labels.indexOf('ChasePolicy')
  })
  await captureBlueprint('xml-reorder', 'Chase')
  console.log(`${name}: XML blackboard port and sibling reordering OK`)
}

async function prepareGraphLinks(root) {
  const registry = '.brain-studio/graphs.json'
  let main, entry, subtree, subtreeId, fromClick, fromDoubleClick, policies, modern
  if (root) {
    const modernTrees = 'src/brain/src/behaviortree'
    modern = existsSync(join(root, modernTrees, 'game.xml'))
    const trees = modern ? modernTrees : 'src/brain/behavior_trees'
    main = join(workspace, trees, 'game.xml')
    entry = 'MainTree'
    subtree = join(workspace, trees, 'subtrees/subtree_striker_play.xml')
    subtreeId = 'StrikerPlay'
    cpSync(join(root, trees), join(workspace, trees), { recursive: true })
    const bindings = JSON.parse(read(copy(join(root, registry), registry))).bindings
    const layout = await discoverPolicies(root)
    assert.ok(layout, 'T2_GRAPH_NAV_ROOT must contain the native graph project')
    policies = layout.policies
    const files = new Set([...policies.flatMap(({ source, stub }) => stub ? [source, stub] : [source]),
      ...(layout.projectStubs ?? [])])
    for (const path of files) copy(join(root, path), path)
    if (modern) {
      const cpp = 'src/brain/src/node/cpp'
      cpSync(join(root, cpp), join(workspace, cpp), { recursive: true })
      const scoring = 'src/brain/native/strategy/pass/receiver_scoring.h'
      copy(join(root, scoring), scoring)
    }
    const wiring = 'src/brain/cmake/policy_graphs.cmake'
    copy(join(root, wiring), wiring)
    fromClick = { node: 'StrikerDecide', ...bindings.StrikerDecide }
    fromDoubleClick = { node: 'ChasePolicy', ...bindings.ChasePolicy }
  } else {
    main = join(workspace, 'navigation.xml')
    entry = 'Main'
    subtree = join(workspace, 'tree.xml')
    subtreeId = 'Striker'
    fromClick = { node: 'Decide', source: 'striker.py', graph: 'choose_action' }
    fromDoubleClick = { node: 'TrackBall', source: 'striker.py', graph: 'striker' }
    writeFileSync(main, '<root><include path="tree.xml"/><BehaviorTree ID="Main"><SubTree ID="Striker"/></BehaviorTree></root>')
    mkdirSync(join(workspace, dirname(registry)), { recursive: true })
    writeFileSync(join(workspace, registry), JSON.stringify({
      version: 1, bindings: Object.fromEntries([fromClick, fromDoubleClick].map(({ node, ...binding }) => [node, binding]))
    }))
  }
  return { root, main, entry, subtree, subtreeId, fromClick, fromDoubleClick, policies, modern }
}

async function exerciseGraphLinks({ root, main, entry, subtree, subtreeId, fromClick, fromDoubleClick, policies, modern }) {
  phase = 'XML subtree to registered Python blueprint'
  const openSubtree = async () => {
    await openSource(main, entry)
    await pickSource(`SubTree · ${subtreeId}`)
    await node(`SubTree · ${subtreeId}`).locator('.go-sub').click()
    await waitForSource(subtree, subtreeId)
  }
  const readableStart = () => until('Python graph entry framed at readable zoom', async () => {
    const zoom = parseInt(await tool('原始大小').textContent())
    const start = await frame.locator('.react-flow__node[data-id="entry"]').boundingBox()
    const canvas = await frame.locator('.canvas').boundingBox()
    return zoom >= 75 && start && canvas &&
      start.x >= canvas.x && start.x + start.width <= canvas.x + canvas.width &&
      start.y >= canvas.y && start.y + start.height <= canvas.y + canvas.height
  })
  if (root) {
    const opened = []
    for (const { name: policy, source } of policies) {
      await openSource(join(workspace, source), null)
      await readableStart()
      opened.push(`${policy}:${await graph().inputValue()}`)
      await screenshot(`t2-direct-${policy}`)
    }
    console.log(`${name}: opened ${opened.length} Python blueprints from the Explorer: ${opened.join(', ')}`)
  }
  await openSubtree()
  await pickSource(fromClick.node)
  const anchor = node(fromClick.node)
  const button = anchor.getByRole('button', { name: '打开 Python 蓝图' })
  await button.waitFor()
  await sourceJump(anchor).click()
  await expectSourceDefinition(fromClick.source, `def ${fromClick.graph}(`)
  assert.equal(await graph().inputValue(), subtreeId)
  assert.equal(await anchor.locator('.block.picked').count(), 1)
  await captureBlueprint('xml-python-link', fromClick.node, { focused: true })
  await button.click()
  await waitForSource(join(workspace, fromClick.source), fromClick.graph)
  await readableStart()
  await screenshot('xml-python-opened')
  if (root) {
    phase = 'saving the same StrikerDecide edit as the isolated MainTree control'
    const file = join(workspace, fromClick.source)
    const original = read(file)
    const call = 'choice("Chase", "ball_outside_close_control_range")'
    const line = original.split('\n').findIndex(text => text.includes(call)) + 1
    assert.ok(line)
    await control('定位源码节点').selectOption(`call:${line}`)
    const action = control('action')
    assert.equal(await action.locator('option:checked').textContent(), 'Chase')
    await action.selectOption({ label: 'Find' })
    await save(file, original.replace(call, call.replace('"Chase"', "'Find'")))
    await until('saved action stays visible at readable zoom', async () => {
      const picked = frame.locator(`.react-flow__node[data-id="call:${line}"] .block.picked`)
      const bounds = await picked.boundingBox()
      const canvas = await frame.locator('.canvas').boundingBox()
      return bounds && canvas && bounds.width >= 150 && bounds.x >= canvas.x && bounds.y >= canvas.y &&
        bounds.x + bounds.width <= canvas.x + canvas.width && bounds.y + bounds.height <= canvas.y + canvas.height
    })
    await screenshot('xml-python-edited')
    console.log(`${name}: T2 workspace auto-opened Python and XML; only StrikerDecide call:${line} changed`)
  }

  if (modern) {
    phase = 'T2 native definition from the canvas and project node library'
    const native = 'src/brain/src/node/cpp/striker_nodes.h'
    await graph().selectOption('decide_shot')
    const label = 'Shot ready before front check?'
    await pickSource(label)
    await sourceJump(node(label)).click()
    await expectSourceDefinition(native, 'inline bool striker_shot_ready(')
    assert.equal(await graph().inputValue(), 'decide_shot')

    if (!await control('搜索节点').isVisible()) await tool('节点库').click()
    await control('搜索节点').fill('shared receiver_distance')
    const shared = frame.locator('.source-library-row').filter({ hasText: 'Distance to target' })
    await shared.getByText('共享', { exact: true }).waitFor()
    await sourceJump(shared).click()
    await expectSourceDefinition('src/brain/native/strategy/pass/receiver_scoring.h', 'inline double distance(')
    await screenshot('t2-project-node-definition')

    phase = 'inserting a shared C++ node from the project library into the selected T2 call'
    await control('搜索节点').fill('shared receiver_rule')
    await frame.locator('.source-library-row .asset').filter({ hasText: 'Rule score' }).click()
    const insert = control('插入所选节点的输入')
    await insert.selectOption('ball_range')
    const file = join(workspace, fromClick.source)
    const before = read(file)
    const anchor = 'from node.striker_nodes import striker_uses_zone_votes, striker_zone_vote_passes\n'
    const call = '    if not striker_shot_ready(shoot_enabled, keeping, ball_range,'
    assert.ok(before.includes(anchor) && before.includes(call))
    await save(file, before.replace(anchor, anchor + 'from node.receiver_nodes import receiver_rule\n')
      .replace(call, '    receiver_rule_result = receiver_rule(distance=ball_range)\n' +
        call.replace('ball_range', 'receiver_rule_result')))
    await pickSource('Rule score')
    await frame.locator('.inspector .source-origin').getByText('node.receiver_nodes', { exact: true }).waitFor()
    if (await control('搜索节点').isVisible()) await control('搜索节点').fill('')
    console.log(`${name}: T2 canvas and project library opened C++ definitions; the shared node was inserted with its import`)
  }

  if (root) {
    phase = 'returning to the open StrikerPlay tab after a Python edit'
    await page.locator('.tabs-container .tab').filter({ hasText: 'subtree_striker_play.xml' }).click()
    await waitForSource(subtree, subtreeId)
  } else await openSubtree()
  await pickSource(fromDoubleClick.node)
  await node(fromDoubleClick.node).locator('.block-title strong').dblclick()
  await waitForSource(join(workspace, fromDoubleClick.source), fromDoubleClick.graph)
  await readableStart()
  if (!root) {
    await pickSource('choose_action')
    await node('choose_action').locator('.go-sub').click()
    await until('Python internal subgraph', async () => await graph().inputValue() === 'choose_action')
  }
  await screenshot('xml-python-double-click')
  console.log(`${name}: ${entry} → ${subtreeId} → ${fromClick.graph} (button), ${fromDoubleClick.graph} (double-click)`)
}

async function exerciseBooster([root, recording]) {
  phase = 'official Booster Python project and live chase/kick'
  const originalPlayer = join(root, 'src/player.py')
  const originalParams = join(root, 'src/param.py')
  const player = copy(originalPlayer, 'src/player.py')
  const params = copy(originalParams, 'src/param.py')
  const tape = copy(recording, 'booster-source.jsonl')
  const playerBytes = readFileSync(player)
  const paramBytes = readFileSync(params)
  await openSource(player, 'Player.attack')
  const frames = read(tape).trim().split(/\r?\n/)
  const [first, second] = frames
  assert.deepEqual([first, second].map(line => JSON.parse(line).tick), [1, 2])
  const liveTape = join(workspace, 'booster-live.jsonl')
  writeFileSync(liveTape, first + '\n')
  await tool('跟随执行轨迹').click()
  await chooseFile(liveTape)
  await trace().getByText(/跟随.*源码一致/).waitFor()
  await event('chase').waitFor()
  assert.equal(await tick().textContent(), '1')
  appendFileSync(liveTape, second + '\n')
  await event('kick').waitFor()
  assert.equal(await tick().textContent(), '2')
  await captureBlueprint('official-live', '发起踢球 · kick')
  await tool('停止跟随').click()
  await tool('跟随执行轨迹').waitFor()
  await trace().getByText(/实录.*源码一致/).waitFor()
  assert.equal(await tick().textContent(), '2')

  phase = 'recorded Booster chase/kick'
  await loadTrace(tape, '1', frames.length)
  await event('chase').waitFor()
  assert.equal(await tick().textContent(), '1')
  assert.match(await event('chase').innerText(), /walk_to|chase/i)
  await event('chase').click()
  await frame.locator('.block.current').filter({ hasText: 'walk_to' }).waitFor()
  await captureBlueprint('official-chase', '追到球后 · walk_to')
  await tool('下一帧').click()
  await event('kick').waitFor()
  assert.equal(await tick().textContent(), '2')
  assert.equal(await event('chase').count(), 0)
  await event('kick').click()
  await frame.locator('.block.current').filter({ hasText: 'kick' }).waitFor()
  await captureBlueprint('official-kick', '发起踢球 · kick')

  phase = 'Booster parameter write preserves player.py and upstream files'
  const before = paramBytes.toString('utf8')
  const match = /^(KICK_ENTER_M\s*=\s*)(\d+(?:\.\d+)?)/m.exec(before)
  assert.ok(match, 'expected literal KICK_ENTER_M in official param.py')
  const next = '1.75'
  assert.notEqual(match[2], next)
  const updated = before.replace(match[0], match[1] + next)
  await pickSource('进入或保持踢球？')
  await editField('KICK_ENTER_M', String(Number(match[2])), next)
  await save(params, updated)
  assert.deepEqual(readFileSync(player), playerBytes)
  assert.deepEqual(readFileSync(originalPlayer), playerBytes)
  assert.deepEqual(readFileSync(originalParams), paramBytes)
  await captureBlueprint('official-param', '进入或保持踢球？')
  console.log(`${name}: official Player.attack, live append/stop, player 1 chase → kick, write only param.py OK`)
}

async function openT2Blueprint(source) {
  const subtree = 'subtrees/subtree_striker_play.xml'
  const file = copy(source, subtree)
  if (t2MainTree) {
    phase = 'T2 main tree navigates to included StrikerPlay'
    const main = copy(t2MainTree, 'game.xml')
    for (const name of ['cam_find_and_track_ball', 'find_ball', 'goal_keeper_play', 'locate', 'auto_standup_and_locate']) {
      const relative = `subtrees/subtree_${name}.xml`
      copy(join(dirname(t2MainTree), relative), relative)
    }
    await openSource(main, 'MainTree')
    await pickSource('SubTree · StrikerPlay')
    const external = frame.locator('.inspector .go-sub').filter({ hasText: /^StrikerPlay$/ })
    await external.click()
    await waitForSource(file, 'StrikerPlay')
    await captureBlueprint('t2-subtree-navigation', 'ChasePolicy')
    console.log(`${name}: T2 MainTree opened the included StrikerPlay blueprint`)
  } else {
    await openSource(file, 'StrikerPlay')
  }
  return file
}

async function exerciseRuntimeGuide() {
  phase = 'packaged local source blueprint runtime guide'
  await command('EFC Studio: 打开本地指南')
  const guide = '源码蓝图运行与调试'
  const picker = page.locator('.quick-input-widget').filter({ hasText: 'EFC Studio · 本地指南' })
  await picker.getByText(guide, { exact: true }).click()
  const preview = await until('locally packaged Markdown preview', async () => {
    for (const view of page.frames()) {
      if (await view.getByRole('heading', { name: guide, exact: true }).isVisible().catch(() => false)) return view
    }
  })
  await preview.getByRole('heading', { name: '先跑三帧', exact: true }).waitFor()
  await screenshot('runtime-guide')
  console.log(`${name}: packaged local runtime guide opened in Markdown preview`)
}

async function exerciseT2([source, recording]) {
  phase = 'T2 player 2 fallback timeline and single step'
  const file = await openT2Blueprint(source)
  await tool('Split').click()
  phase = 'T2 player 2 fallback timeline and single step'
  const tape = copy(recording, 'teacher_117_2_85613.jsonl')
  const original = readFileSync(file)
  const frames = read(tape).trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(row => row.kind === 'frame')
  const rows = frames.filter(row => String(row.observation?.player_id) === '2')
  const index = rows.findIndex(row => row.tick === 100)
  assert.ok(index >= 0, 'teacher recording must contain player 2 at tick 100')
  const leaves = rows[index].post_bt.leaves
  const fallback = leaves.findIndex(leaf => leaf.name === 'ChasePolicy')
  assert.deepEqual(leaves.slice(fallback, fallback + 2).map(({ name, status }) => [name, status]),
    [['ChasePolicy', 3], ['Chase4', 2]])
  await loadTrace(tape, '2', frames.length)
  const slider = trace().getByLabel('轨迹帧', { exact: true })
  await slider.press('Home')
  for (let i = 0; i < index; i++) await slider.press('ArrowRight')
  await until('teacher trace reached tick 100', async () => await tick().textContent() === '100')
  assert.equal(await slider.inputValue(), String(index))
  const buttons = trace().locator('.trace-events button[data-node]')
  const labels = await buttons.allTextContents()
  const policy = labels.findIndex(text => text.includes('ChasePolicy'))
  assert.ok(policy >= 0, 'ChasePolicy appeared in the imported T2 events')
  assert.match(labels[policy], /ChasePolicy.*FAILURE/s)
  assert.match(labels[policy + 1] || '', /Chase4.*SUCCESS/s)
  await buttons.nth(policy).click()
  await frame.locator('.block.current').filter({ hasText: 'ChasePolicy' }).waitFor()
  await page.locator('.monaco-editor .view-line').filter({ hasText: '<ChasePolicy' }).first().waitFor()
  await captureBlueprint('t2-policy-failure', 'ChasePolicy', { focused: true })
  await tool('单步节点').click()
  await frame.locator('.block.current').filter({ hasText: 'Chase4' }).waitFor()
  await captureBlueprint('t2-chase4-success', 'Chase4', { focused: true })
  assert.deepEqual(readFileSync(file), original)
  assert.deepEqual(readFileSync(source), original)
  console.log(`${name}: T2 player 2 tick 100 ChasePolicy FAILURE → Chase4 SUCCESS OK`)
}

async function createExample(id) {
  await closePreviousEditors()
  await command('EFC Studio: 创建示例工程')
  await page.locator('.quick-input-list .monaco-list-row').filter({ hasText: id }).first().click()
  await until('opened folder picker at the test workspace', async () => (await quick().inputValue()).startsWith(workspace))
  await chooseFile(workspace + sep)
  return join(workspace, `efc-studio-${id}`)
}

async function exerciseNewProject() {
  const activity = page.locator('.activitybar [aria-label^="EFC Studio"]').first()
  const create = page.getByRole('button', { name: '新建项目', exact: true })
  const pickTemplate = label => page.locator('.quick-input-list .monaco-list-row').filter({ hasText: label }).click()
  const project = '球队练习'
  const protectedFile = join(workspace, project, 'main.py')

  phase = 'opening the EFC Studio entry point from an empty window'
  await activity.click()
  await screenshot('empty-studio')
  await create.click()
  await pickTemplate('空白 Python 蓝图')
  await quick().fill('../escape')
  await page.getByText('请输入可用的文件夹名称', { exact: false }).first().waitFor()
  await quick().press('Escape')
  assert.equal(existsSync(join(tmp, 'escape')), false)

  phase = 'rejecting a project path already in use'
  mkdirSync(dirname(protectedFile))
  writeFileSync(protectedFile, '# keep me\n')
  await command('EFC Studio: 新建项目')
  await pickTemplate('Python 足球示例')
  await quick().fill(project)
  await quick().press('Enter')
  await page.getByText('EFC Studio · 新建项目 (3/3) · 选择父文件夹', { exact: true }).waitFor()
  await chooseFile(workspace + sep)
  await page.getByText(/项目路径已存在，未覆盖/).first().waitFor()
  assert.equal(read(protectedFile), '# keep me\n')
  assert.deepEqual(readdirSync(dirname(protectedFile)), ['main.py'])

  phase = 'creating a project and saving a blueprint edit'
  const output = join(workspace, '我的蓝图')
  const source = join(output, 'main.py')
  await create.click()
  await pickTemplate('空白 Python 蓝图')
  await quick().fill('我的蓝图')
  await quick().press('Enter')
  await page.getByText('EFC Studio · 新建项目 (3/3) · 选择父文件夹', { exact: true }).waitFor()
  await chooseFile(workspace + sep)
  await until('the starter project to be created', () => existsSync(join(output, '.efc-studio.json')))
  await waitForSource(source, 'decide')
  assert.ok(page.url().includes('workbench'))
  assert.equal((await frame.locator('.brand').innerText()).trim(), 'EFC Studio')
  assert.equal(await tool('Blueprint').getAttribute('aria-pressed'), 'true')
  await pickSource('Return')
  await control('返回常量').fill('1.25')
  await tool('设为返回值').click()
  await save(source, read(join(repo, 'vscode/templates/python-starter/main.py')).replace('return value', 'return 1.25'))
  await screenshot('new-project')
  console.log(`${name}: empty-window activity bar and command palette, invalid names, conflict protection and blueprint write-back OK`)
  if (labSkillsOnly) await exerciseLabSkills(output)
}

async function exerciseLabSkills(output) {
  phase = 'using the Training Center for external Lab skills'
  await command('EFC Studio: 打开训练中心')
  const center = await until('training center', async () => {
    for (const host of page.frames()) if (await host.locator('#skills-view').isVisible().catch(() => false)) return host
  })
  await center.getByRole('button', { name: '球队技能', exact: true }).click()
  const importer = center.getByRole('button', { name: '导入技能包', exact: true })
  await importer.click()
  await quick().press('Escape')
  await importer.click()
  const packagePath = resolve(env.EFC_LAB_TEST_SKILL_PACKAGE)
  const { name: skillName, policy } = JSON.parse(read(join(packagePath, 'manifest.json')))
  await chooseFile(packagePath + sep)
  await page.getByRole('button', { name: '加载可信技能包', exact: true }).click()
  await center.getByText('1 个已导入技能', { exact: true }).waitFor({ timeout: 25000 })
  assert.equal(await center.locator('#skill-select option').first().innerText(), `${skillName} · ${policy.sha256.slice(0, 12)}`)
  await center.getByRole('button', { name: '绑定蓝方 1 号', exact: true }).click()
  const team = join(output, 'team.json')
  await chooseFile(team)
  await until('a real team.json', () => existsSync(team), 16000)
  assert.equal(JSON.parse(read(team)).players.blue_1.skills.walk.sha256, policy.sha256)
  await center.locator('#skill-seconds').fill('1')
  await center.getByRole('button', { name: '试跑最近装队', exact: true }).click()
  const report = center.getByRole('button', { name: '打开试跑报告', exact: true })
  await until('the Arena trial report', async () => {
    if (await report.isVisible()) return true
    if (await center.locator('#skill-job-status').getAttribute('data-status') === 'failed')
      throw Error(await center.locator('#skill-job-result').innerText())
  }, 50000)
  assert.match(await center.locator('#skill-job-result').innerText(), /策略执行 [1-9]/)
  await screenshot('training-lab-skills')
  await report.click()
  await page.locator('.tabs-container .tab').filter({ hasText: 'match.json' }).waitFor()
  console.log(`${name}: real Lab skill imported, bound, trialed in Arena, and report opened from the same panel`)
}

function prepareTeamProject() {
  mkdirSync(join(workspace, 'robot app'))
  writeFileSync(join(workspace, 'robot app/task.cjs'), `
const { writeFileSync } = require('node:fs')
const [option] = process.argv.slice(2)
writeFileSync('result.json', JSON.stringify({ cwd: process.cwd(), option }))
if (option === 'run') setInterval(() => {}, 1000)
`)
  writeFileSync(join(workspace, 'efc.yaml'), `version: 1
name: Team Project Smoke
components:
  perception: .
  brain: striker.py
  models: missing-models
  robot: robot app
tasks:
  build:
    cwd: robot app
    argv: [${JSON.stringify(process.execPath)}, task.cjs, build]
  package:
    cwd: robot app
    argv: [${JSON.stringify(process.execPath)}, task.cjs, '--platform={platform}']
  run:
    cwd: robot app
    argv: [${JSON.stringify(process.execPath)}, task.cjs, run]
`)
}

async function exerciseTeamProject() {
  const result = join(workspace, 'robot app/result.json')
  const text = label => page.getByText(label, { exact: true }).first()
  phase = 'opening a Team Project from the EFC Studio activity bar'
  await page.locator('.activitybar [aria-label^="EFC Studio"]').first().click()
  await text('Team Project Smoke').waitFor()
  for (const component of ['Perception', 'Brain', 'Motion', 'Models', 'Robot'])
    await text(component).waitFor()
  for (const task of ['Build', 'Package', 'Run', 'Play', 'Deploy', 'Publish'])
    await text(task).waitFor()
  assert.equal(existsSync(result), false)
  const publish = text('Publish').locator('xpath=ancestor::*[contains(@class,"monaco-list-row")][1]')
  await publish.getByText('未配置', { exact: true }).waitFor()
  await screenshot('team-project')

  phase = 'running the configured Build and Package commands from the activity bar'
  await text('Build').click()
  await until('Build writes to the manifest cwd', () => existsSync(result) && JSON.parse(read(result)).option === 'build')
  await page.getByText(/Build 已完成.*退出码 0/).first().waitFor()
  assert.equal(JSON.parse(read(result)).cwd, realpathSync(join(workspace, 'robot app')))
  await text('Package').click()
  await page.locator('.quick-input-list .monaco-list-row').filter({ hasText: 'linux/amd64' }).click()
  await until('Package receives the chosen architecture', () => JSON.parse(read(result)).option === '--platform=linux/amd64')
  await page.getByText(/Package 已完成.*退出码 0/).first().waitFor()

  phase = 'cancelling the local Run task'
  await text('运行本地虚拟机器人').waitFor()
  await text('Run').click()
  await until('Run starts', () => JSON.parse(read(result)).option === 'run')
  await text('正在执行 · 点击取消').waitFor()
  await text('Run').click()
  await until('Run returns to available state', async () =>
    await text('运行本地虚拟机器人').isVisible() && !await text('正在执行 · 点击取消').isVisible())
  console.log(`${name}: Team Project components, explicit Build, OCI platform argv, missing Publish and local cancellation OK`)
}

async function exerciseCreateExample(examples) {
  phase = 'creating the packaged Python example from the command palette'
  const target = await createExample('python-source')
  const python = join(target, 'striker.py')
  await until('packaged Python and XML were created', () => existsSync(python) && existsSync(join(target, 'tree.xml')))
  assert.deepEqual(readFileSync(python), readFileSync(join(examples, 'striker.py')))
  assert.deepEqual(readFileSync(join(target, 'tree.xml')), readFileSync(join(examples, 'tree.xml')))
  await waitForSource(python, 'striker')
  assert.equal(await tool('Blueprint').getAttribute('aria-pressed'), 'true')
  assert.equal(await page.locator('.monaco-editor[data-uri$="/striker.py"]:visible').count(), 0)
  await tool('编译').click()
  await frame.getByText('Python 字节码编译通过').waitFor()
  await screenshot('workbench')
  await tool('Split').click()
  await page.locator('.monaco-editor .view-line').filter({ hasText: 'def ball_distance' }).first().waitFor()
  await tool('Blueprint').click()
  await page.locator('.monaco-editor[data-uri$="/striker.py"]:visible').waitFor({ state: 'hidden' })
  await graph().selectOption('choose_action')
  assert.equal(await graph().inputValue(), 'choose_action')
  await captureBlueprint('created-example', 'In shooting range')
  console.log(`${name}: created packaged python-source example and opened source/blueprint split`)
}

async function exerciseCpp() {
  phase = 'creating the packaged C++ example and opening both source files'
  const target = await createExample('cpp-source')
  const examples = join(repo, 'vscode/examples/cpp-source')
  const source = join(target, 'decision.py')
  const cpp = join(target, 'football.cpp')
  const binding = join(target, 'football_nodes.py')
  await page.locator('.tabs-container .tab').filter({ hasText: /^football\.cpp$/ }).waitFor()
  await page.locator('.tabs-container .tab').filter({ hasText: /^decision\.py$/ }).waitFor()
  await page.locator('.monaco-editor .view-line').filter({ hasText: 'BRAIN_NODE_LIBRARY' }).first().waitFor()
  await page.locator('.monaco-editor .view-line').filter({ hasText: 'from football_nodes import' }).first().waitFor()
  assert.deepEqual(readdirSync(target).sort(), ['README.md', 'decision.py', 'football.cpp'])
  const original = read(source)
  const originalCpp = read(cpp)
  assert.equal(original, read(join(examples, 'decision.py')))
  assert.equal(originalCpp, read(join(examples, 'football.cpp')))
  await screenshot('cpp-sources')

  phase = 'manually compiling the example and recording the C++ call'
  const python = env.SOURCE_IDE_TRACE_PYTHON || env.SOURCE_IDE_PYTHON || 'python3'
  const options = { cwd: target, env: { ...env, PYTHONPATH: repo }, encoding: 'utf8', timeout: 30000 }
  execFileSync(python, ['-B', '-m', 'brain.cpp', 'build', 'football.cpp'], options)
  const bindingSource = read(binding)
  assert.match(bindingSource, /^# Generated by brain\.cpp v1/)

  function record(filename, action, radius) {
    const file = join(target, filename)
    const text = execFileSync(python, ['-B', 'decision.py'], options)
    const recording = JSON.parse(text)
    assert.equal(recording.result, action)
    assert.match(recording.sourceHash, /^[a-f0-9]{64}$/)
    const call = recording.events.find(event => event.function === 'can_shoot')
    assert.deepEqual(call?.inputs, { distance: 1.2, radius })
    assert.equal(call.output, action === 'Shoot')
    writeFileSync(file, text)
    return { file, call, action, hash: recording.sourceHash }
  }
  const before = record('before.json', 'Chase', 0.65)

  async function replay(recording, suffix) {
    await loadTrace(recording.file, 'Python', 1)
    await trace().getByText(/实录.*源码一致/).waitFor()
    await event(recording.call.node).getByText('In shooting range', { exact: false }).click()
    const values = frame.locator('.inspector .inspect-scroll pre')
    await until('native call values from the imported trace', async () => {
      const shown = JSON.parse(await values.textContent())
      return shown.inputs.radius === recording.call.inputs.radius && shown.output === recording.call.output
    })
    const result = frame.locator('.source-result')
    const resultValue = result.locator('pre')
    if (!await resultValue.isVisible()) await result.locator('summary').click()
    await resultValue.waitFor()
    assert.equal(JSON.parse(await resultValue.textContent()), recording.action)
    await captureBlueprint(suffix, 'In shooting range', { focused: true })
    await tool('关闭轨迹').click()
  }

  phase = 'showing and replaying the native node in the decision blueprint'
  await openSource(source, 'decide')
  await pickSource('In shooting range')
  await frame.locator('.inspector .row').filter({ hasText: /^\s*C\+\+\s*football_nodes\s*$/ }).waitFor()
  await sourceJump(frame.locator('.inspector')).click()
  await expectSourceDefinition(cpp, 'bool can_shoot(')
  await replay(before, 'cpp-chase')

  phase = 'editing the Python call site and recording the new C++ result'
  await pickSource('In shooting range')
  await editField('radius', '0.65', '1.5')
  const updated = original.replace('radius=0.65', 'radius=1.5')
  assert.notEqual(updated, original)
  await save(source, updated)
  assert.equal(read(cpp), originalCpp)
  assert.equal(read(binding), bindingSource)
  const after = record('after.json', 'Shoot', 1.5)
  assert.notEqual(after.hash, before.hash)
  await replay(after, 'cpp-shoot')
  console.log(`${name}: native example created as source, manually built, Chase → Shoot after radius save, both real traces verified`)
}

try {
  mkdirSync(results, { recursive: true })
  mkdirSync(join(user, 'User'), { recursive: true })
  const examples = join(repo, 'vscode/examples/python-source')
  const python = copy(join(examples, 'striker.py'), t2Workspace ? 'example.py' : 'striker.py')
  const xml = copy(join(examples, 'tree.xml'), 'tree.xml')
  const single = join(workspace, 'standalone.py')
  writeFileSync(single, standalone)
  const pythonRecording = join(workspace, 'striker-recording.json')
  const trustedTrace = execFileSync(env.SOURCE_IDE_TRACE_PYTHON || env.SOURCE_IDE_PYTHON || 'python3',
    ['-B', join(examples, 'striker.py')], { cwd: examples, env: { ...env, PYTHONPATH: repo }, encoding: 'utf8' })
  assert.equal(JSON.parse(trustedTrace).result, 'Chase')
  writeFileSync(pythonRecording, trustedTrace)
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
    'explorer.compactFolders': !t2Workspace,
    'brainStudio.jobRoot': jobRoot,
    ...(labSkillsOnly && { 'brainStudio.skillPython': env.EFC_LAB_TEST_PYTHON }),
    'brainStudio.sourcePython': env.SOURCE_IDE_PYTHON || ''
  }))
  execFileSync('bash', [cli, ...args, '--install-extension', vsix, '--force'], { env, stdio: 'inherit' })
  assert.match(execFileSync('bash', [cli, ...args, '--list-extensions'], { env, encoding: 'utf8' }), /zgdllt\.brain-studio/)
  let log = ''
  const links = graphLinksOnly && await prepareGraphLinks(t2Workspace)
  if (teamProjectOnly) prepareTeamProject()
  const projectPath = t2Workspace ? copy(join(t2Workspace, 'T2-Blueprints.code-workspace'), 'T2-Blueprints.code-workspace') : workspace
  child = spawn(exe, [...args, '--disable-workspace-trust', '--disable-updates', '--skip-welcome',
    '--skip-release-notes', '--remote-debugging-port=0', '--new-window', ...(newProjectOnly ? [] : [projectPath])],
  { env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.on('error', error => { log += error.message })
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => { log = (log + chunk).slice(-8000) })
  const ws = await until('IDE debugging endpoint', () => {
    if (child.exitCode !== null) throw Error(`IDE exited: ${log}`)
    return /DevTools listening on (ws:\/\/\S+)/.exec(log)?.[1]
  }, 18000)
  browser = await chromium.connectOverCDP(ws)
  page = await until('visible IDE workbench', () => browser.contexts()[0].pages().find(p => p.url().includes('workbench')))
  page.setDefaultTimeout(9000)
  await page.setViewportSize({ width: 1550, height: 960 })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  if (!newProjectOnly) await page.locator('.explorer-viewlet .monaco-list-row')
    .filter({ hasText: t2Workspace ? 'example.py' : 'striker.py' }).first().waitFor({ timeout: 18000 })
  if (teamProjectOnly) {
    await exerciseTeamProject()
  } else if (newProjectOnly) {
    await exerciseNewProject()
  } else if (graphLinksOnly) {
    await exerciseGraphLinks(links)
  } else if (runtimeOnly) {
    const canonicalWorkspace = realpathSync(workspace)
    if (canonicalWorkspace !== workspace) console.log(`${name}: workspace alias ${workspace} → ${canonicalWorkspace}`)
    await exercisePythonRuntime(python)
    await exerciseRuntimeGuide()
  } else {
    await exerciseStandalone(single)
    await exercisePython(python, pythonRecording)
    await exerciseXml(xml)
    if (boosterFixture) await exerciseBooster(boosterFixture)
    else console.log(`${name}: official Booster fixture skipped (set BOOSTER_3V3_ROOT and BOOSTER_SOURCE_TRACE)`)
    if (t2Fixture) await exerciseT2(t2Fixture)
    else console.log(`${name}: T2 fixture skipped (set T2_SOURCE_XML and T2_SOURCE_TRACE)`)
    await exerciseCreateExample(examples)
    await exerciseCpp()
  }
  assert.deepEqual(errors.filter(message => /source\.js|React error/i.test(message)), [])
  assert.deepEqual(canvasFailures, [])
} catch (error) {
  console.error(`${name}: failure during ${phase}`)
  if (page) {
    console.error('Workspace:', readdirSync(workspace, { recursive: true }))
    console.error('Notifications:', await page.locator('.notifications-toasts').innerText({ timeout: 500 }).catch(() => ''))
    if (frame) console.error('Source view:', (await frame.locator('.studio.source').innerText({ timeout: 600 }).catch(() => '')).slice(-1600))
    await screenshot('error').catch(() => {})
  }
  throw error
} finally {
  await browser?.close()
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'exit')
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 7000)
    await closed
    clearTimeout(timer)
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
}
