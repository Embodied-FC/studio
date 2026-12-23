const { constants } = require('node:fs')
const { open, stat } = require('node:fs/promises')
const { readTrace } = require('./source_trace.cjs')

const READ_BYTES = 256 * 1024
const LINE_BYTES = 1024 * 1024
const WINDOW_BYTES = 4 * 1024 * 1024
const WINDOW_ROWS = 128
const MARKER_BYTES = 64
const STREAM = 'Booster / ROS 2'

async function followTrace(path, latest, { signal, onTrace, onStop, interval = 350, validate, onFrames }) {
  const chosen = await stat(path)
  if (!chosen.isFile()) throw Error('实时跟随只支持本地普通文件')
  if (signal.aborted) return false
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK || 0))
  let timer, stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    void file.close().catch(() => {})
  }
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) { stop(); return false }

  const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino
  const replaced = () => Error('轨迹已截断或替换，请重新选择文件')
  const streamOnly = () => Error('实时跟随只支持 Booster 或 ROS 2 的 JSONL 逐帧轨迹')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const decode = bytes => {
    try { return decoder.decode(bytes) }
    catch { throw Error('轨迹包含无效的 UTF-8') }
  }
  async function read(length, position) {
    const buffer = Buffer.allocUnsafe(length)
    const { bytesRead } = await file.read(buffer, 0, length, position)
    return buffer.subarray(0, bytesRead)
  }
  function parse(text) {
    // Classify before mapping; in particular, a T2 header is never treated as a frame.
    const end = text.indexOf('\n')
    let first
    try { first = JSON.parse(end < 0 ? text : text.slice(0, end)) }
    catch { throw Error('实时轨迹包含无效的 JSON 记录') }
    if (!first || first.kind === 'header' || !Object.hasOwn(first, 'tick')) throw streamOnly()
    const trace = readTrace(text, latest)
    if (trace.origin !== STREAM) throw streamOnly()
    validate?.(trace)
    return trace
  }

  let offset, skipFirst, partial = [], partialBytes = 0, rows = [], windowBytes = 0, marker = Buffer.alloc(0)
  function consume(bytes) {
    let start = 0
    const lines = []
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start)
      const end = newline < 0 ? bytes.length : newline
      if (!skipFirst) {
        partialBytes += end - start
        if (partialBytes > LINE_BYTES) throw Error('轨迹单条记录超过 1 MiB')
        if (end > start) partial.push(bytes.subarray(start, end))
      }
      if (newline < 0) break
      if (!skipFirst && partialBytes) {
        const line = decode(Buffer.concat(partial, partialBytes)).trim()
        if (line) lines.push(line)
      }
      skipFirst = false
      partial = []
      partialBytes = 0
      start = end + 1
    }
    if (!lines.length) return
    const trace = parse(lines.join('\n'))
    for (const [index, frame] of trace.frames.entries()) {
      const length = Buffer.byteLength(lines[index]) + 1
      const verified = trace.verified || Object.hasOwn(JSON.parse(lines[index]), 'sourceHash')
      rows.push({ frame, length, verified })
      windowBytes += length
      while (rows.length > WINDOW_ROWS || windowBytes > WINDOW_BYTES) windowBytes -= rows.shift().length
    }
    onTrace({ ...trace, verified: rows.every(row => row.verified), frames: rows.map(row => row.frame) })
    onFrames?.(trace.frames, trace.hash)
  }

  async function pull() {
    const current = await stat(path).catch(() => { throw replaced() })
    if (!sameFile(chosen, current) || current.size < offset) throw replaced()
    if (marker.length && !(await read(marker.length, offset - marker.length)).equals(marker)) throw replaced()
    if (offset === current.size) return
    const bytes = await read(Math.min(current.size - offset, READ_BYTES), offset)
    if (!bytes.length && !stopped) throw replaced()
    offset += bytes.length
    marker = Buffer.from(bytes.length >= MARKER_BYTES
      ? bytes.subarray(-MARKER_BYTES) : Buffer.concat([marker, bytes]).subarray(-MARKER_BYTES))
    if (!stopped) consume(bytes)
  }
  async function tick() {
    try { await pull() }
    catch (e) {
      if (!stopped) { stop(); onStop(e.message) }
    }
    if (!stopped) timer = setTimeout(tick, interval)
  }

  try {
    const initial = await file.stat()
    if (!initial.isFile() || !sameFile(chosen, initial)) throw replaced()
    if (initial.size) {
      // Check the start once, even when backfilling from the tail of a large file.
      const prefix = await read(Math.min(initial.size, LINE_BYTES + 1), 0)
      const first = decode(prefix.subarray(0, prefix.lastIndexOf(10) + 1)).match(/\S[^\n]*/)?.[0].trim()
      if (first) parse(first)
      else if (initial.size > LINE_BYTES) throw streamOnly()
    }
    offset = Math.max(0, initial.size - READ_BYTES)
    skipFirst = offset > 0 && (await read(1, offset - 1))[0] !== 10
    if (!stopped) await pull()
    if (stopped) return false
    timer = setTimeout(tick, interval)
    return true
  } catch (e) {
    stop()
    if (signal.aborted) return false
    throw e
  }
}

module.exports = { followTrace }
