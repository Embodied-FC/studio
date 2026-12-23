const { targets, launchPlan, findT2, encodeInputs, retiredMuJoCo } = require('./runtime_targets.cjs')
const { policySession } = require('./t2_policies.cjs')
const transport = require('./runtime_transport.cjs')
const { roboversePlan } = require('./roboverse.cjs')
const { followSpectator } = require('./spectator.cjs')
const { liveTrace } = require('./source_trace.cjs')

function createRuntime(vscode, context, editors) {
  let output
  function log(text) {
    if (!output && vscode.window.createOutputChannel) {
      output = vscode.window.createOutputChannel('EFC Studio · RoboVerse')
      context.subscriptions?.push(output)
    }
    output?.append(text)
  }
  return function bind({ mode, send, resolve, available, nativeGraph }) {
    if (!['python', 'xml', 'booster'].includes(mode)) throw Error('运行调试只支持源码蓝图')
    const { window } = vscode
    const capabilities = () => targets(mode, mode === 'xml' || (mode === 'python' && nativeGraph))
    let current, state = { phase: 'idle', target: mode === 'booster' ? 'booster' : 'offline' }
    const active = owner => current === owner && !owner.closing
    function update(phase, detail, pid) {
      state = { phase, target: current?.target || state.target, detail, pid, mode: current?.mode }
      send({ event: 'runtimeState', ...state })
    }
    function flush(owner) {
      clearTimeout(owner.flushTimer)
      owner.flushTimer = undefined
      if (owner.pending) send({ event: 'traceLive', trace: owner.trace.snapshot() })
      owner.pending = false
    }
    function finish(owner, error, cancelled = false) {
      if (current !== owner || !owner) return
      if (owner.closing) return owner.closing
      clearTimeout(owner.timeout)
      flush(owner)
      const detail = owner.detail
      owner.closing = Promise.resolve().then(async () => {
        try {
          owner.stopStatus?.()
          owner.stopSpectator?.()
          if (owner.stopSpectator) send({ event: 'spectatorState', phase: 'idle' })
          await owner.shutdown?.()
          await owner.dispose?.()
        } catch (cleanup) {
          error = Error([error?.message, `清理运行会话失败：${cleanup.message}`].filter(Boolean).join(' · '))
        }
        if (current !== owner) return
        const message = error?.message
        if (!cancelled) send({ event: 'traceStopped', error: message })
        const note = owner.trace.count && !owner.trace.matched ? '未匹配到当前图的节点' : ''
        update(message ? 'error' : cancelled ? 'idle' : 'ended', message ||
          (cancelled ? undefined : [note, detail, `${owner.trace.count} 帧`].filter(Boolean).join(' · ')))
        current = undefined
      })
      if (owner.shutdown || owner.dispose) update('stopping', detail, state.pid)
      return owner.closing
    }
    const stop = () => finish(current)
    editors.add(stop)
    async function start(info, target, manual) {
      if (current || !available()) throw Error('当前窗口已有会话或不可见')
      const attach = info.attach
      if (target === 'mujoco') throw retiredMuJoCo()
      const capability = capabilities().find(t => t.id === target)
      if (!(attach ? capability?.attach : capability?.launch))
        throw Error(capability?.reason || '不支持的运行目标')
      const { project, graph, scope } = info
      const roboverse = target === 'roboverse'
      const owner = current = { target, mode: attach ? 'attach' : 'launch',
        trace: liveTrace(project, graph.id, capability.label, attach) }
      update('starting', graph.id)
      const fail = error => finish(owner, error)
      const callbacks = {
        fail,
        ready(pid) {
          if (!active(owner)) return
          owner.pid = pid
          if (!roboverse) update(attach ? 'attached' : 'running', owner.detail, pid)
        },
        record(record) {
          if (!active(owner)) return
          if (!owner.trace.push(record) || !owner.trace.count) return
          clearTimeout(owner.timeout)
          if (roboverse && state.phase === 'starting') update(attach ? 'attached' : 'running', owner.detail, owner.pid)
          owner.pending = true
          owner.flushTimer ??= setTimeout(() => flush(owner), 100)
        },
        end(error) {
          if (active(owner)) finish(owner, error || (!owner.trace.count ? Error('运行已结束，没有收到所选图的事件') :
            !attach && owner.trace.incomplete ? Error('原生录制意外结束，缺少文件尾') : undefined))
        }
      }
      try {
        let plan, selected
        // The offline broker is keyed by the policy set, but its teacher trace remains unverified.
        const session = mode === 'xml' && target === 'offline'
          ? await policySession(vscode.workspace, findT2(info.source, scope), project.hash)
          : { hash: project.hash }
        if (!active(owner)) return
        if (roboverse) {
          plan = await roboversePlan(vscode, context, { ...info, hash: session.hash }, findT2(info.source, scope), log)
          if (!plan) return finish(owner, null, true)
          if (!active(owner)) return plan.dispose()
          owner.dispose = plan.dispose
        } else if (attach) {
          const choices = await transport.running({ target, hash: session.hash, graph: graph.id })
          if (!choices.length) throw Error(`未找到已登记的 ${graph.id} 进程，请检查运行目标和源码版本`)
          selected = await window.showQuickPick(choices, { title: '附加进程 · 只读' })
          if (!selected) return finish(owner, null, true)
        } else {
          plan = await launchPlan(vscode, context, { ...info, mode, target, hash: session.hash, manual })
          if (!plan) return finish(owner, null, true)
        }
        if (!active(owner)) return
        await info.verify()
        await session.verify?.()
        if (!active(owner) || !available()) return finish(owner, null, true)
        if (attach && !roboverse) {
          owner.detail = '只读观测'
          owner.shutdown = transport.observe(selected.session, callbacks)
          return
        }
        owner.detail = plan.detail
        if (roboverse) {
          await plan.initialize(detail => { if (active(owner)) update('starting', detail) })
          if (!active(owner)) return
          await info.verify()
          if (!active(owner)) return
          owner.stopStatus = plan.status(detail => {
            if (active(owner) && state.phase === 'starting') update('starting', detail, owner.pid)
          })
          if (plan.spectator) owner.stopSpectator = followSpectator(plan.spectator, value => {
            if (active(owner)) send({ event: 'spectatorState', ...value })
          })
        }
        if (target !== 'ros2') owner.timeout = setTimeout(() => fail(Error('等待运行首帧超时')), 90000)
        owner.shutdown = transport.runProducer(plan, plan.command(), callbacks)
      } catch (e) {
        if (active(owner)) { await fail(e); throw e }
      }
    }
    async function dispatch(method, data) {
      if (method === 'runtimeInfo') return { targets: capabilities(), state }
      if (method === 'runtimeStop') return stop()
      if (!vscode.workspace.isTrusted || !available()) throw Error('请先打开受信任的本地工作区')
      if (!['runtimeStart', 'runtimeAttach'].includes(method)) throw Error('未知运行操作')
      let manual
      if (data && Object.hasOwn(data, 'inputs')) {
        if (method !== 'runtimeStart' || mode !== 'python' || data.target !== 'offline')
          throw Error('工作台手动输入仅用于 Python Offline 启动')
        manual = encodeInputs(data.inputs)
      }
      const info = await resolve(data)
      const graph = info.project.graphs.find(g => g.id === data.graph)
      if (!graph) throw Error('所选图已不存在')
      return start({ ...info, graph, attach: method === 'runtimeAttach' }, data.target, manual)
    }
    return { dispatch, stop, busy: () => !!current, dispose() { editors.delete(stop); return stop() } }
  }
}

module.exports = { createRuntime }
