const { spawn } = require('node:child_process')
const { connect } = require('node:net')
const { lstat, readFile, readdir } = require('node:fs/promises')
const { homedir } = require('node:os')
const { join } = require('node:path')

const registry = join(homedir(), '.brain-studio', 'sessions')
const limit = 1024 * 1024

function lines(input, receive, fail) {
  let pending = '', failed = false
  function error(reason) {
    if (!failed) { failed = true; fail(reason) }
  }
  input.setEncoding('utf8')
  input.on('data', chunk => {
    if (failed) return
    const parts = (pending + chunk).split('\n')
    pending = parts.pop()
    try {
      if (Buffer.byteLength(pending) > limit) throw Error('运行记录超过 1 MiB')
      for (const line of parts) {
        if (Buffer.byteLength(line) > limit) throw Error('运行记录超过 1 MiB')
        if (line.trim()) receive(line)
      }
    } catch (e) { error(e) }
  })
  input.once('end', () => { if (pending.trim()) error(Error('运行记录在行中间中断')) })
  input.on('error', error)
}

function childProcess(command, args, options) {
  const proc = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: 'pipe', windowsHide: true })
  let detail = '', ended = false
  proc.stdin.on('error', () => {})
  proc.stderr.setEncoding('utf8').on('data', part => { detail = (detail + part).slice(-2000) })
  proc.on('error', e => { detail = e.message })
  lines(proc.stdout, options.line, options.fail)
  const closed = new Promise(resolve => proc.once('close', (code, signal) => {
    ended = true
    resolve()
    options.close(code === 0 ? null : Error(detail.trim() || `运行进程异常退出：${signal || code}`))
  }))
  return async () => {
    if (ended) return
    if (options.eof) proc.stdin.end()
    else proc.kill('SIGTERM')
    const kill = setTimeout(() => { if (!ended) proc.kill('SIGKILL') }, 13000)
    await closed
    clearTimeout(kill)
  }
}

function runProducer(config, command, callbacks) {
  const args = ['-I', '-B', '-u', config.broker, '--target', config.target, '--graph', config.graph,
    '--hash', config.hash, '--directory', config.registry || registry, '--', ...command]
  let ready = false
  return childProcess(config.hostPython, args, {
    cwd: config.cwd, env: config.env, eof: true, fail: callbacks.fail, close: callbacks.end,
    line(text) {
      const record = JSON.parse(text)
      if (ready) return callbacks.record(record)
      if (!Number.isSafeInteger(record.debugPid) || record.debugPid <= 0) throw Error('运行宿主未返回进程 ID')
      ready = true
      callbacks.ready(record.debugPid)
    }
  })
}

async function running({ hash, graph, target, directory = registry }) {
  let files
  try {
    const dir = await lstat(directory)
    if (!dir.isDirectory() || (process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o077))))
      throw Error('调试进程目录必须由当前用户独占')
    files = await readdir(directory)
  } catch (e) { if (e.code === 'ENOENT') return []; throw e }
  const choices = []
  for (const file of files) {
    if (!/^[0-9a-f]{32}\.json$/.test(file)) continue
    try {
      const path = join(directory, file)
      const stat = await lstat(path)
      if (!stat.isFile() || stat.size > 4096 || (process.getuid &&
          (stat.uid !== process.getuid() || (stat.mode & 0o077)))) continue
      const session = JSON.parse(await readFile(path, 'utf8'))
      const { pid, port, token } = session
      if (session.sourceHash !== hash || session.graph !== graph || session.target !== target ||
          !Number.isSafeInteger(pid) || pid < 1 || !Number.isInteger(port) || port < 1 || port > 65535 ||
          typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) continue
      process.kill(pid, 0)
      choices.push({ label: `${graph} · PID ${pid}`, description: target, session })
    } catch { /* A finished or partially registered process is not attachable. */ }
  }
  return choices
}

function observe({ pid, port, token }, callbacks) {
  const socket = connect({ host: '127.0.0.1', port })
  const timeout = setTimeout(() => socket.destroy(Error('调试进程握手超时')), 4000)
  let ready = false
  socket.on('connect', () => socket.write(token))
  lines(socket, text => {
    const record = JSON.parse(text)
    if (ready) return callbacks.record(record)
    if (record.ready !== true) throw Error('调试进程身份验证失败')
    ready = true
    clearTimeout(timeout)
    callbacks.ready(pid)
  }, callbacks.fail)
  socket.on('close', () => {
    clearTimeout(timeout)
    callbacks.end(ready ? null : Error('进程已退出或拒绝订阅'))
  })
  return () => { socket.destroy() }
}

module.exports = { runProducer, running, observe, lines }
