import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import roboverse from '../vscode/roboverse.cjs'

const exec = promisify(execFile)

test('RoboVerse attach passes only fleet identity to the native reader', async t => {
  const work = await mkdtemp(join(tmpdir(), 'brain-roboverse-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const directory = join(work, 'fleet')
  const runner = join(work, 'deploy/studio/run_t2_native_debug.py')
  await mkdir(join(work, 'deploy/studio'), { recursive: true })
  await writeFile(runner, '')
  await mkdir(directory)
  await writeFile(join(directory, 'fleet.json'), JSON.stringify({ schema: 1, seats: [{ name: 'blue_2' }] }))
  const truth = join(work, 'simulator/spectator.json')
  const vscode = { workspace: { getConfiguration: () => ({ get: name =>
    name === 'roboverseSdkRoot' ? join(work, 'pinned-sdk') : undefined }) },
  window: {
    showQuickPick: async options => options[1],
    showOpenDialog: async ({ canSelectFolders }) => [{ scheme: 'file', fsPath: canSelectFolders ? directory : truth }]
  } }
  const context = { asAbsolutePath: path => join(work, path), globalStorageUri: { fsPath: work } }
  const source = join(work, 'subtree.xml'), hash = 'a'.repeat(64)
  const plan = await roboverse.roboversePlan(vscode, context, { attach: true, source, hash,
    project: { mode: 'xml' }, graph: { id: 'StrikerPlay' }, hostPython: 'python3' }, work, assert.fail)
  t.after(() => plan.dispose())
  await plan.initialize(assert.fail)
  const args = plan.command()
  assert.deepEqual(args.slice(0, 16),
    ['python3', '-B', '-u', runner, '--workspace', work, '--source', source,
      '--graph', 'StrikerPlay', '--hash', hash, '--seat', 'blue_2', '--fleet-run-dir', directory])
  assert.equal(args.includes(truth), false)
  assert.equal(Object.values(plan.env).includes(truth), false)
  assert.equal(plan.spectator, truth)
  assert.equal(plan.env.BRAIN_STUDIO_ROOT, join(work, 'pinned-sdk'))
  await plan.dispose()
  assert.equal(JSON.parse(await readFile(join(directory, 'fleet.json'), 'utf8')).schema, 1)
})

test('RoboVerse deploys to the simulator-declared directory and does not stop another owner', async t => {
  const work = await mkdtemp(join(tmpdir(), 'brain-roboverse-launch-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const directory = join(work, 'match-fleet'), app = join(work, 'brain-t2'), simulator = join(work, 'simulator')
  const runner = join(work, 'deploy/studio/run_t2_native_debug.py'), fleet = join(work, 'deploy/fleet/fleet.py')
  await Promise.all([join(work, 'deploy/studio'), join(work, 'deploy/fleet'), join(app, 'overlay'),
    join(app, 'integration-overlay'), simulator].map(path => mkdir(path, { recursive: true })))
  const script = `
import json, sys
from pathlib import Path
args = sys.argv[1:]
run = Path(args[args.index("--run-dir") + 1])
if args[0] == "up":
    run.mkdir()
    (run / "fleet.json").write_text(json.dumps({"run_id": args[args.index("--run-id") + 1]}))
    assert args[args.index("--studio-trace-seat") + 1] == "blue_2"
else:
    (run / "down").touch()
`
  const endpoints = join(simulator, 'hardware_endpoints.json')
  await Promise.all([
    writeFile(runner, ''),
    writeFile(fleet, script),
    writeFile(join(app, 'overlay/local_setup.bash'), ''),
    writeFile(join(app, 'integration-overlay/local_setup.bash'), ''),
    writeFile(endpoints, JSON.stringify({ blue_2: {} })),
    writeFile(join(simulator, 'match.json'), JSON.stringify({ schema_version: 1,
      fleet_readiness_required: true, fleet_run_dir: directory }))
  ])
  const vscode = { workspace: { getConfiguration: () => ({ get: () => undefined }) }, window: {
    showOpenDialog: async ({ canSelectFolders }) => [{ scheme: 'file', fsPath: canSelectFolders ? app : endpoints }],
    showQuickPick: async choices => choices[1],
    showWarningMessage: async (_, __, choice) => choice
  } }
  const context = { asAbsolutePath: name => join(work, name), globalStorageUri: { fsPath: work } }
  const plan = await roboverse.roboversePlan(vscode, context, { source: join(work, 'subtree.xml'), hash: 'a'.repeat(64),
    project: { mode: 'xml' }, graph: { id: 'StrikerPlay' },
    hostPython: process.env.SOURCE_IDE_PYTHON || 'python3' }, work, () => {})
  await plan.initialize(() => {})
  const manifest = join(directory, 'fleet.json')
  assert.match(JSON.parse(await readFile(manifest, 'utf8')).run_id, /^[a-f0-9]{32}$/)
  assert.equal(plan.command().includes(directory), true)
  await writeFile(manifest, JSON.stringify({ run_id: 'f'.repeat(32) }))
  await plan.dispose()
  await assert.rejects(readFile(join(directory, 'down')), { code: 'ENOENT' })
})

test('RoboVerse accepts a consistent hardware-only v2 lineup before asking for a seat', async t => {
  const work = await mkdtemp(join(tmpdir(), 'brain-roboverse-ten-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const simulator = join(work, 'match'), app = join(work, 'brain-t2'), directory = join(work, 'fleet')
  const endpointFile = join(simulator, 'hardware_endpoints.json')
  const manifestFile = join(simulator, 'match.json')
  await Promise.all(['deploy/studio', 'deploy/fleet', 'match', 'brain-t2/overlay',
    'brain-t2/integration-overlay'].map(path => mkdir(join(work, path), { recursive: true })))
  await Promise.all(['deploy/studio/run_t2_native_debug.py', 'deploy/fleet/fleet.py',
    'brain-t2/overlay/local_setup.bash', 'brain-t2/integration-overlay/local_setup.bash']
    .map(path => writeFile(join(work, path), '')))
  const manifest = { schema_version: 2, match_mode: 'hardware_only', fleet_readiness_required: true,
    fleet_run_dir: directory, team_numbers: [117, 118], hardware_bind: '127.0.0.1', rgbd: false }
  const endpoints = {}
  for (const [index, side] of ['blue', 'red'].entries()) {
    for (const [slot, role] of ['goal_keeper', 'striker', 'striker', 'defender', 'defender'].entries()) {
      endpoints[`${side}_${slot + 1}`] = { host: manifest.hardware_bind, port: 51647 + index * 5 + slot,
        team: index + 1, team_number: manifest.team_numbers[index], player: slot + 1, role, rgbd: false }
    }
  }
  const info = { source: join(work, 'subtree.xml'), hash: 'a'.repeat(64), project: { mode: 'xml' },
    graph: { id: 'StrikerPlay' }, hostPython: 'python3' }
  const context = { asAbsolutePath: name => join(work, name), globalStorageUri: { fsPath: work } }
  let seatMenus = 0
  const vscode = { workspace: { getConfiguration: () => ({ get: () => undefined }) }, window: {
    showOpenDialog: async ({ canSelectFolders }) => [{ scheme: 'file', fsPath: canSelectFolders ? app : endpointFile }],
    showQuickPick: async (choices, { title }) => {
      if (title === '选择原生调试席位') {
        seatMenus++
        assert.equal(choices.length, 10)
        assert.deepEqual(new Set(choices), new Set(Object.keys(endpoints)))
        return 'red_4'
      }
      return choices[1]
    },
    showWarningMessage: async (_, __, choice) => choice
  } }
  async function readPlan(match = manifest, lineup = endpoints) {
    await Promise.all([writeFile(manifestFile, JSON.stringify(match)), writeFile(endpointFile, JSON.stringify(lineup))])
    return roboverse.roboversePlan(vscode, context, info, work, assert.fail)
  }
  const plan = await readPlan()
  const args = plan.command()
  assert.equal(args[args.indexOf('--seat') + 1], 'red_4')
  assert.equal(args[args.indexOf('--fleet-run-dir') + 1], directory)
  await plan.dispose()

  await assert.rejects(readPlan({ ...manifest, schema_version: 3 }), /不支持.*版本/)
  await assert.rejects(readPlan({ ...manifest, match_mode: 'mixed' }), /hardware_only/)
  const { red_5: last, ...nine } = endpoints
  await assert.rejects(readPlan(manifest, nine), /两队各五席/)
  await assert.rejects(readPlan(manifest, { ...nine, red_5: { ...last, team_number: 117 } }), /red_5/)
  await assert.rejects(readPlan(manifest, { ...nine, red_5: { ...last, port: endpoints.red_4.port } }), /red_5/)
  await assert.rejects(readPlan(manifest, { ...nine, red_5: { ...last, rgbd: true } }), /red_5/)
  await assert.rejects(readPlan({ ...manifest, seats: { ...nine, red_5: { ...last, player: 4 } } }), /match.json 席位.*red_5/)
  assert.equal(seatMenus, 1)
})

test('RoboVerse deploys the combo artifact built from one commit, or installs a selected archive', async t => {
  const cases = [
    { name: 'build standard app' },
    { name: 'build trace app', trace: true },
    { name: 'reject wrong trace SDK HEAD', trace: true, wrongHead: true, error: /trace SDK HEAD 必须为/ },
    { name: 'reject wrong trace SDK ref', trace: true, wrongRef: true, error: /BRAIN_STUDIO_TRACE_REF 必须为/ },
    { name: 'use archive', existingArchive: true }
  ]
  for (const { name, trace, wrongHead, wrongRef, error, existingArchive } of cases) {
    await t.test(name, async t => {
      const build = !existingArchive
      const previous = new Map(['BRAIN_STUDIO_TRACE_ROOT', 'BRAIN_STUDIO_TRACE_REF'].map(key => [key, process.env[key]]))
      for (const key of previous.keys()) delete process.env[key]
      if (wrongRef) process.env.BRAIN_STUDIO_TRACE_REF = 'e'.repeat(40)
      t.after(() => {
        for (const [key, value] of previous) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      })
      const work = await mkdtemp(join(tmpdir(), 'brain-roboverse package '))
      t.after(() => rm(work, { recursive: true, force: true }))
      const endpoints = join(work, 'hardware_endpoints.json')
      const existing = join(work, 'downloaded.tar.gz')
      const native = join(work, 'deploy/robot-app/build.sh')
      const integration = join(work, 'deploy/robot-app/build-integration.sh')
      const fleet = join(work, 'deploy/fleet/fleet.py')
      await Promise.all(['deploy/studio', 'deploy/fleet', 'deploy/robot-app'].map(path =>
        mkdir(join(work, path), { recursive: true })))
      await exec('git', ['init', '--quiet'], { cwd: work })
      await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
        'commit', '--quiet', '--allow-empty', '-m', 'build input'], { cwd: work })
      const ref = (await exec('git', ['rev-parse', 'HEAD'], { cwd: work })).stdout.trim()
      await Promise.all([
        writeFile(join(work, 'deploy/studio/run_t2_native_debug.py'),
          `TRACE_SDK_COMMIT = "${wrongHead ? 'f'.repeat(40) : ref}"\n`),
        writeFile(endpoints, JSON.stringify({ blue_2: {} })),
        writeFile(existing, 'combo'),
        writeFile(native, `
set -euo pipefail
mkdir -p "$BRAIN_APP_OUTPUT"
printf '%s\\n' "$T2_REF" "$T2_INTEGRATION_REF" "$BRAIN_APP_BASE_IMAGE" "\${BRAIN_STUDIO_TRACE_REF:-}" > "$BRAIN_APP_OUTPUT/native.env"
tail=
if [[ -n "\${BRAIN_STUDIO_TRACE_ROOT:-}" ]]; then tail=-trace; fi
printf 'native' > "$BRAIN_APP_OUTPUT/brain-t2-\${T2_REF:0:7}-kilted-arm64$tail.tar.gz"
`),
        writeFile(integration, `
set -euo pipefail
test -f "$1/overlay/local_setup.bash"
test ! -e "$1/integration-overlay"
printf '%s\\n' "$T2_REF" "$T2_INTEGRATION_REF" "$BRAIN_APP_BASE_IMAGE" "\${BRAIN_STUDIO_TRACE_REF:-}" > "$BRAIN_APP_OUTPUT/integration.env"
cmp "$BRAIN_APP_OUTPUT/native.env" "$BRAIN_APP_OUTPUT/integration.env"
tail=
if [[ -n "\${BRAIN_STUDIO_TRACE_ROOT:-}" ]]; then tail=-trace; fi
printf 'combo' > "$BRAIN_APP_OUTPUT/brain-t2-\${T2_REF:0:7}-kilted-arm64$tail-roboverse.tar.gz"
`),
        writeFile(fleet, `
import json, sys
from pathlib import Path
cmd, *args = sys.argv[1:]
if cmd == "install-app":
    archive, app = map(Path, args)
    overlays = ["overlay"]
    if archive.read_text() == "combo":
        overlays.append("integration-overlay")
    for overlay in overlays:
        (app / overlay).mkdir(parents=True)
        (app / overlay / "local_setup.bash").touch()
    (app / "archive").write_text(str(archive))
elif cmd == "up":
    def opt(name):
        return args[args.index(name) + 1]
    app = Path(opt("--app"))
    assert (app / "integration-overlay/local_setup.bash").is_file()
    run = Path(opt("--run-dir"))
    run.mkdir()
    (run / "fleet.json").write_text(json.dumps({"run_id": opt("--run-id"),
        "archive": (app / "archive").read_text(), "image": opt("--image")}))
else:
    assert cmd == "down"
`)
      ])
      const vscode = { workspace: { getConfiguration: () => ({ get: key => ({
        roboverseSdkRoot: join(work, 'sdk'),
        roboverseTraceSdkRoot: trace ? work : undefined
      })[key] }) }, window: {
        showOpenDialog: async ({ openLabel }) => [{ scheme: 'file',
          fsPath: openLabel.includes('hardware_endpoints.json') ? endpoints : existing }],
        showQuickPick: async choices => choices[build ? 0 : 2],
        showWarningMessage: async (_, __, choice) => choice
      } }
      const context = { asAbsolutePath: name => join(work, name), globalStorageUri: { fsPath: work } }
      const plan = await roboverse.roboversePlan(vscode, context, { source: join(work, 'subtree.xml'), hash: 'a'.repeat(64),
        project: { mode: trace ? 'python' : 'xml' }, graph: { id: 'StrikerPlay' },
        hostPython: process.env.SOURCE_IDE_PYTHON || 'python3' }, work, () => {})
      try {
        const args = plan.command()
        const run = args[args.indexOf('--fleet-run-dir') + 1]
        const output = join(run, '..', 'build')
        if (error) {
          await assert.rejects(plan.initialize(assert.fail), error)
          await assert.rejects(readFile(join(output, 'native.env')), { code: 'ENOENT' })
          await assert.rejects(readFile(join(run, 'fleet.json')), { code: 'ENOENT' })
          return
        }
        await plan.initialize(() => {})
        const { archive, image } = JSON.parse(await readFile(join(run, 'fleet.json'), 'utf8'))
        assert.equal(image, process.env.BRAIN_APP_BASE_IMAGE || 'booster-t2:1.9.0.6')
        if (build) {
          const suffix = trace ? '-trace' : ''
          assert.equal(archive, join(output, `brain-t2-${ref.slice(0, 7)}-kilted-arm64${suffix}-roboverse.tar.gz`))
          assert.equal(await readFile(join(output, 'integration.env'), 'utf8'), `${ref}\n${ref}\n${image}\n${trace ? ref : ''}\n`)
        } else {
          assert.equal(archive, existing)
        }
      } finally {
        await plan.dispose()
      }
    })
  }
})
