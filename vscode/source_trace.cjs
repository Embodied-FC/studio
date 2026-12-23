const MAX_BYTES = 32 * 1024 * 1024
const MAX_RECORD_BYTES = 1024 * 1024
const MAX_FRAMES = 20_000
const MAX_EVENTS = 200_000
const MAX_FRAME_EVENTS = 256
const TEACHER = 'brain_teacher_v1'
const BT_STATUS = ['IDLE', 'RUNNING', 'SUCCESS', 'FAILURE', 'SKIPPED']
const BT_META_NODES = new Set(['SubTree', 'SubTreePlus', 'Condition'])

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const has = (value, key) => Object.hasOwn(value, key)
const counter = value => Number.isSafeInteger(value) && value >= 0
const identifier = value => typeof value === 'string' && value.length > 0 &&
  Buffer.byteLength(value) <= 256 && value.trim() !== ''
const player = value => counter(value) || identifier(value)

function fail(line, reason) {
  throw Error(`轨迹第 ${line} 行：${reason}`)
}

function validateValue(value, line, depth = 0) {
  if (depth > 20) fail(line, '数据嵌套超过 20 层')
  if (typeof value === 'number' && !Number.isFinite(value)) fail(line, '数值必须有限')
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) validateValue(value[key], line, depth + 1)
  }
}

function* records(text) {
  // Python's trace_record is often exported as an indented standalone object.
  let single
  try { single = JSON.parse(text) } catch { /* Try line-delimited records below. */ }
  if (single !== undefined) {
    const line = text.slice(0, text.search(/\S/)).split('\n').length
    if (Buffer.byteLength(text) > MAX_RECORD_BYTES) fail(line, '单条记录超过 1 MiB')
    yield { data: single, line }
    return
  }
  for (let start = 0, line = 1; start < text.length; line++) {
    const newline = text.indexOf('\n', start)
    const end = newline === -1 ? text.length : newline
    const raw = text.slice(start, end).trim()
    start = end + 1
    if (!raw) continue
    if (Buffer.byteLength(raw) > MAX_RECORD_BYTES) fail(line, '单条记录超过 1 MiB')
    let data
    try { data = JSON.parse(raw) } catch { fail(line, '不是有效的 JSON 记录') }
    yield { data, line }
  }
}

function checkHash(data, latest, line) {
  if (!has(data, 'sourceHash')) return false
  if (typeof data.sourceHash !== 'string' || !/^[0-9a-f]{64}$/.test(data.sourceHash))
    fail(line, '源码摘要 sourceHash 格式无效')
  if (data.sourceHash !== latest.hash) fail(line, '源码摘要与当前文件不符，请打开录制时的版本')
  return true
}

function addMatch(index, key, candidate) {
  const candidates = index.get(key)
  if (candidates) candidates.push(candidate)
  else index.set(key, [candidate])
}

function sourceIndex(latest) {
  const addresses = new Map(), actionNames = new Map()
  for (const graph of latest.graphs) {
    for (const node of graph.nodes) {
      const candidate = { graph: graph.id, node: node.id, label: node.label || node.id, source: node }
      addMatch(addresses, JSON.stringify([graph.id, node.id]), candidate)
      if (latest.mode !== 'xml' || node.outputs?.length || BT_META_NODES.has(node.kind)) continue
      // A long-form <Action ID="…"> has kind Action and label "Action · …".
      const prefix = 'Action \u00b7 '
      const name = node.kind === 'Action' && candidate.label.startsWith(prefix)
        ? candidate.label.slice(prefix.length) : node.kind
      if (name) addMatch(actionNames, name, candidate)
    }
  }
  return { addresses, actionNames }
}

function mapped(candidates, label, values, missing = '当前源码找不到对应节点') {
  if (candidates?.length === 1) {
    const { graph, node, label: display } = candidates[0]
    return { graph, node, label: display, values }
  }
  return { graph: '', node: '', label, values, unmatched: true,
    error: candidates?.length ? '当前源码有多个对应节点，无法定位' : missing }
}

function pythonFrame(data, line, addresses) {
  if (!has(data, 'result') || !Array.isArray(data.events) || data.events.length > MAX_FRAME_EVENTS)
    fail(line, 'Python 记录需要 result，事件数不得超过 256')
  const events = data.events.map(event => {
    if (!isObject(event) || !identifier(event.graph) || !identifier(event.node) ||
        !identifier(event.function) || !isObject(event.inputs) ||
        (has(event, 'error') && !identifier(event.error)))
      fail(line, 'Python 调用事件缺少有效的 graph、node、function 或 inputs')
    const values = { inputs: event.inputs }
    if (has(event, 'output')) values.output = event.output
    if (has(event, 'line')) values.line = event.line
    const exact = addresses.get(JSON.stringify([event.graph, event.node]))
    const candidates = exact?.filter(({ source }) => event.node === 'entry'
      ? event.function === event.graph
      : event.node.startsWith('call:') && source.function === event.function)
    const result = mapped(candidates, event.function, values)
    if (event.error) {
      result.status = 'ERROR'
      result.error = result.error ? `${result.error}；${event.error}` : event.error
    }
    return result
  })
  return { tick: 0, player: 'Python', events, result: data.result }
}

function streamFrame(data, line, addresses) {
  if (!identifier(data.graph) || !counter(data.tick) || !player(data.player))
    fail(line, '逐帧记录需要有效的 graph、tick 和 player')
  if (!Array.isArray(data.events) || !data.events.length || data.events.length > MAX_FRAME_EVENTS)
    fail(line, '逐帧记录应有 1 至 256 个事件')
  const events = data.events.map(event => {
    if (!isObject(event) || !identifier(event.node) || !isObject(event.values))
      fail(line, '逐帧事件需要有效的 node 和 values')
    const exact = addresses.get(JSON.stringify([data.graph, event.node]))
    return mapped(exact, `${data.graph} / ${event.node}`, event.values)
  })
  const frame = { tick: data.tick, player: String(data.player), events }
  if (has(data, 'result')) frame.result = data.result
  return frame
}

function readTeacherFrame(data, line, runtimeNames, runtimeUids, { addresses, verified, mode, graph }) {
  if (data.kind !== 'frame' || !counter(data.tick) || !isObject(data.observation) ||
      !player(data.observation.player_id) || !isObject(data.post_bt))
    fail(line, 'T2 帧缺少有效的 tick、observation.player_id 或 post_bt')
  const { leaves, bt_nodes: btNodes, graph_nodes: graphNodes, ...post } = data.post_bt
  if (!Array.isArray(leaves) || leaves.length > MAX_FRAME_EVENTS)
    fail(line, 'T2 帧缺少 post_bt.leaves 或叶事件超过 256')
  const events = leaves.map(leaf => {
    if (!isObject(leaf) || !identifier(leaf.name) || !counter(leaf.uid) ||
        !counter(leaf.status) || leaf.status >= BT_STATUS.length)
      fail(line, 'T2 叶事件缺少有效的 name、uid 或 status')
    // Repeated registration names are not source addresses; UID only detects ambiguity.
    if (!runtimeNames.has(leaf.name)) runtimeNames.set(leaf.name, leaf.uid)
    else if (runtimeNames.get(leaf.name) !== leaf.uid) runtimeNames.set(leaf.name, null)
    if (!runtimeUids.has(leaf.uid)) runtimeUids.set(leaf.uid, leaf.name)
    else if (runtimeUids.get(leaf.uid) !== leaf.name) runtimeUids.set(leaf.uid, null)
    return leaf
  })
  const result = { ...post, observation: data.observation }
  for (const key of ['commands', 'skill_receipts', 'decision_event', 'time_ns']) {
    if (has(data, key)) result[key] = data[key]
  }
  const frame = { tick: data.tick, player: String(data.observation.player_id), events, result }
  if (mode === 'python') {
    if (!verified || !Array.isArray(graphNodes) || graphNodes.length > MAX_FRAME_EVENTS)
      fail(line, 'Python 原生分支轨迹需要匹配的源码摘要与分支记录')
    frame.preciseEvents = graphNodes.map(event => {
      if (!isObject(event) || !identifier(event.graph) || !/^branch:[0-9]+$/.test(event.node) ||
          (graph && graph !== event.graph) || typeof event.taken !== 'boolean')
        fail(line, 'Python 原生分支事件缺少有效的图、节点或分支结果')
      const candidates = addresses.get(JSON.stringify([event.graph, event.node]))
        ?.filter(candidate => candidate.source.kind === 'Branch')
      return mapped(candidates, `${event.graph} / ${event.node}`, { taken: event.taken })
    })
  } else if (has(data.post_bt, 'bt_nodes')) {
    if (!verified || !Array.isArray(btNodes) || btNodes.length > MAX_FRAME_EVENTS)
      fail(line, '原生节点轨迹需要匹配的源码摘要，事件数不得超过 256')
    frame.preciseEvents = btNodes.map(event => {
      if (!isObject(event) || !identifier(event.graph) || !identifier(event.node) || !identifier(event.name) ||
          (graph && graph !== event.graph) || !counter(event.uid) ||
          !counter(event.status) || event.status >= BT_STATUS.length)
        fail(line, '原生节点事件缺少有效的图、节点、名称、UID 或状态')
      const candidates = addresses.get(JSON.stringify([event.graph, event.node]))
      return { ...mapped(candidates, event.name, { uid: event.uid, registration: event.name }),
        status: BT_STATUS[event.status] }
    })
  }
  return frame
}

function teacherEvents(leaves, actionNames, runtimeNames, runtimeUids, graph) {
  return leaves.map(leaf => {
    const ambiguous = runtimeNames.get(leaf.name) === null || runtimeUids.get(leaf.uid) === null
    const candidates = ambiguous ? undefined : actionNames.get(leaf.name)?.filter(n => !graph || n.graph === graph)
    const missing = ambiguous ? '记录中的叶名称或 UID 有歧义，无法定位' : '当前 XML 找不到同名动作叶'
    return { ...mapped(candidates, leaf.name, { uid: leaf.uid }, missing), status: BT_STATUS[leaf.status] }
  })
}

function mapTeacherFrame(frame, actionNames, names, uids, graph) {
  const { preciseEvents, ...rest } = frame
  return { ...rest, events: preciseEvents ?? teacherEvents(frame.events, actionNames, names, uids, graph) }
}

function restrictTeacherActions(header, actions, line) {
  if (!has(header, 'studioUniqueLeaves')) return
  if (!Array.isArray(header.studioUniqueLeaves) || !header.studioUniqueLeaves.every(identifier))
    fail(line, 'T2 叶节点索引无效')
  const unique = new Set(header.studioUniqueLeaves)
  for (const key of actions.keys()) if (!unique.has(key)) actions.delete(key)
}

// Keep UID ambiguity across the entire session, even when its first frame ages out.
function liveTrace(latest, graph, origin, attached = false) {
  const { addresses, actionNames } = sourceIndex(latest)
  const names = new Map(), uids = new Map(), buffer = []
  const seenLeaves = new Map()
  let matchedCalls = 0
  let bytes = 0, line = 0, count = 0, verified = true, header, footer, kind
  function push(data) {
    line++
    if (!isObject(data) || footer) fail(line, '无效的会话记录')
    validateValue(data, line)
    const hashed = checkHash(data, latest, line)
    if (line === 1 && data.kind === 'header') {
      if (!['python', 'xml'].includes(latest.mode) || (latest.mode === 'python' && !hashed) || data.schema !== TEACHER)
        fail(line, 'T2 轨迹需要对应的 XML 或已验证的 Python 蓝图')
      restrictTeacherActions(data, actionNames, line)
      header = data
      return false
    }
    if (header && data.kind === 'footer') {
      if (!counter(data.frames) || (!attached && data.frames !== count) || data.frames < count ||
          !counter(data.dropped) || data.write_failed !== false) fail(line, 'T2 文件尾无效')
      footer = data
      if (footer.dropped && buffer.length) buffer.at(-1).frame.result.recording = `丢失 ${footer.dropped} 帧`
      return true
    }
    const type = header ? TEACHER : has(data, 'tick') ? 'stream' : 'python'
    if (kind && type !== kind) fail(line, '同一会话不能混用不同轨迹格式')
    kind = type
    let frame
    if (header) {
      frame = readTeacherFrame(data, line, names, uids,
        { addresses, verified: hashed || !!header.sourceHash, graph, mode: latest.mode })
      if (frame.preciseEvents) matchedCalls += frame.preciseEvents.filter(event => !event.unmatched).length
      else for (const leaf of frame.events) seenLeaves.set(leaf.name, leaf)
      if (names.size > 65536 || uids.size > 65536) fail(line, 'T2 叶节点索引超过上限')
    } else if (type === 'python') {
      const skipped = data.studioSkipped === graph && data.events?.length === 0 &&
        data.result?.output?.skipped === 'ball_not_visible'
      if (!hashed || (!skipped && data.events?.[0]?.graph !== graph)) fail(line, 'Python 调用入口与选中图不符')
      frame = pythonFrame(data, line, addresses)
      frame.tick = data.studioTick ?? data.result?.observation?.tick ?? count
      if (!counter(frame.tick)) fail(line, '无效的 tick')
    } else {
      if (data.graph !== graph) fail(line, `运行图与 ${graph} 不符`)
      frame = streamFrame(data, line, addresses)
    }
    verified &&= hashed || !!header?.sourceHash
    if (!header) matchedCalls += frame.events.filter(event => event.graph === graph && !event.unmatched).length
    count++
    const size = Buffer.byteLength(JSON.stringify(frame))
    buffer.push({ frame, size })
    bytes += size
    while (buffer.length > 128 || (bytes > 4 * 1024 * 1024 && buffer.length > 1)) bytes -= buffer.shift().size
    return true
  }
  function snapshot() {
    const frames = buffer.map(({ frame }) => header
      ? mapTeacherFrame(frame, actionNames, names, uids, graph) : frame)
    return { hash: latest.hash, origin, verified, frames }
  }
  return { push, snapshot, get count() { return count }, get incomplete() { return !!header && !footer },
    get matched() {
      return matchedCalls > 0 || (!!header && teacherEvents([...seenLeaves.values()], actionNames, names, uids, graph)
        .some(event => !event.unmatched))
    } }
}

function readTrace(text, latest) {
  if (!latest || typeof latest.hash !== 'string' || !Array.isArray(latest.graphs) || !latest.graphs.length)
    throw Error('请先打开并解析一份有效的源码')
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES)
    throw Error('轨迹超过 32 MiB，请按场景裁剪')
  const { addresses, actionNames } = sourceIndex(latest)
  const frames = [], runtimeNames = new Map(), runtimeUids = new Map()
  let origin, verified = true, headerHash = false, count = 0, footer
  for (const { data, line } of records(text.replace(/^\uFEFF/, ''))) {
    if (!isObject(data)) fail(line, '每条记录必须是 JSON 对象')
    validateValue(data, line)
    const hashed = checkHash(data, latest, line)
    if (!origin) {
      if (data.kind === 'header') {
        if (data.schema !== TEACHER) fail(line, '不支持此 T2 轨迹版本')
        if (!['python', 'xml'].includes(latest.mode) || (latest.mode === 'python' && !hashed))
          fail(line, 'T2 轨迹需要对应的 XML 或已验证的 Python 蓝图')
        restrictTeacherActions(data, actionNames, line)
        origin = TEACHER
        headerHash = hashed
        continue
      }
      origin = has(data, 'result') && !has(data, 'tick') ? 'Python' : 'Booster / ROS 2'
    }
    if (origin === TEACHER && data.kind === 'footer' && !footer) {
      if (data.frames !== frames.length || !counter(data.dropped) || data.write_failed !== false)
        fail(line, 'T2 文件尾与已读帧数不符，或录制写入失败')
      footer = data
      continue
    }
    if (footer) fail(line, 'T2 文件尾之后不能有其他记录')
    if (frames.length >= MAX_FRAMES) fail(line, '帧数超过 20000，请按场景裁剪')
    if (origin === 'Python' && frames.length) fail(line, 'Python 轨迹必须是单个 JSON 对象')
    const frame = origin === TEACHER ? readTeacherFrame(data, line, runtimeNames, runtimeUids,
      { addresses, verified: hashed || headerHash, mode: latest.mode })
      : origin === 'Python' ? pythonFrame(data, line, addresses) : streamFrame(data, line, addresses)
    if ((count += frame.preciseEvents?.length ?? frame.events.length) > MAX_EVENTS) fail(line, '事件数超过 200000，请按场景裁剪')
    verified &&= hashed || headerHash
    frames.push(frame)
  }
  if (!frames.length) throw Error('轨迹没有可回放的帧')
  if (origin === TEACHER) {
    for (let i = 0; i < frames.length; i++)
      frames[i] = mapTeacherFrame(frames[i], actionNames, runtimeNames, runtimeUids)
    if (!footer || footer.dropped) {
      frames.at(-1).result.recording = !footer ? '缺少 T2 文件尾，录制可能不完整'
        : `录制端报告丢失 ${footer.dropped} 帧`
    }
  }
  return { hash: latest.hash, verified, origin, frames }
}

module.exports = { readTrace, liveTrace }
