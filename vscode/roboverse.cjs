const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { lstat, mkdir, mkdtemp, readFile, rm } = require('node:fs/promises')
const { existsSync } = require('node:fs')
const { homedir } = require('node:os')
const { basename, dirname, isAbsolute, join } = require('node:path')
const { jobRoot } = require('../lab/skill_store.cjs')

const runnerPath = 'deploy/studio/run_t2_native_debug.py'
const fleetPath = 'deploy/fleet/fleet.py'
const buildPath = 'deploy/robot-app/build.sh'
const integrationPath = 'deploy/robot-app/build-integration.sh'
const seatId = /^[a-z][a-z0-9_-]{0,30}$/
const tracePinScript = `
import ast
from pathlib import Path
import sys

runner = Path(sys.argv[1])
for node in ast.parse(runner.read_bytes(), filename=str(runner)).body:
    if (isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant)
            and any(isinstance(target, ast.Name) and target.id == 'TRACE_SDK_COMMIT'
                    for target in node.targets)):
        print(node.value.value)
        break
`

async function readJson(file) {
  const info = await lstat(file)
  if (!info.isFile() || info.size > 64 * 1024) throw Error(`无效的会话文件：${file}`)
  return JSON.parse(await readFile(file, 'utf8'))
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hardwareMatchRun(match, endpoints) {
  if (![1, 2].includes(match?.schema_version)) throw Error('不支持此模拟器 match.json 版本')
  if (match.fleet_readiness_required !== true || typeof match.fleet_run_dir !== 'string' ||
      !isAbsolute(match.fleet_run_dir)) throw Error('模拟器 match.json 中没有有效的 Fleet 目录')
  if (match.schema_version === 1) return match.fleet_run_dir
  if (match.match_mode !== 'hardware_only') throw Error('只支持 hardware_only 模式的模拟器 match.json v2')

  const { team_numbers: teamNumbers, rgbd, hardware_bind: host, seats } = match
  const roles = ['goal_keeper', 'striker', 'striker', 'defender', 'defender']
  if (!Array.isArray(teamNumbers) || teamNumbers.length !== 2 || teamNumbers[0] === teamNumbers[1] ||
      !teamNumbers.every(team => Number.isInteger(team) && team >= 1 && team <= 255) ||
      typeof rgbd !== 'boolean' || typeof host !== 'string' || !/^[a-zA-Z0-9.:-]+$/.test(host) ||
      endpoints.size !== 10 || (seats !== undefined && (!isRecord(seats) || Object.keys(seats).length !== 10)))
    throw Error('模拟器 match.json v2 与 hardware_endpoints.json 必须描述两队各五席')
  const ports = new Set()
  for (const [index, side] of ['blue', 'red'].entries()) {
    for (const [slot, role] of roles.entries()) {
      const team = index + 1, player = slot + 1
      const name = `${side}_${player}`
      const endpoint = endpoints.get(name)
      if (!isRecord(endpoint) || endpoint.team !== team || endpoint.team_number !== teamNumbers[index] ||
          endpoint.player !== player || endpoint.role !== role || endpoint.rgbd !== rgbd || endpoint.host !== host ||
          !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 || ports.has(endpoint.port))
        throw Error(`十席比赛的 hardware_endpoints.json 与 match.json 不一致：${name}`)
      ports.add(endpoint.port)
      if (seats !== undefined) {
        const row = seats[name]
        if (!isRecord(row) || row.team !== team || row.player !== player || row.role !== role || row.rgbd !== rgbd)
          throw Error(`十席比赛的 match.json 席位不一致：${name}`)
      }
    }
  }
  return match.fleet_run_dir
}

function runTool(command, args, { cwd, env, signal, output }) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const groups = process.platform !== 'win32'
    const child = spawn(command, args, { cwd, env, detached: groups, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', kill
    function send(sig) {
      try { if (groups && child.pid) process.kill(-child.pid, sig); else child.kill(sig) } catch (e) {
        if (e.code !== 'ESRCH') output(e.message)
      }
    }
    function abort() {
      send('SIGINT')
      kill = setTimeout(() => send('SIGKILL'), 8000)
    }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    child.stdout.setEncoding('utf8').on('data', text => {
      stdout = (stdout + text).slice(-3200)
      output(text)
    })
    child.stderr.setEncoding('utf8').on('data', text => {
      stderr = (stderr + text).slice(-3200)
      output(text)
    })
    child.once('error', reject)
    child.once('close', code => {
      clearTimeout(kill)
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) reject(signal.reason)
      else if (code !== 0) reject(Error(stderr.trim() || stdout.trim() || `${basename(command)}：${code}`))
      else resolve(stdout)
    })
  })
}

function followStatus(path, update) {
  let stopped = false, previous = '', next
  async function check() {
    try {
      const { phase, message } = await readJson(path)
      if (!stopped && typeof phase === 'string' && typeof message === 'string' &&
          message && message !== previous) {
        previous = message
        update(message.slice(0, 320))
      }
    } catch { /* The runner owns this status file; stdout/exit status remain authoritative. */ }
    if (!stopped) next = setTimeout(check, 250)
  }
  void check()
  return () => { stopped = true; clearTimeout(next) }
}

async function roboversePlan(vscode, context, info, workspace, output) {
  const { attach, source, graph, hash, hostPython } = info
  const { window } = vscode
  const settings = vscode.workspace.getConfiguration('brainStudio')
  const image = process.env.BRAIN_APP_BASE_IMAGE || 'booster-t2:1.9.0.6'
  const sdkRoot = settings.get('roboverseSdkRoot') || process.env.BRAIN_STUDIO_ROOT ||
    join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'brain-studio', '0.9.1', 'sdk')
  const defaultTrace = join(dirname(sdkRoot), 'trace-sdk')
  const configuredTrace = settings.get('roboverseTraceSdkRoot') || process.env.BRAIN_STUDIO_TRACE_ROOT
  const traceSdk = configuredTrace || (existsSync(defaultTrace) ? defaultTrace : undefined)
  const buildTrace = configuredTrace || (info.project.mode === 'python' ? traceSdk : undefined)
  if (!isAbsolute(sdkRoot)) throw Error('请配置绝对路径 brainStudio.roboverseSdkRoot')
  if (traceSdk && !isAbsolute(traceSdk)) throw Error('请配置绝对路径 brainStudio.roboverseTraceSdkRoot')
  if (info.project.mode === 'python' && !traceSdk)
    throw Error('Python 原生分支调试需要配置 brainStudio.roboverseTraceSdkRoot')
  const env = { ...process.env, BRAIN_STUDIO_ROOT: sdkRoot, ...(traceSdk ? { BRAIN_STUDIO_TRACE_ROOT: traceSdk } : {}) }
  const runner = join(workspace, runnerPath), fleet = join(workspace, fleetPath)
  if (!existsSync(runner) || (!attach && !existsSync(fleet)))
    throw Error('此 T2 工作区没有 RoboVerse 部署和原生调试工具')
  async function pick(title, folder = false, filters) {
    const result = (await window.showOpenDialog({ openLabel: title, canSelectMany: false,
      canSelectFiles: !folder, canSelectFolders: folder, availableFileSystems: ['file'], filters }))?.[0]
    if (!result) return
    if (result.scheme !== 'file' || !isAbsolute(result.fsPath)) throw Error('仅支持本机会话文件')
    return result.fsPath
  }
  let run, endpoints, spectator, app, archive, build, matchSpectator
  let seats, seatModes
  if (attach) {
    run = await pick('选择 RoboVerse 已运行的 Fleet 目录', true)
    if (!run) return
    const manifest = await readJson(join(run, 'fleet.json'))
    if (manifest.schema !== 1 || !Array.isArray(manifest.seats)) throw Error('无效的 RoboVerse Fleet 会话')
    if (Object.hasOwn(manifest, 'studio_trace_seat') && !manifest.studio_trace_seat)
      throw Error('这个 Fleet 没有启用 Studio 原生轨迹；请用 --studio-trace-seat 启动')
    seatModes = new Map(manifest.seats.map(seat => [seat.name, seat]))
    seats = [...seatModes.keys()].filter(seat => !manifest.studio_trace_seat || manifest.studio_trace_seat === seat)
    if (typeof manifest.endpoints === 'string' && isAbsolute(manifest.endpoints)) {
      const path = join(dirname(manifest.endpoints), 'spectator.json')
      if (existsSync(path)) matchSpectator = path
    }
  } else {
    endpoints = await pick('选择已运行的模拟器 hardware_endpoints.json', false, { JSON: ['json'] })
    if (!endpoints) return
    if (basename(endpoints) !== 'hardware_endpoints.json') throw Error('请选择模拟器的 hardware_endpoints.json')
    const endpointDocument = await readJson(endpoints)
    if (!isRecord(endpointDocument)) throw Error('无效的 hardware_endpoints.json')
    seatModes = new Map(Object.entries(endpointDocument))
    seats = [...seatModes.keys()]
    const path = join(dirname(endpoints), 'spectator.json')
    if (existsSync(path)) spectator = path
    const manifestPath = join(dirname(endpoints), 'match.json')
    if (existsSync(manifestPath)) {
      run = hardwareMatchRun(await readJson(manifestPath), seatModes)
      if (existsSync(run)) throw Error('该比赛的 Fleet 目录已存在；请附加当前 Fleet 或用新目录启动模拟器')
    }
  }
  const preferred = settings.get('seat') || 'blue_2'
  if (!seats.length || !seats.every(seat => typeof seat === 'string' && seatId.test(seat)))
    throw Error('RoboVerse 会话没有有效的席位')
  if (seats.includes(preferred)) seats = [preferred, ...seats.filter(seat => seat !== preferred)]
  const seat = seats.length === 1 ? seats[0] : await window.showQuickPick(seats, { title: '选择原生调试席位' })
  if (!seat) return
  const mode = seatModes.get(seat)
  const geometric = typeof mode?.rgbd === 'boolean'
  const seatDetail = [
    seat,
    geometric || mode?.perception === 'geometric' ? '几何感知' : mode?.perception === 'rgbd' ? 'RGB-D 感知' : '',
    geometric || mode?.localization === 'ground_truth' ? '真值定位' : mode?.localization === 'estimated' ? '自主定位' : '',
    mode?.rgbd === true ? 'RGB-D 诊断' : ''
  ].filter(Boolean).join(' · ')
  if (attach) {
    const observe = await window.showQuickPick(['仅附加原生轨迹', '同时连接仿真真值'], { title: 'RoboVerse 附加会话' })
    if (!observe) return
    if (observe === '同时连接仿真真值') {
      spectator = matchSpectator ?? await pick('选择模拟器的 spectator.json', false, { JSON: ['json'] })
      if (!spectator) return
      if (basename(spectator) !== 'spectator.json') throw Error('请选择模拟器的 spectator.json')
    }
  } else {
    const method = await window.showQuickPick(['构建当前提交', '使用已构建应用目录', '安装 RoboVerse 组合包'],
      { title: 'RoboVerse Brain 应用' })
    if (!method) return
    build = method === '构建当前提交'
    if (build) {
      if (!existsSync(join(workspace, buildPath)) || !existsSync(join(workspace, integrationPath)))
        throw Error('此 T2 工作区没有完整的 RoboVerse 应用构建脚本')
    } else if (method === '安装 RoboVerse 组合包') {
      archive = await pick('选择 RoboVerse 组合包', false, { 'RoboVerse 组合包': ['gz'] })
      if (!archive) return
      if (!archive.endsWith('.tar.gz')) throw Error('请选择 RoboVerse .tar.gz 组合包')
    } else {
      app = await pick('选择已构建的 Brain 应用目录', true)
      if (!app) return
      checkApp(app)
    }
    const confirmed = await window.showWarningMessage(`在 RoboVerse 部署 ${graph.id}？`, { modal: true,
      detail: [seatDetail, image, build ? '从当前 Git 提交构建组合包' : (archive || app), endpoints].join('\n') }, '部署')
    if (confirmed !== '部署') return
  }
  const sessions = join(jobRoot(settings, context), 'roboverse')
  await mkdir(sessions, { recursive: true, mode: 0o700 })
  const session = await mkdtemp(join(sessions, 'session-'))
  const status = join(session, 'trace-status.json')
  run ??= join(session, 'fleet')
  const runId = randomUUID().replaceAll('-', '')
  const sdk = context.asAbsolutePath('out')
  const controller = new AbortController()
  let prepared, attempted = false
  const pythonArgs = ['-B', '-u']
  const cli = (program, args, options = {}) => runTool(program, args, { cwd: workspace, output, env,
    signal: controller.signal, ...options })
  const readOnly = { target: 'roboverse', graph: graph.id, hash, cwd: sdk, hostPython,
    broker: join(sdk, 'brain/debug.py'), env }
  return { ...readOnly, spectator, detail: `${seatDetail} · ${attach ? '只读观测' : '仿真部署'}`,
    command: () => [hostPython, ...pythonArgs, runner, '--workspace', workspace, '--source', source,
      '--graph', graph.id, '--hash', hash, '--seat', seat, '--fleet-run-dir', run, '--status-file', status,
      '--stop-on-eof'],
    status: update => followStatus(status, update),
    initialize(update) {
      prepared = (async () => {
        if (attach) return
        if (build) {
          const paths = ['src/brain', 'src/game_controller', 'src/robocup_ros2_interface',
            'src/booster_ros2_interface/include', 'src/vision/config']
          if ((await cli('git', ['status', '--porcelain', '--untracked-files=all', '--', ...paths])).trim())
            throw Error('Brain 构建使用 Git 提交；请先提交原生源码和 XML，或选择对应的已构建应用')
          const ref = (await cli('git', ['rev-parse', '--verify', 'HEAD'])).trim()
          const out = join(session, 'build')
          const buildEnv = { ...env, T2_REF: ref, T2_INTEGRATION_REF: ref, BRAIN_APP_OUTPUT: out,
            BRAIN_APP_BASE_IMAGE: image }
          if (buildTrace) {
            const expected = (await cli(hostPython, [...pythonArgs, '-c', tracePinScript, runner])).trim()
            if (!/^[a-f0-9]{40}$/.test(expected))
              throw Error('此 T2 原生调试工具没有指定受支持的 trace SDK 提交')
            const head = (await cli('git', ['-C', buildTrace, 'rev-parse', '--verify', 'HEAD'])).trim()
            if (head !== expected)
              throw Error(`trace SDK HEAD 必须为 ${expected}（当前 ${head}）：${buildTrace}`)
            if (buildEnv.BRAIN_STUDIO_TRACE_REF && buildEnv.BRAIN_STUDIO_TRACE_REF !== expected)
              throw Error(`BRAIN_STUDIO_TRACE_REF 必须为 ${expected}`)
            buildEnv.BRAIN_STUDIO_TRACE_REF = expected
          } else {
            delete buildEnv.BRAIN_STUDIO_TRACE_ROOT
          }
          const artifact = `brain-t2-${ref.slice(0, 7)}-kilted-arm64${buildTrace ? '-trace' : ''}`
          const nativeArchive = join(out, `${artifact}.tar.gz`)
          const stagingApp = join(session, 'native-app')
          update(`构建 Brain · ${ref.slice(0, 7)}`)
          await cli('bash', [join(workspace, buildPath)], { env: buildEnv })
          if (!existsSync(nativeArchive)) throw Error(`未生成原生 Brain 构建产物：${nativeArchive}`)
          await cli(hostPython, [...pythonArgs, fleet, 'install-app', nativeArchive, stagingApp])
          update('构建机器人集成组件')
          await cli('bash', [join(workspace, integrationPath), stagingApp], { env: buildEnv })
          archive = join(out, `${artifact}-roboverse.tar.gz`)
          await rm(stagingApp, { recursive: true, force: true })
        }
        if (archive) {
          if (!existsSync(archive)) throw Error(`找不到 RoboVerse 组合包：${archive}`)
          app = join(session, 'brain-t2')
          update('安装 RoboVerse 组合包')
          await cli(hostPython, [...pythonArgs, fleet, 'install-app', archive, app])
          checkApp(app)
        }
        const simHost = settings.get('roboverseSimHost') || (process.platform === 'darwin' ? 'host.docker.internal' : '')
        update(`部署仿真席位 · ${seat}`)
        attempted = true
        await cli(hostPython, [...pythonArgs, fleet, 'up', '--run-dir', run, '--run-id', runId, '--endpoints', endpoints,
          '--app', app, '--state-dir', join(session, 'seats'), '--studio-trace-seat', seat, '--image', image,
          ...(simHost ? ['--sim-host', simHost] : [])])
      })()
      return prepared
    },
    async dispose() {
      controller.abort()
      await prepared?.catch(() => {})
      if (attempted && existsSync(join(run, 'fleet.json'))) {
        const manifest = await readJson(join(run, 'fleet.json'))
        if (manifest.run_id === runId)
          await cli(hostPython, [...pythonArgs, fleet, 'down', '--run-dir', run], { signal: undefined })
      }
      if (attach || !attempted) await rm(session, { recursive: true, force: true })
    }
  }
}

function checkApp(path) {
  if (!existsSync(join(path, 'overlay/local_setup.bash')) ||
      !existsSync(join(path, 'integration-overlay/local_setup.bash')))
    throw Error('该应用缺少 Brain 或机器人集成 overlay')
}

module.exports = { roboversePlan }
