#!/usr/bin/env node
const { discoverProject, loadProject, operations, prepareTask, runTask } = require('./project.cjs')
const { version } = require('./package.json')

const usage = `Usage: efc [--project <directory or efc.yaml>] <command>

  lab <command>                        Train, evaluate or export a skill
  build                                Compile the robot application
  package [--platform linux/arm64|linux/amd64]
                                       Build the application's OCI artifact
  run                                  Run with a local virtual robot
  play --arena localhost:8080          Join an Arena
  deploy --robot 192.168.10.102       Deploy to a robot
  publish                              Publish the artifact

Project commands use a trusted efc.yaml. Package uses tasks.package if declared,
otherwise it builds and verifies the image described by image.
Use --dry-run to show the plan without building or executing anything.`

function argumentsOf(argv) {
  let id, project, dryRun = false
  const supplied = new Map()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') { dryRun = true; continue }
    if (arg === '--project' || ['--platform', '--arena', '--robot'].includes(arg)) {
      if (supplied.has(arg)) throw Error(`Option repeated: ${arg}`)
      const value = argv[++i]
      if (!value || value.startsWith('-')) throw Error(`${arg} needs a value`)
      supplied.set(arg, value)
      continue
    }
    if (id || !Object.hasOwn(operations, arg)) throw Error(`Unexpected argument: ${arg}`)
    id = arg
  }
  if (!id) throw Error('Select an EFC command. Run efc --help for usage.')
  project = supplied.get('--project')
  supplied.delete('--project')
  const option = operations[id].option && `--${operations[id].option}`
  for (const flag of supplied.keys()) if (flag !== option) throw Error(`${flag} is not supported by efc ${id}`)
  return { id, project, option: supplied.get(option), dryRun }
}

async function main(argv) {
  if (argv[0] === 'lab') {
    const { join } = require('node:path')
    const local = join(__dirname, '..', 'lab', '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
    const python = process.env.EFC_LAB_PYTHON || (require('node:fs').existsSync(local) ? local : process.platform === 'win32' ? 'python' : 'python3')
    const child = require('node:child_process').spawn(python, ['-I', '-B', '-m', 'efc_lab.cli', ...argv], { stdio: 'inherit' })
    const terminate = () => child.kill('SIGTERM')
    process.once('SIGTERM', terminate)
    try {
      const [code, signal] = await require('node:events').once(child, 'exit')
      return code ?? (signal === 'SIGINT' ? 130 : 143)
    } finally {
      process.off('SIGTERM', terminate)
    }
  }
  if (argv.some(arg => arg === '--help' || arg === '-h') || !argv.length) {
    console.log(usage)
    return 0
  }
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-V')) {
    console.log(version)
    return 0
  }
  const args = argumentsOf(argv)
  const project = args.project ? await loadProject(args.project) : await discoverProject(process.cwd())
  const task = await prepareTask(project, args.id, args.option)
  if (args.dryRun) {
    console.log(JSON.stringify(task, null, 2))
    return 0
  }
  const controller = new AbortController()
  const interrupt = () => controller.abort()
  const terminate = () => controller.abort('SIGTERM')
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  try {
    return (await runTask(task, { signal: controller.signal })).code
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}

main(process.argv.slice(2)).then(code => { process.exitCode = code }, error => {
  console.error(`efc: ${error.message}`)
  process.exitCode = error.code === 'ENOENT' ? 127 : error.code === 'EACCES' ? 126 : 2
})
