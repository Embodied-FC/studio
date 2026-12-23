const { spawn } = require('node:child_process')
const { constants } = require('node:fs')
const { open, realpath, stat } = require('node:fs/promises')
const { isIP } = require('node:net')
const { constants: { signals } } = require('node:os')
const { dirname, isAbsolute, join, relative, resolve, sep, win32 } = require('node:path')
const { parseDocument } = require('yaml')
const { platforms, prepareImageTask, readImage, runImageTask } = require('./images.cjs')

const manifestName = 'efc.yaml'
const operations = Object.freeze({
  build: {},
  package: { option: 'platform', values: platforms },
  run: {},
  play: { option: 'arena', example: 'localhost:8080' },
  deploy: { option: 'robot', example: '192.168.10.102' },
  publish: {},
})
const componentNames = Object.freeze(['perception', 'brain', 'motion', 'models', 'robot'])
const maxManifest = 64 * 1024
const cancelled = signal => {
  const reason = signal?.reason === 'SIGTERM' ? 'SIGTERM' : 'SIGINT'
  return { ...status(null, reason), cancelled: true }
}
const placeholder = /\{([a-z][a-z0-9_]*)\}/g

function object(value, label, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype)
    throw Error(`${label} must be a mapping`)
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw Error(`${label}: unknown field "${key}"`)
  }
  return value
}

function localPath(value, label) {
  if (typeof value !== 'string' || !value.trim() || /[\p{Cc}\\]/u.test(value) ||
      isAbsolute(value) || win32.isAbsolute(value) || /^[A-Za-z]:/.test(value) ||
      value.split('/').includes('..'))
    throw Error(`${label} must be a path relative to the project, without ".."`)
  return value
}

function readManifest(text) {
  const doc = parseDocument(text, { version: '1.2', schema: 'core', uniqueKeys: true, stringKeys: true })
  if (doc.errors.length || doc.warnings.length) throw Error((doc.errors[0] ?? doc.warnings[0]).message)
  const input = object(doc.toJS({ maxAliasCount: 0 }), manifestName, ['version', 'name', 'components', 'tasks', 'image', 'playtest'])
  if (input.version !== 1) throw Error(`${manifestName}: version must be 1`)
  if ('name' in input && (typeof input.name !== 'string' || !input.name.trim() ||
    input.name.length > 120 || /\p{Cc}/u.test(input.name))) throw Error(`${manifestName}: invalid name`)
  const components = Object.create(null), tasks = Object.create(null)
  if ('components' in input) for (const [id, value] of Object.entries(object(
    input.components, 'components', componentNames
  ))) {
    const list = Array.isArray(value) ? value : [value]
    components[id] = [...new Set(list.map(path => localPath(path, `components.${id}`)))]
  }
  if ('tasks' in input) for (const [id, value] of Object.entries(object(input.tasks, 'tasks', Object.keys(operations)))) {
    const label = `tasks.${id}`
    const { argv, cwd = '.' } = object(value, label, ['argv', 'cwd'])
    if (!Array.isArray(argv) || !argv.length || typeof argv[0] !== 'string' || !argv[0].trim() ||
        !argv.every(arg => typeof arg === 'string' && !arg.includes('\0')))
      throw Error(`${label}.argv must be a nonempty list of strings beginning with an executable`)
    if ([...argv[0].matchAll(placeholder)].length) throw Error(`${label}.argv executable cannot contain a placeholder`)
    const found = new Set(argv.slice(1).flatMap(arg => [...arg.matchAll(placeholder)].map(match => match[1])))
    const { option } = operations[id]
    for (const key of found) if (key !== option) throw Error(`${label}.argv: unknown placeholder {${key}}`)
    if (option && !found.has(option)) throw Error(`${label}.argv must use {${option}}`)
    tasks[id] = { argv, cwd: localPath(cwd, `${label}.cwd`) }
  }
  let playtest
  if ('playtest' in input) {
    const { blueprint, build } = object(input.playtest, 'playtest', ['blueprint', 'build'])
    playtest = {
      blueprint: localPath(blueprint, 'playtest.blueprint'),
      build: localPath(build, 'playtest.build'),
    }
    if (!/\.(?:py|xml)$/i.test(blueprint) || !/\.py$/i.test(build))
      throw Error('playtest needs a .py or .xml blueprint and a .py build script')
  }
  return { version: 1, name: input.name, components, tasks, ...(playtest ? { playtest } : {}),
    ...('image' in input ? { image: readImage(input.image, object, localPath) } : {}) }
}

async function loadProject(path) {
  path = resolve(path)
  const folder = await stat(path).then(info => info.isDirectory(), error => {
    if (error.code === 'ENOENT') return false
    throw error
  })
  const file = folder ? join(path, manifestName) : path
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const info = await handle.stat()
    if (!info.isFile() || info.size > maxManifest) throw Error('must be a regular file up to 64 KiB')
    const buffer = Buffer.alloc(maxManifest + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset > maxManifest) throw Error('must be at most 64 KiB')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset))
    const project = readManifest(text)
    return { ...project, file, root: await realpath(dirname(file)) }
  } catch (error) {
    if (error.code === 'ENOENT') throw error
    throw Error(`${file}: ${error.message}`, { cause: error })
  } finally {
    await handle?.close()
  }
}

async function discoverProject(start) {
  let folder = resolve(start)
  for (;;) {
    try { return await loadProject(join(folder, manifestName)) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    const parent = dirname(folder)
    if (parent === folder) throw Error(`No ${manifestName} found from ${start}`)
    folder = parent
  }
}

const hostname = value => isIP(value) || (value.length <= 253 && value.split('.').every(part =>
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(part)))

function optionValue(id, value) {
  const { option, values, example } = operations[id]
  if (typeof value !== 'string' || !value) throw Error(`efc ${id} requires --${option}`)
  if (values && !values.includes(value)) throw Error(`--${option} must be ${values.join(' or ')}`)
  if (id === 'deploy' && !hostname(value)) throw Error(`--${option} must be an IP address or hostname, e.g. ${example}`)
  if (id === 'play') {
    const hostPort = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(value)
    if (!hostPort || (hostPort[1] ? isIP(hostPort[1]) !== 6 : !hostname(hostPort[2])) ||
        Number(hostPort[3]) < 1 || Number(hostPort[3]) > 65535)
      throw Error(`--${option} must be host:port, e.g. ${example}`)
  }
  return value
}

const inside = (root, location) => {
  const path = relative(root, location)
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
}

async function projectPath(project, path) {
  const location = await realpath(resolve(project.root, path))
  if (!inside(project.root, location)) throw Error(`${path} resolves outside the project`)
  return location
}

function hasTask(project, id) {
  return Boolean(project.tasks[id] || (id === 'package' && project.image))
}

async function prepareTask(project, id, value) {
  if (!Object.hasOwn(operations, id)) throw Error(`Unknown EFC task: ${id}`)
  const task = project.tasks[id]
  if (!task && id === 'package' && project.image)
    return prepareImageTask(project, value === undefined ? project.image.platform : optionValue(id, value), projectPath)
  if (!task) throw Error(`${id} is unavailable: tasks.${id} is not configured in ${manifestName}`)
  const option = operations[id].option ? optionValue(id, value) : undefined
  const argv = [task.argv[0], ...task.argv.slice(1).map(arg =>
    arg.replace(placeholder, () => option))]
  const cwd = await projectPath(project, task.cwd)
  if (!(await stat(cwd)).isDirectory()) throw Error(`tasks.${id}.cwd is not a directory`)
  return { cwd, argv }
}

function status(code, signal) {
  return { code: code ?? 128 + (signals[signal] ?? 0), signal, cancelled: false }
}

function runTask(task, options = {}) {
  return task.image ? runImageTask(task, options, runCommand) : runCommand(task, options)
}

function runCommand({ cwd, argv }, { stdio = ['ignore', 'inherit', 'inherit'], signal, onStdout, onStderr } = {}) {
  if (signal?.aborted) return Promise.resolve(cancelled(signal))
  const windows = process.platform === 'win32'
  return new Promise((resolve, reject) => {
    const proc = spawn(argv[0], argv.slice(1), { cwd, stdio, shell: false, detached: !windows, windowsHide: true })
    proc.stdout?.on('data', onStdout ?? (() => {}))
    proc.stderr?.on('data', onStderr ?? (() => {}))
    let timer, stopping = false, closed = false
    function settle(error, result) {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      if (error) reject(error)
      else resolve(result)
    }
    function send(sig) {
      try { process.kill(-proc.pid, sig); return true }
      catch (error) { if (error.code !== 'ESRCH') return proc.kill(sig); return false }
    }
    function stop() {
      if (stopping) return
      stopping = true
      if (!proc.pid) return
      if (windows) {
        const kill = spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/pid', String(proc.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true })
        kill.once('error', () => proc.kill('SIGTERM'))
        kill.once('exit', code => { if (code !== 0) proc.kill('SIGTERM') })
        return
      }
      if (send('SIGTERM')) {
        timer = setTimeout(() => {
          send('SIGKILL')
          timer = undefined
          if (closed) settle(null, cancelled(signal))
        }, 1500)
      }
    }
    proc.once('error', error => settle(stopping ? null : error, cancelled(signal)))
    proc.once('close', (code, reason) => {
      closed = true
      if (!stopping) settle(null, status(code, reason))
      else if (!timer || !send(0)) settle(null, cancelled(signal))
    })
    signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted) stop()
  })
}

module.exports = { componentNames, discoverProject, hasTask, loadProject, manifestName, operations, optionValue,
  prepareTask, projectPath, readManifest, runTask }
