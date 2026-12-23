const { existsSync } = require('node:fs')
const { dirname, join } = require('node:path')
const { treeFolder } = require('./t2_policies.cjs')
const { labPython } = require('./lab_skills.cjs')

function targets(mode, roboverse = mode === 'xml') {
  const xml = mode === 'xml', booster = mode === 'booster'
  const pause = '可冻结视图，不暂停进程'
  return [
    { id: 'offline', label: 'Offline', launch: !booster, attach: true, pause,
      observe: xml ? 'T2 原始输入带、裁判、叶状态与回执' : '手动输入单帧或帧序列',
      control: '不接入设备；工作区代码在本机执行', debug: xml ? '原生 brain_replay · 默认自主定位' : 'Python 与原生节点调用',
      reason: booster ? 'Player.attack 请使用 Booster 隔离运行' : undefined },
    { id: 'booster', label: 'Booster', launch: booster, attach: true, pause,
      observe: '3v3 虚拟传感器与队员状态', control: '隔离容器，记录动作但不下发',
      debug: '官方 Agent 的 Player.attack 执行路径', reason: !booster ? '启动需要官方 3v3 的 src/player.py' : undefined },
    { id: 'ros2', label: 'ROS 2', launch: true, attach: true, pause, observe: '/brain_studio/trace',
      control: '只订阅轨迹，无硬件控制通道', debug: '启动本地订阅器或附加已登记的观测进程' },
    ...(roboverse ? [{ id: 'roboverse', label: 'RoboVerse', launch: true, attach: true, pause,
      observe: '机器人原生轨迹；仿真真值独立观战', control: '仅部署到本机模拟器席位',
      debug: xml ? '已部署 BehaviorTree.CPP 节点与状态' : '已部署 Python Graph 的原生分支' }] : [])
  ]
}

const samples = { ball_x: 0.3, ball_y: 0.2, visible: true, distance: 1.2, action: 'Chase',
  x: 10.9, y: 0.1, yaw: 0, length: 22, width: 14, opponent_throw_in: true,
  ball_field_x: 8, ball_field_y: 0, goal_line_x: 11, receiver_x: 4, receiver_y: 1,
  target_x: 3, target_y: 1, max_shoot_ms: 10000, shoot_enabled: true, front_clear: true,
  detected: false, known: true, chasing: false, ball_range: 0.6, goal_bearing: 0 }
const scenario = [[2.25, -4, false], [2, -4, false], [2.25, -4, false], [2.5, -4, false],
  [2.75, -4, false], [2.75, 1.5, false], [null, 1.5, false], [2.75, 1.5, false], [2.75, 1.5, true]]

function inputExample(graph, catalog) {
  const entry = graph.nodes.find(n => n.id === 'entry')
  const defaults = catalog?.find(def => def.id === graph.id)?.params || []
  return Object.fromEntries((entry?.outputs || []).filter(pin => pin.type !== 'exec' &&
    !defaults.some(p => p.id === pin.id && Object.hasOwn(p, 'value'))).map(pin => [
    pin.id, Object.hasOwn(samples, pin.id) ? samples[pin.id] :
      pin.type === 'str' ? '' : pin.type === 'bool' ? false : 0
  ]))
}

function parseInputs(text, kind) {
  if (Buffer.byteLength(text) > 60000) throw Error('手动输入上限为 60 KB')
  let data
  try { data = JSON.parse(text, (_, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw Error()
    return value
  }) } catch { throw Error('请填写有效的 JSON，数值必须有限') }
  const frames = Array.isArray(data) ? data : [data]
  if (frames.length < 1 || frames.length > 1024) throw Error('请输入 1 至 1024 帧')
  if (kind === 'booster') {
    if (!frames.every(f => Array.isArray(f) && f.length === 3 &&
      (f[0] === null || Number.isFinite(f[0])) && Number.isFinite(f[1]) && typeof f[2] === 'boolean'))
      throw Error('每帧应为 [球 x 或 null, 2 号队员 x, 是否暂停]')
  } else if (!frames.every(f => f && typeof f === 'object' && !Array.isArray(f))) {
    throw Error('请输入参数对象或连续帧数组')
  }
  // Preserve duplicate keys and integer literals for the typed Python decoder.
  return kind === 'booster' ? JSON.stringify(data) : text
}

function encodeInputs(data) {
  const frames = Array.isArray(data) ? data : [data]
  if (!frames.every(frame => frame && Object.getPrototypeOf(frame) === Object.prototype &&
    Object.values(frame).every(value => typeof value === 'boolean' || typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value)))))
    throw Error('请输入由布尔值、有限数值或字符串组成的参数对象')
  return parseInputs(JSON.stringify(data), 'offline')
}

function retiredMuJoCo() {
  return Error('整图 MuJoCo 调试已停用；单图请使用 Offline，T2 原生比赛请使用 RoboVerse')
}

function findT2(source, scope) {
  let dir = dirname(source)
  while (dir !== dirname(dir)) {
    if (existsSync(join(treeFolder(dir), 'game.xml'))) return dir
    if (dir === scope) break
    dir = dirname(dir)
  }
  throw Error('请在包含 src/brain/src/behaviortree/game.xml 的 T2 工作区打开子树')
}

async function launchPlan(vscode, context, info) {
  const { mode, target, source, graph, hash, scope, hostPython } = info
  if (target === 'mujoco') throw retiredMuJoCo()
  const settings = vscode.workspace.getConfiguration('brainStudio')
  const get = key => settings.get(key) || ''
  const sdk = context.asAbsolutePath('out')
  const script = name => join(sdk, 'adapters', name)
  const { window } = vscode
  const base = { cwd: sdk, target, hash, graph: graph.id, hostPython, broker: join(sdk, 'brain/debug.py') }
  async function inputs(value, title) {
    const text = await window.showInputBox({ title, value: JSON.stringify(value), validateInput: v => {
      try { parseInputs(v, target) } catch (e) { return e.message }
    } })
    return text === undefined ? undefined : parseInputs(text, target)
  }
  if (target === 'ros2') {
    const python = get('rosPython') || get('python') || hostPython
    return { ...base, detail: '只读 · /brain_studio/trace',
      command: () => [python, '-B', '-u', '-m', 'adapters.ros2', 'record', '-', '--graph', graph.id] }
  }
  if (target === 'booster') {
    const src = dirname(source)
    const adapters = join(sdk, 'adapters')
    if ([src, adapters].some(path => path.includes(','))) throw Error('容器挂载路径不能含逗号')
    const frames = await inputs(scenario, 'Booster · 每帧 [球 x 或 null, 2 号队员 x, 暂停]')
    if (!frames) return
    const engine = get('containerEngine') || (process.platform === 'darwin' ? 'container' : 'docker')
    return { ...base, detail: '隔离 3v3 · 无网络 · 空动作后端', command: () => [
      engine, 'run', '--rm', '--network', 'none', '--read-only', '--workdir', '/work',
      '--env', 'BRAIN_ISOLATED_REPLAY=1', '--mount', `type=bind,source=${src},target=/work/src,readonly`,
      '--mount', `type=bind,source=${adapters},target=/work/adapters,readonly`,
      'docker.io/library/python:3.12-slim', 'python3', '-B', '-u', '-m', 'adapters.booster.guest', frames
    ] }
  }
  let detail = '手动输入'
  const args = ['--source', source, '--graph', graph.id]
  let executable = hostPython
  if (mode === 'xml') {
    const workspace = findT2(source, scope)
    const native = get('t2NativeRoot') || workspace
    const role = get('t2Role') && get('t2Role') !== 'auto' ? get('t2Role') :
      graph.id === 'GoalKeeperPlay' ? 'goal_keeper' : 'striker'
    if (!['striker', 'defender', 'goal_keeper'].includes(role)) throw Error('无效的 T2 角色')
    executable = get('rosPython') || hostPython
    args.unshift('-B', '-u', script('t2/runtime.py'))
    args.push('--workspace', workspace, '--native', native, '--role', role, '--stop-on-eof', '--studio-index')
    if (get('t2BtcppPrefix')) args.push('--btcpp-prefix', get('t2BtcppPrefix'))
    const file = (await window.showOpenDialog({ openLabel: '选择 T2 原始输入带（不是 teacher 轨迹）',
      canSelectMany: false, availableFileSystems: ['file'], filters: { JSONL: ['jsonl', 'ndjson'] } }))?.[0]
    if (!file) return
    if (file.scheme !== 'file') throw Error('仅支持本地输入带')
    args.push('--tape', file.fsPath)
    if (get('t2ReplayGroundTruth')) args.push('--ground-truth')
    detail = `原生回放 · ${get('t2ReplayGroundTruth') ? '真值定位' : '自主定位'} · ${role}`
  } else {
    args.unshift('-I', '-B', '-u', script('runtime/graph.py'))
    if (info.project.catalog?.some(node => !node.shared && /^node\.efc_walk_[a-f0-9]{64}$/.test(node.binding)))
      executable = labPython(vscode, context, scope)
    const example = inputExample(graph, info.project.catalog)
    const manual = info.manual ?? await inputs(example, `${graph.id} · 参数对象或连续帧数组`)
    if (!manual) return
    args.push('--hash', hash, '--inputs', manual)
  }
  const ok = await window.showWarningMessage(`启动 ${graph.id} · ${detail}？`, { modal: true,
    detail: [source, mode === 'xml' ? `原生构建：${args[args.indexOf('--native') + 1]}` :
      '将运行受信任的本地 Python 源码及其导入的原生模块。'].join('\n') }, '启动调试')
  if (ok !== '启动调试') return
  return { ...base, detail, command: () => [executable, ...args] }
}

module.exports = { targets, launchPlan, parseInputs, encodeInputs, findT2, retiredMuJoCo }
