const { basename, dirname, join } = require('node:path')
const { mkdir, mkdtemp, writeFile, open } = require('node:fs/promises')
const { performance } = require('node:perf_hooks')
const { setTimeout: delay } = require('node:timers/promises')
const { readScenario } = require('../lab/index.cjs')
const { summarize } = require('../lab/progress.cjs')
const { tasks } = require('../lab/skill_tasks.cjs')
const { jobRoot } = require('../lab/skill_store.cjs')

const experimentTasks = new Set(['score', 't2_ao'])
const MAX_SCENARIO_BYTES = 32 * 1024 * 1024
const ANALYZE_WAIT_MS = 5000
const stripBOM = text => text.replace(/^\uFEFF/, '')
const scenarioText = scenario => {
  const text = JSON.stringify(scenario, null, 2) + '\n'
  if (Buffer.byteLength(text) > MAX_SCENARIO_BYTES) throw Error('实验场景超过 32 MiB，请裁剪轨迹')
  return text
}

async function tail(file) {
  const fd = await open(file, 'r')
  try {
    const { size } = await fd.stat()
    const buf = Buffer.alloc(Math.min(size, 256 * 1024))
    const { bytesRead } = await fd.read(buf, 0, buf.length, size - buf.length)
    return buf.toString('utf8', 0, bytesRead)
  } finally { await fd.close() }
}

function experiments(context, vscode = require('vscode')) {
  // Keep the detached supervisor beside its store implementation in the VSIX.
  const asset = path => context.asAbsolutePath(`out/${path}`)
  const jobs = require(asset('jobs/index.cjs'))
  const settings = () => vscode.workspace.getConfiguration('brainStudio')
  const root = () => jobRoot(settings(), context)
  const active = job => !['succeeded','failed','cancelled'].includes(job.state)
  const view = async job => {
    const { id, name, backend, state, externalId, reason, createdAt } = job
    const progress = job.spec.task === 't2_ao' ? summarize(await tail(job.logPath).catch(() => '')) : null
    return { id, name, backend, state, externalId, reason, createdAt, progress }
  }
  async function list() {
    const dir = root()
    const records = (await jobs.list(dir)).filter(job => experimentTasks.has(job.spec.task))
    return Promise.all(records.map(async job => view(active(job) && job.backend === 'slurm'
      ? await jobs.refresh(dir, job.id) : job)))
  }
  async function submit({ scenario, task, options, backend }, dir = root()) {
    if (vscode.workspace.isTrusted === false) throw Error('请在受信任的工作区提交实验作业')
    if (!experimentTasks.has(task) || !['slurm','local'].includes(backend)) throw Error('无效的实验配置')
    const snapshot = readScenario(scenario)
    const { tick } = snapshot.frames.at(-1)
    const definition = tasks.task(task)
    const cfg = settings()
    const training = task === 't2_ao'
    const input = training ? definition.input({ scenario: snapshot, options, settings: cfg }) : undefined
    const frozen = scenarioText(snapshot)
    if (training) {
      const answer = await vscode.window.showInformationMessage(
        `提交 t2_ao · ${backend} · ${options.environments} 环境 × ${options.iterations} 次更新`,
        { modal: true, detail: `${input.cwd}\n${input.python}\n${input.gait}` }, '开始训练')
      if (answer !== '开始训练') return null
    }
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const run = await mkdtemp(join(dir, 'experiment-'))
    const file = join(run, 'replay.scenario.json')
    await writeFile(file, frozen, { mode: 0o600 })
    const spec = await definition.prepare({ settings: cfg, run, asset, input })
    const job = await jobs.submit(dir, { ...spec, task, backend,
      name: `${training ? 't2_ao' : '奖励重算'} · Tick ${tick}` })
    return view(job)
  }
  async function showScenario(job) {
    const file = join(dirname(job.spec.argv.at(-1)), 'replay.scenario.json')
    await vscode.window.showTextDocument(vscode.Uri.file(file))
  }
  async function action(method, data, source) {
    if (method === 'experiments') return list()
    if (method === 'submitExperiment') return submit(data)
    if (method === 'importExperiment') {
      const file = (await vscode.window.showOpenDialog({
        defaultUri: source && vscode.Uri.joinPath(source, '..'), canSelectMany: false,
        filters: { JSON: ['json'] }, openLabel: '导入实验场景'
      }))?.[0]
      if (!file) return null
      const { size, type } = await vscode.workspace.fs.stat(file)
      if (size > MAX_SCENARIO_BYTES || !(type & vscode.FileType.File)) throw Error('请选择 32 MiB 以内的实验场景文件')
      const bytes = await vscode.workspace.fs.readFile(file)
      if (bytes.byteLength > MAX_SCENARIO_BYTES) throw Error('实验场景超过 32 MiB')
      return stripBOM(Buffer.from(bytes).toString('utf8'))
    }
    if (method === 'export') {
      const frozen = scenarioText(readScenario(data.contents))
      const name = basename(data.file)
      if (!/^tick-\d+\.scenario\.json$/.test(name)) throw Error('实验场景文件名无效')
      const file = await vscode.window.showSaveDialog({
        defaultUri: source && vscode.Uri.joinPath(source, '..', name), filters: { JSON: ['json'] }
      })
      if (file) await vscode.workspace.fs.writeFile(file, Buffer.from(frozen))
      return
    }
    const dir = root()
    const job = jobs.get(dir, data.id)
    if (!experimentTasks.has(job.spec.task)) throw Error('未找到实验作业')
    if (method === 'cancelExperiment') return view(await jobs.cancel(dir, job.id))
    if (method === 'experimentLog') return (await tail(job.logPath)).slice(-8000)
    if (method === 'experimentFile') await showScenario(job)
  }
  async function showJobs() {
    const records = await list()
    if (!records.length) return vscode.window.showInformationMessage('暂无实验作业')
    const item = await vscode.window.showQuickPick(records.map(job => ({
      label: job.name, description: `${job.backend} · ${job.state} · ${job.externalId || job.id.slice(0, 8)}`,
      detail: job.reason || job.createdAt, job
    })), { title: 'EFC Studio · 实验作业' })
    if (!item) return
    const job = item.job
    const choice = await vscode.window.showQuickPick(['查看日志', '打开场景', ...(active(job) ? ['取消作业'] : [])],
      { title: item.label })
    if (choice === '查看日志') {
      const record = await jobs.refresh(root(), job.id)
      await vscode.window.showTextDocument(vscode.Uri.file(record.logPath))
    }
    if (choice === '打开场景') await action('experimentFile', job)
    if (choice === '取消作业') await action('cancelExperiment', job)
  }
  context.subscriptions.push(
    vscode.commands.registerCommand('brainStudio.jobs', showJobs),
    vscode.commands.registerCommand('brainStudio.analyze', async uri => {
      const file = uri || vscode.window.activeTextEditor?.document.uri
      if (!file) throw Error('请选择 .scenario.json')
      const doc = await vscode.workspace.openTextDocument(file)
      const dir = root()
      const job = await submit({ scenario: JSON.parse(stripBOM(doc.getText())), backend: 'local', task: 'score' }, dir)
      const deadline = performance.now() + ANALYZE_WAIT_MS
      let record = await jobs.refresh(dir, job.id)
      while (active(record)) {
        const remaining = deadline - performance.now()
        if (remaining <= 0) {
          await vscode.window.showWarningMessage('离线评分尚未完成，请在 EFC Studio 实验作业中查看进度和日志')
          return
        }
        await delay(Math.min(100, remaining))
        record = await jobs.refresh(dir, job.id)
      }
      await vscode.window.showTextDocument(vscode.Uri.file(record.logPath))
      if (record.state === 'failed') throw Error(record.reason || '离线评分失败')
    })
  )
  return action
}

module.exports = { experiments }
