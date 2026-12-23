import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { resolveTrainingProject, trainingHtml } from '../vscode/training_center.cjs'
import { makeTrainingRuns } from '../vscode/training_runs.cjs'

const fixture = `
  const { spawn } = require('node:child_process')
  const { appendFileSync, mkdirSync, existsSync, writeFileSync } = require('node:fs')
  const { dirname, join } = require('node:path')
  const flags = process.argv.slice(2)
  const cli = flags.indexOf('lab')
  const args = flags.slice(cli < 0 ? 5 : cli + 1)
  const output = args[args.indexOf('--output') + 1]
  const result = value => console.log(JSON.stringify(value, null, 2))
  const write = (path, data) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
  }
  switch (args[0]) {
    case 'train': {
      if (existsSync(output)) throw Error('Trainer must claim a fresh output directory')
      const metric = (event, steps) => appendFileSync(join(output, 'metrics.jsonl'),
        JSON.stringify({ schema_version: 1, event, steps, target_steps: 32 }) + '\\n')
      mkdirSync(output)
      metric('start', 0)
      if (args[args.indexOf('--seed') + 1] === '91') {
        console.log('waiting inside trainer')
        setInterval(() => {}, 100)
        break
      }
      if (args[args.indexOf('--seed') + 1] === '92') {
        const code = "process.on('SIGTERM', () => {}); "
          + "setInterval(() => require('node:fs').appendFileSync(process.argv[1], 'x'), 20); "
          + "process.send('ready');"
        const worker = spawn(process.execPath, ['-e', code, join(output, 'heartbeat')], {
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        })
        worker.once('message', () => { worker.disconnect(); console.log('worker:' + worker.pid) })
        setInterval(() => {}, 100)
        break
      }
      metric('end', 32)
      const checkpoint = join(output, 'ppo.zip')
      write(checkpoint, 'fixture')
      console.log('native trainer notice')
      result({ task: args[1], checkpoint })
      break
    }
    case 'evaluate':
      if (!existsSync(join(args[1], 'ppo.zip'))) throw Error('missing checkpoint')
      result({ mean_reward: 4 })
      break
    case 'export':
      if (args[args.indexOf('--name') + 1] === 'LongWalk') {
        console.log('waiting inside export')
        setInterval(() => {}, 100)
        break
      }
      write(join(output, 'policy.pt2'), 'fixture')
      result({ package: output })
      break
    case 'import':
      if (!existsSync(join(args[1], 'policy.pt2'))) throw Error('missing export')
      result({ sha256: 'a'.repeat(64), graph: join(args[2], 'graph.py') })
      break
    case 'team':
      if (output.includes('team-BrokenWalk-')) throw Error('team write failed')
      write(output, JSON.stringify({ players: { blue_1: { skills: { walk: { sha256: args[2] } } } } }))
      result({ team: output })
      break
    case 'match':
      if (!existsSync(args[1])) throw Error('missing team')
      write(output, JSON.stringify({ executed_ticks: 120 }))
      result({ executed_ticks: 120, score: [0, 0] })
      break
    default: throw Error('unknown command ' + args[0])
  }
`

async function makeHost(t) {
  const base = await mkdtemp(join(tmpdir(), 'efc-training-center-'))
  const project = { name: '我的球队', path: join(base, '我的球队') }
  const root = join(base, 'storage')
  const script = join(base, 'cli.cjs')
  await mkdir(project.path)
  await writeFile(script, fixture)
  t.after(() => rm(base, { recursive: true, force: true }))
  return { root, project, spawnProcess: (_python, args, options) =>
    spawn(process.execPath, [script, ...args], options), python: () => 'fixture' }
}

async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await delay(20)
  }
  assert.fail('The worker did not report the expected state')
}

test('a run trains, evaluates, exports a unique team, and can be matched again after reopening', async t => {
  const host = await makeHost(t)
  const controller = makeTrainingRuns(host)
  await controller.dispatch({ type: 'train', options: { task: 't2/walk', steps: 32, envs: 1, workers: 1 } })
  const run = controller.state().runs[0]
  const request = { runId: run.id }
  assert.equal(run.train.status, 'succeeded')
  assert.deepEqual(run.train.metrics.map(item => item.event), ['start', 'end'])
  await access(run.train.result.checkpoint)
  assert.match(run.train.logs, /native trainer notice/)
  await controller.dispatch({ type: 'evaluate', ...request, options: { target: 'lab', episodes: 2 } })
  assert.equal(run.evaluations[0].result.mean_reward, 4)
  await controller.dispatch({ type: 'export', ...request, name: 'FirstWalk' })
  const first = run.export.result.team
  await controller.dispatch({ type: 'export', ...request, name: 'FirstWalk' })
  assert.notEqual(run.export.result.team, first)
  assert.match(relative(host.project.path, run.export.result.team), /^team-FirstWalk-[a-f0-9-]{36}\.json$/)
  await access(first)
  const reopened = makeTrainingRuns(host)
  await reopened.dispatch({ type: 'match', ...request, options: { seconds: 3 } })
  const latest = reopened.state().runs[0]
  assert.equal(latest.matches[0].result.executed_ticks, 120)
  await access(latest.matches[0].result.report)
  assert.equal(latest.evaluations[0].options.episodes, 2)
  await writeFile(latest.export.result.team, '{}')
  await reopened.dispatch({ type: 'match', ...request })
  assert.match(latest.matches[0].error, /与导出时的技能不一致/)
})

test('a separately imported skill can be bound and trialed, with job history surviving reopen', async t => {
  const host = await makeHost(t)
  host.project.path = await realpath(host.project.path)
  const controller = makeTrainingRuns(host)
  const skill = join(host.root, 'existing-package')
  const team = join(host.project.path, 'team.json')
  const sha256 = 'a'.repeat(64)
  await mkdir(skill, { recursive: true })
  await writeFile(join(skill, 'policy.pt2'), 'fixture')

  await controller.dispatch({ type: 'importSkill' }, skill)
  assert.equal(controller.state().skillJobs[0].result.sha256, sha256)
  await assert.rejects(controller.dispatch({ type: 'bindSkill', sha256 }, join(host.root, 'team.json')),
    /当前项目根目录/)
  await controller.dispatch({ type: 'bindSkill', sha256 }, team)
  assert.equal(JSON.parse(await readFile(team, 'utf8')).players.blue_1.skills.walk.sha256, sha256)
  await controller.dispatch({ type: 'matchTeam', options: { seconds: 2 } }, team)
  const [match] = controller.state().skillJobs
  assert.equal(match.status, 'succeeded')
  assert.equal(match.result.executed_ticks, 120)
  assert.equal(JSON.parse(await readFile(match.result.report, 'utf8')).executed_ticks, 120)
  assert.deepEqual(controller.state().runs, [])

  const reopened = makeTrainingRuns(host)
  await reopened.ready
  assert.deepEqual(reopened.state().skillJobs.map(job => [job.kind, job.status]), [
    ['matchTeam', 'succeeded'], ['bindSkill', 'succeeded'], ['importSkill', 'succeeded'],
  ])
})

test('a failed, canceled or abandoned re-export retains the last successful team', async t => {
  const host = await makeHost(t)
  const controller = makeTrainingRuns(host)
  t.after(() => controller.stop())
  await controller.dispatch({ type: 'train', options: { steps: 32 } })
  const run = controller.state().runs[0]
  const request = { type: 'export', runId: run.id }
  await controller.dispatch({ ...request, name: 'GoodWalk' })
  const installed = run.export
  assert.equal(run.exportAttempt, undefined)
  await controller.dispatch({ ...request, name: 'BrokenWalk' })
  assert.equal(run.export, installed)
  assert.equal(run.exportAttempt.status, 'failed')
  assert.match(run.exportAttempt.logs, /team write failed/)

  const pending = controller.dispatch({ ...request, name: 'LongWalk' })
  await waitFor(() => run.exportAttempt?.logs.includes('waiting inside export'))
  assert.equal(run.export, installed)
  assert.equal(run.exportAttempt.cancelable, true)
  const history = join(host.root, 'history.json')
  const inProgress = await readFile(history, 'utf8')
  await controller.dispatch({ type: 'cancel', jobId: run.exportAttempt.id })
  await pending
  assert.equal(run.export, installed)
  assert.equal(run.exportAttempt.status, 'canceled')
  const reopened = makeTrainingRuns(host)
  await reopened.dispatch({ type: 'match', runId: run.id })
  assert.equal(reopened.state().runs[0].matches[0].status, 'succeeded')

  // Simulate an unexpected extension host exit before it saved the finished attempt.
  await writeFile(history, inProgress)
  const restarted = makeTrainingRuns(host)
  await restarted.dispatch({ type: 'match', runId: run.id })
  const recovered = restarted.state().runs[0]
  assert.equal(recovered.export.id, installed.id)
  assert.equal(recovered.exportAttempt.status, 'interrupted')
  assert.equal(recovered.matches[0].status, 'succeeded')
  await access(installed.result.team)
})

test('cancellation survives a reopen and active jobs prevent double launch', async t => {
  const host = await makeHost(t)
  const statuses = []
  const controller = makeTrainingRuns({
    ...host, update: state => statuses.push(state.runs[0]?.train.status),
  })
  const completion = controller.dispatch({ type: 'train', options: { seed: 91 } })
  t.after(() => controller.stop())
  await waitFor(() => controller.state().runs[0]?.train.logs.includes('waiting inside trainer'))
  await assert.rejects(controller.dispatch({ type: 'train' }), /已有作业/)
  await controller.dispatch({ type: 'cancel', jobId: controller.state().activeJobId })
  await completion
  assert.ok(statuses.includes('canceling'))
  assert.equal(controller.state().activeJobId, undefined)
  const reopened = makeTrainingRuns(host)
  await reopened.ready
  assert.equal(reopened.state().runs[0].train.status, 'canceled')
  assert.equal(reopened.state().runs[0].train.metrics[0].steps, 0)
  await assert.rejects(reopened.dispatch({ type: 'export', runId: reopened.state().runs[0].id, name: 'Walk' }), /已完成训练/)
  assert.equal(JSON.parse(await readFile(join(host.root, 'history.json'), 'utf8')).version, 1)
})

test('cancel stops a worker that ignores SIGTERM after the group leader closes', {
  skip: process.platform === 'win32',
}, async t => {
  const host = await makeHost(t)
  const controller = makeTrainingRuns(host)
  const completion = controller.dispatch({ type: 'train', options: { seed: 92 } })
  let worker
  t.after(async () => {
    await controller.stop()
    if (worker) try { process.kill(worker, 'SIGKILL') } catch {}
  })
  await waitFor(() => {
    worker = Number(controller.state().runs[0]?.train.logs.match(/worker:(\d+)/)?.[1])
    return worker > 0
  })
  const run = controller.state().runs[0]
  const heartbeat = join(run.path, 'heartbeat')
  await delay(80)
  await access(heartbeat)
  await controller.dispatch({ type: 'cancel', jobId: run.train.id })
  await completion
  assert.equal(run.train.status, 'canceled')
  const finalHeartbeat = await readFile(heartbeat, 'utf8')
  await delay(250)
  assert.equal(await readFile(heartbeat, 'utf8'), finalHeartbeat, 'worker continued to run after cancel completed')
  worker = undefined
})

test('an abandoned job is interrupted on reopen and retains its on-disk telemetry', async t => {
  const host = await makeHost(t)
  const controller = makeTrainingRuns(host)
  await controller.dispatch({ type: 'train', options: { steps: 32 } })
  const history = join(host.root, 'history.json')
  const abandoned = JSON.parse(await readFile(history, 'utf8'))
  const original = abandoned.runs[0].train
  // The extension host can exit before it persists the final state snapshot.
  original.status = 'running'
  original.metrics = []
  delete original.result
  await writeFile(history, JSON.stringify(abandoned))
  const reopened = makeTrainingRuns(host)
  await reopened.ready
  const restored = reopened.state().runs[0].train
  assert.equal(restored.status, 'interrupted')
  assert.deepEqual(restored.metrics.map(point => point.steps), [0, 32])
  assert.equal(reopened.state().activeJobId, undefined)
})

test('the Team Project action resolves valid manifest roots, including a multi-root workspace', async t => {
  const { project } = await makeHost(t)
  const blue = join(project.path, 'blue')
  const red = join(project.path, 'red')
  const blank = join(project.path, 'blank')
  await Promise.all([blue, red, blank].map(path => mkdir(path)))
  await writeFile(join(blue, 'efc.yaml'), 'version: 1\nname: 正式蓝队\n')
  await writeFile(join(red, 'efc.yaml'), 'version: 1\nname: 正式红队\n')
  const uri = fsPath => ({ scheme: 'file', fsPath, toString: () => String(pathToFileURL(fsPath)) })
  const vscode = {
    window: { showQuickPick: async choices => {
      assert.deepEqual(choices.map(item => item.label), ['正式蓝队', '正式红队'])
      return choices[1]
    } },
    workspace: { isTrusted: true, workspaceFolders: [blank, blue, red].map(fsPath => ({ uri: uri(fsPath) })) },
  }
  assert.equal((await resolveTrainingProject(vscode, true)).path, await realpath(red))
  assert.equal((await resolveTrainingProject(vscode, true, uri(blue).toString())).name, '正式蓝队')
  await assert.rejects(resolveTrainingProject(vscode, true, uri(blank).toString()), /efc.yaml/)
  await assert.rejects(resolveTrainingProject(vscode, true, uri(project.path).toString()), /不包含/)
})

test('the packaged page references only webview resources and uses a script nonce', () => {
  const vscode = { Uri: { joinPath: (path, name) => `${path}/${name}` } }
  const webview = { cspSource: 'https://example.test', asWebviewUri: path => `webview:${path}` }
  const html = trainingHtml(vscode, webview, '/media', '<head><link href="./training-center.css"></head>'
    + '<img src="./arena.png"><a href="#runs">runs</a><script defer src="./training-center.js"></script>')
  const nonce = html.match(/script-src 'nonce-([^']+)'/)[1]
  assert.ok(html.includes(`script nonce="${nonce}" defer src="webview:/media/training-center.js"`))
  assert.ok(html.includes('href="webview:/media/training-center.css"'))
  assert.ok(html.includes('src="webview:/media/arena.png"'))
  assert.ok(html.includes('href="#runs"'))
})
