const { randomUUID } = require('node:crypto')
const { rename, rm, writeFile } = require('node:fs/promises')
const { join } = require('node:path')

const fieldPath = /^[A-Za-z_][\w-]*(?:\.(?:[A-Za-z_][\w-]*|\d+))*$/
const comparisonPattern = /([^\s=<>!]+)\s*(==|!=|>=|<=|>|<)\s*("(?:\\[\s\S]|[^"\\])*"|[^\s"]+)/y
const conjunctionPattern = /\s+and\s+/y
const maxComparisons = 8
const decisionExample = 'ball_distance < 0.5 and selected_action != "Shoot"'
const operators = new Map(Object.entries({ '==': 'eq', '!=': 'ne', '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte' }))
const operatorNames = new Set(operators.values())
const forbiddenFields = new Set(['__proto__', 'prototype', 'constructor'])
const frameFields = new Set(['tick', 'player', 'result'])
const eventFields = new Set(['status', 'values'])
const clockFields = ['mode', 'paused', 'sim_time_s', 'match_time_s', 'physics_steps',
  'control_ticks', 'decision_ticks', 'event_seq', 'step_unit']
const finite = value => typeof value === 'number' && Number.isFinite(value)
const scalar = value => value === null || typeof value === 'string' || typeof value === 'boolean' || finite(value)
const identifier = value => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && Buffer.byteLength(value) <= 256
const ownField = (object, key) => object && typeof object === 'object'
  ? Object.getOwnPropertyDescriptor(object, key)?.value : undefined

function compileCondition(condition) {
  const { path, operator, value } = condition ?? {}
  if (typeof path !== 'string' || path.length > 160 || path.trim() !== path || !fieldPath.test(path))
    throw Error('断点字段路径无效')
  const fields = path.split('.')
  if (fields.length > 8 || fields.some(field => forbiddenFields.has(field))) throw Error('断点字段路径无效')
  if (!operatorNames.has(operator)) throw Error('断点运算符无效')
  if (!scalar(value) || (typeof value === 'string' && Buffer.byteLength(value) > 512) ||
      (path === 'ball_distance' && !finite(value)) ||
      (path === 'selected_action' && typeof value !== 'string') ||
      (operator !== 'eq' && operator !== 'ne' && !finite(value))) throw Error('断点比较值与运算符不匹配')
  return { fields, operator, value }
}

function parseCondition(expression) {
  if (typeof expression !== 'string' || expression.length > 1024) throw Error('断点条件无效')
  const text = expression.trim(), all = []
  for (let offset = 0; ; ) {
    if (all.length >= maxComparisons) throw Error(`断点最多支持 ${maxComparisons} 个比较`)
    comparisonPattern.lastIndex = offset
    const match = comparisonPattern.exec(text)
    if (!match) throw Error(`请输入字段比较，例如 taken == true 或 ${decisionExample}`)
    const [, path, symbol, literal] = match
    let value
    try { value = JSON.parse(literal) }
    catch { throw Error('比较值必须是 JSON 标量，字符串需加双引号') }
    const condition = { path, operator: operators.get(symbol), value }
    compileCondition(condition)
    all.push(condition)
    if (comparisonPattern.lastIndex === text.length) break
    conjunctionPattern.lastIndex = comparisonPattern.lastIndex
    if (!conjunctionPattern.test(text)) throw Error('多个比较之间请使用 and')
    offset = conjunctionPattern.lastIndex
  }
  return all.length === 1 ? all[0] : { all }
}

function compileBreakpoint(breakpoint) {
  const { player, graph, node, sourceHash, label, condition } = breakpoint ?? {}
  if (!identifier(player) || !identifier(graph) || !identifier(node) ||
      typeof sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(sourceHash))
    throw Error('断点需要指定比赛席位、源码版本、图和节点')
  const all = condition?.all
  if (all !== undefined && (!Array.isArray(all) || all.length < 2 || all.length > maxComparisons))
    throw Error('断点组合条件无效')
  const tests = Array.from(all ?? [condition], compileCondition)
  const comparisons = tests.map(({ fields, operator, value }) => ({ path: fields.join('.'), operator, value }))
  return {
    player, graph, node, sourceHash, label: identifier(label) ? label : node,
    condition: all ? { all: comparisons } : comparisons[0],
    tests,
  }
}

function matches(frame, event, { fields: [first, ...rest], operator, value }) {
  let actual
  if (!rest.length && (first === 'ball_distance' || first === 'selected_action')) {
    const entry = frame.events.find(call => call && !call.unmatched && call.node === 'entry' && call.graph === event.graph)
    const values = ownField(entry, 'values')
    if (first === 'ball_distance') {
      const inputs = ownField(values, 'inputs')
      // Starter Team uses zero as a placeholder when it has no ball position.
      if (ownField(inputs, 'ball_known') !== true) return false
      actual = ownField(inputs, 'ball_distance')
      if (!finite(actual)) return false
    } else {
      actual = ownField(ownField(values, 'output'), 'intent')
      if (typeof actual !== 'string') return false
      actual = actual.toLowerCase()
      value = value.toLowerCase()
    }
  } else {
    actual = frameFields.has(first) ? ownField(frame, first) :
      eventFields.has(first) ? ownField(event, first) : ownField(ownField(event, 'values'), first)
    for (const key of rest) actual = ownField(actual, key)
  }
  if (!scalar(actual)) return false
  if (operator === 'eq') return actual === value
  if (operator === 'ne') return actual !== value
  if (!finite(actual)) return false
  if (operator === 'gt') return actual > value
  if (operator === 'gte') return actual >= value
  if (operator === 'lt') return actual < value
  return actual <= value
}

function createBreakpointController({ pause, onHit }) {
  const lifetime = new AbortController()
  let active, pending = false, lastHit
  const editable = () => {
    if (lifetime.signal.aborted) throw Error('Playtest 会话已经结束')
    if (pending) throw Error('正在等待比赛确认断点暂停')
  }

  return {
    set(spec) { editable(); active = compileBreakpoint(spec) },
    clear() { active = undefined },
    dispose() { lifetime.abort(); active = undefined },
    get hit() { return lastHit },
    async observe(frame, sourceHash) {
      if (!active || sourceHash !== active.sourceHash || frame?.player !== active.player ||
          !Number.isSafeInteger(frame.tick) || frame.tick < 0 || !Array.isArray(frame.events)) return
      const { tests, ...breakpoint } = active
      const step = frame.events.findIndex(event => event && !event.unmatched &&
        event.graph === breakpoint.graph && event.node === breakpoint.node &&
        tests.every(test => matches(frame, event, test)))
      if (step < 0) return

      // Detach the exact event before the live buffer advances while the clock request is in flight.
      const hit = { sourceHash, breakpoint, frame: structuredClone(frame), step }
      active = undefined
      pending = true
      lastHit = hit
      try {
        try {
          const clock = await pause({ signal: lifetime.signal })
          if (clock?.mode !== 'paused' || clock.paused !== true) throw Error('比赛时钟未确认暂停')
          hit.clock = Object.fromEntries(clockFields.filter(key => scalar(ownField(clock, key)))
            .map(key => [key, ownField(clock, key)]))
        } catch (error) {
          hit.pauseError = error instanceof Error ? error.message : String(error)
        }
        if (!lifetime.signal.aborted) {
          await onHit?.(hit)
          return hit
        }
      } finally {
        pending = false
      }
    },
  }
}

async function persistBreakpointHit(sessionDir, hit) {
  const destination = join(sessionDir, 'breakpoint-hit.json')
  const temporary = join(sessionDir, `.breakpoint-hit-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, `${JSON.stringify(hit, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    await rename(temporary, destination)
  } finally {
    await rm(temporary, { force: true })
  }
  return destination
}

function registerPlaytestBreakpointCommands(vscode, context, { getSession }) {
  const { commands, window } = vscode
  const snapshot = window.createOutputChannel('EFC Studio · Playtest 断点')
  const debugSession = () => {
    const session = getSession()
    if (session?.mode !== 'debug' || !session.breakpoints) throw Error('请先启动 Playtest Debug 会话')
    return session
  }
  const register = (id, callback) => commands.registerCommand(`brainStudio.${id}`, async () => {
    try { await callback() }
    catch (error) { void window.showErrorMessage(`EFC Studio · ${error.message}`) }
  })
  context.subscriptions.push(snapshot,
    register('playtestSetBreakpoint', async () => {
      const session = debugSession()
      const { traceHash, traceTargets, traceSeats } = session
      const seats = [...(traceSeats ?? [])]
      if (!seats.length || !traceTargets?.length || !traceHash) throw Error('正在等待比赛提供已验证的席位和蓝图')
      const player = seats.length === 1 ? seats[0] : await window.showQuickPick(seats, { title: 'Playtest · 选择席位' })
      if (!player) return
      const target = await window.showQuickPick(traceTargets.map(item => ({
        label: item.label || item.node, description: item.graph,
        detail: item.line ? `${item.node} · 第 ${item.line} 行` : item.node, item,
      })), { title: 'Playtest · 选择断点节点', matchOnDescription: true, matchOnDetail: true })
      if (!target) return
      const expression = await window.showInputBox({
        title: 'Playtest · 设置断点条件',
        placeHolder: `例如 taken == true 或 ${decisionExample}`,
        value: /^branch:\d+$/.test(target.item.node) ? 'taken == true' : undefined,
        validateInput: value => {
          try { parseCondition(value) } catch (error) { return error.message }
        },
      })
      if (expression === undefined) return
      if (getSession() !== session || session.traceHash !== traceHash) throw Error('比赛或蓝图已变化，请重新设置断点')
      session.breakpoints.set({ ...target.item, player, sourceHash: traceHash, condition: parseCondition(expression) })
      window.setStatusBarMessage(`Playtest 断点 · ${player} · ${target.label}`, 5000)
    }),
    register('playtestClearBreakpoint', () => {
      debugSession().breakpoints.clear()
      window.setStatusBarMessage('Playtest 断点已清除', 5000)
    }),
    register('playtestShowBreakpointHit', async () => {
      const session = debugSession()
      const hit = session.breakpoints.hit
      if (!hit) throw Error('本场比赛还没有断点快照')
      snapshot.clear()
      snapshot.appendLine(JSON.stringify(hit, null, 2))
      // Always retain a way to inspect the hit if the running source version can no longer be opened.
      let focused = false
      try {
        focused = !!await session.trace?.focusHit(hit)
      } finally {
        if (!focused) snapshot.show(true)
      }
    }),
  )
}

module.exports = { parseCondition, compileBreakpoint, createBreakpointController,
  persistBreakpointHit, registerPlaytestBreakpointCommands }
