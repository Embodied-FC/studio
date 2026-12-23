const { setTimeout: delay } = require('node:timers/promises')
const { followTrace } = require('./source_follow.cjs')

const origin = 'Starter Team'
const seatPattern = /^[a-z][a-z0-9]*_[1-9][0-9]*$/

// The simulator may be ready before there has been a field decision to record.
async function followStarterTrace(file, project, { signal, onTrace, onFrames, onStop, interval = 100 }) {
  const nodes = new Map(project.graphs.map(graph => [
    graph.id, new Map(graph.nodes.map(node => [node.id, node.kind]))
  ]))
  function validate(trace) {
    if (!trace.verified) throw Error('比赛轨迹缺少源码摘要，无法安全定位分支')
    for (const frame of trace.frames) {
      if (!seatPattern.test(frame.player) || frame.events.some(call => call.unmatched ||
          (nodes.get(call.graph)?.get(call.node) === 'Branch' && typeof call.values.taken !== 'boolean')))
        throw Error('比赛轨迹包含无法定位的席位或分支')
    }
  }
  while (!signal.aborted) {
    try {
      return await followTrace(file, project, {
        signal, onStop, interval, validate, onFrames,
        onTrace: tape => onTrace({ ...tape, origin })
      })
    } catch (error) {
      if (signal.aborted) return false
      if (error.code !== 'ENOENT') throw error
      try { await delay(interval, undefined, { signal }) }
      catch (abort) { if (signal.aborted) return false; throw abort }
    }
  }
  return false
}

function createStarterTraces(openSource) {
  const sessions = new Map(), listeners = new Map()
  let next = 0
  function notify(key) {
    for (const fn of listeners.get(key) ?? []) fn(sessions.get(key))
  }
  function listen(uri, fn) {
    const key = uri.toString(), list = listeners.get(key) ?? new Set()
    list.add(fn)
    listeners.set(key, list)
    return { update: () => fn(sessions.get(key)), dispose() {
      list.delete(fn)
      if (!list.size) listeners.delete(key)
    } }
  }
  async function follow(uri, file, { onSeat, onFrame, onTargets, column, expectedHash } = {}) {
    if (uri.scheme !== 'file' || file.scheme !== 'file') throw Error('比赛调试需要本地蓝图与轨迹')
    if (expectedHash !== undefined && (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHash)))
      throw Error('比赛策略的源码摘要无效')
    const key = uri.toString(), abort = new AbortController(), seen = new Map()
    let started = false
    sessions.get(key)?.dispose()
    const session = {
      id: ++next, phase: 'waiting', player: '', hash: expectedHash, tape: undefined, hit: undefined, error: undefined,
      start(project) {
        if (started || abort.signal.aborted || !project?.graphs.length || (expectedHash && project.hash !== expectedHash)) return
        started = true
        session.hash = project.hash
        onTargets?.(project.graphs.flatMap(graph => graph.nodes.map(node =>
          ({ graph: graph.id, node: node.id, label: node.detail ? `${node.label} · ${node.detail}` : node.label,
            line: node.line }))), session.hash)
        function stop(error) {
          if (abort.signal.aborted) return
          session.phase = 'error'
          session.error = error
          notify(key)
        }
        void followStarterTrace(file.fsPath, project, {
          signal: abort.signal, onStop: stop,
          onTrace: tape => {
            if (abort.signal.aborted) return
            session.phase = 'following'
            session.tape = tape
            notify(key)
          },
          onFrames: (frames, hash) => {
            for (const frame of frames) {
              if (abort.signal.aborted) break
              if (frame.tick <= (seen.get(frame.player) ?? -1)) continue
              seen.set(frame.player, frame.tick)
              onFrame?.(frame, hash)
            }
          }
        }).catch(error => stop(error.message))
      },
      selectSeat(seat, fromBlueprint = false) {
        if (abort.signal.aborted || (seat !== '' && (typeof seat !== 'string' || !seatPattern.test(seat)))) return
        if (seat === session.player) return
        session.player = seat
        // Changing seats after a breakpoint should show that seat's own frames.
        session.hit = undefined
        notify(key)
        if (fromBlueprint) onSeat?.(seat)
      },
      async focusHit(hit) {
        if (abort.signal.aborted || !session.tape || hit.sourceHash !== session.hash ||
            !Number.isSafeInteger(hit.step) || !hit.frame?.events?.[hit.step] || hit.frame.events[hit.step].unmatched) return false
        if (!await openSource(uri, column, session.hash) || abort.signal.aborted) return false
        const changed = session.player !== hit.frame.player
        session.player = hit.frame.player
        session.hit = hit
        notify(key)
        if (changed) onSeat?.(session.player)
        return true
      },
      dispose() {
        if (abort.signal.aborted) return
        abort.abort()
        if (sessions.get(key) === session) {
          sessions.delete(key)
          notify(key)
        }
      }
    }
    sessions.set(key, session)
    notify(key)
    try { await openSource(uri, column) }
    catch (error) { session.dispose(); throw error }
    return { dispose: session.dispose, selectSeat: seat => session.selectSeat(seat), focusHit: session.focusHit }
  }
  return { follow, listen, get: uri => sessions.get(uri.toString()), dispose() {
    for (const session of sessions.values()) session.dispose()
  } }
}

module.exports = { createStarterTraces, followStarterTrace }
