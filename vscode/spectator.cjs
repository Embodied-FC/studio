const { lstat, readFile } = require('node:fs/promises')
const { connect } = require('node:net')
const { lines } = require('./runtime_transport.cjs')

const object = v => !!v && typeof v === 'object' && !Array.isArray(v)
const finite = Number.isFinite
const vector = v => Array.isArray(v) && v.length === 3 && v.every(finite)
const nonnegative = v => Number.isSafeInteger(v) && v >= 0

function parseSnapshot(text) {
  const frame = JSON.parse(text)
  if (!object(frame) || frame.schema_version !== 1 || frame.kind !== 'spectator_truth' ||
      !finite(frame.sim_time_s) || frame.sim_time_s < 0 || !finite(frame.wall_time_ns) || frame.wall_time_ns <= 0 ||
      !nonnegative(frame.generation) || !object(frame.seats) || Object.keys(frame.seats).length > 64)
    throw Error('观战端口返回了无效的真值帧')
  const ball = frame.ball
  if (ball !== null && (!object(ball) || !vector(ball.position) || !(ball.velocity === null || vector(ball.velocity))))
    throw Error('观战端口返回了无效的球状态')
  const seats = Object.entries(frame.seats).map(([id, seat]) => {
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(id) || !object(seat) || !nonnegative(seat.team_id) ||
        !(seat.player_number === null || (nonnegative(seat.player_number) && seat.player_number > 0)) ||
        !vector(seat.position) || !finite(seat.yaw))
      throw Error('观战端口返回了无效的机器人状态')
    return { id, team: seat.team_id, player: seat.player_number, position: seat.position, yaw: seat.yaw }
  })
  // Project only display values into the webview; the endpoint and token stay in the host.
  return { simTime: frame.sim_time_s, generation: frame.generation,
    ball: ball && { position: ball.position, velocity: ball.velocity }, seats }
}

async function readEndpoint(file) {
  const owner = await lstat(file)
  if (!owner.isFile() || owner.size > 4096 || (process.getuid && (owner.uid !== process.getuid() || owner.mode & 0o077)))
    throw Error('观战连接文件须为当前用户私有')
  const config = JSON.parse(await readFile(file, 'utf8'))
  if (!object(config) || (config.host !== undefined && config.host !== '127.0.0.1') ||
      !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
      typeof config.token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(config.token))
    throw Error('无效的观战连接信息')
  return { port: config.port, token: config.token }
}

function followSpectator(file, update, { timeout = 90000, interval = 100 } = {}) {
  let stopped = false, pending, limited = false, socket, poll, throttle
  const deadline = Date.now() + timeout
  const startup = setTimeout(() => finish('未收到仿真真值'), timeout)
  function finish(detail) {
    if (stopped) return
    stop()
    update({ phase: 'error', detail })
  }
  function stop() {
    stopped = true
    clearTimeout(startup)
    clearTimeout(poll)
    clearTimeout(throttle)
    socket?.destroy()
  }
  function emit() {
    if (stopped || !pending) return
    const frame = pending
    pending = undefined
    update({ phase: 'live', frame })
    throttle = setTimeout(() => { limited = false; if (pending) { limited = true; emit() } }, interval)
  }
  async function start() {
    try {
      const { port, token } = await readEndpoint(file)
      if (stopped) return
      socket = connect({ host: '127.0.0.1', port })
      socket.on('connect', () => socket.write(`${JSON.stringify({ token })}\n`))
      lines(socket, text => {
        pending = parseSnapshot(text)
        clearTimeout(startup)
        if (!limited) { limited = true; emit() }
      }, () => finish('无法读取仿真真值'))
      socket.once('close', () => finish('观战连接已断开'))
    } catch (error) {
      if (stopped) return
      if (error.code === 'ENOENT' && Date.now() < deadline) poll = setTimeout(start, interval)
      else finish(error instanceof SyntaxError ? '无效的观战连接信息' : error.message)
    }
  }
  update({ phase: 'connecting' })
  void start()
  return stop
}

module.exports = { followSpectator, parseSnapshot }
