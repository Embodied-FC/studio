const { randomBytes } = require('node:crypto')

const isSeat = seat => typeof seat === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(seat)
const validSeat = seat => seat === null || isSeat(seat)

function watchUrl({ browserUrl, controlToken }, embedded) {
  const url = new URL(browserUrl)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.pathname !== '/watch' || url.search || url.hash)
    throw Error('无效的 Arena 观战地址')
  if (embedded || controlToken !== undefined) url.searchParams.set('studio', '1')
  if (embedded) url.searchParams.set('embed', '1')
  if (controlToken !== undefined) {
    if (typeof controlToken !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(controlToken))
      throw Error('无效的 Arena 调试凭据')
    url.hash = controlToken
  }
  return url
}

function playtestBrowserUrl(session) {
  return watchUrl(session, false).toString()
}

function startPlaytestWebview({ channel, frameUrl, origin }) {
  const vscode = acquireVsCodeApi()
  const frame = document.querySelector('iframe')
  const status = document.querySelector('[role=status]')
  const open = document.querySelector('#open')
  const retry = document.querySelector('#retry')
  let seat = null, watchTimer, ended = false
  const send = (type, data) => vscode.postMessage({ channel, type, ...data })
  const select = () => frame.contentWindow?.postMessage({ source: 'efc-studio', type: 'select-player', seat }, origin)

  function connect() {
    clearTimeout(watchTimer)
    retry.hidden = true
    status.textContent = '正在连接 Arena…'
    frame.src = frameUrl
    watchTimer = setTimeout(() => {
      status.textContent = 'Arena 未连接。可以重试或在浏览器中打开。'
      retry.hidden = false
    }, 10000)
  }

  window.addEventListener('message', event => {
    const message = event.data
    if (!message || ended) return
    if (event.source === frame.contentWindow) {
      if (event.origin !== origin || message.source !== 'efc-arena') return
      if (message.type === 'ready') {
        clearTimeout(watchTimer)
        retry.hidden = true
        status.textContent = 'Arena 已连接'
        select()
      } else if (message.type === 'select-player' && (message.seat === null ||
          typeof message.seat === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(message.seat))) {
        seat = message.seat
        send('select-player', { seat })
      } else if (message.type === 'rerun-from-frame' && Number.isFinite(message.simTime) && message.simTime >= 0) {
        send('rerun-from-frame', { simTime: message.simTime })
      }
      return
    }
    if (message.channel !== channel) return
    if (message.type === 'select-player') {
      seat = message.seat
      select()
    } else if (message.type === 'open-result') {
      open.disabled = false
      if (!message.ok) status.textContent = '无法打开浏览器，请重试。'
    } else if (message.type === 'rerun-result') {
      frame.contentWindow?.postMessage({ source: 'efc-studio', type: 'rerun-result', ok: message.ok }, origin)
    } else if (message.type === 'ended') {
      ended = true
      clearTimeout(watchTimer)
      frame.remove()
      open.disabled = true
      retry.hidden = true
      status.textContent = message.detail
    }
  })

  open.addEventListener('click', () => {
    open.disabled = true
    send('open-external')
  })
  retry.addEventListener('click', connect)
  const features = document.featurePolicy?.features() ?? []
  const loopback = features.includes('loopback-network') ? 'loopback-network'
    : features.includes('local-network-access') ? 'local-network-access' : ''
  if (loopback) frame.allow = `${loopback} 'src'`
  frame.addEventListener('load', () => { if (!ended) select() })
  connect()
  send('ready')
}

function html(url, channel) {
  const nonce = randomBytes(24).toString('base64')
  const input = JSON.stringify({ origin: url.origin, frameUrl: url.href, channel }).replace(/</g, '\\u003c')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${url.origin}; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<title>Arena Playtest</title>
<style nonce="${nonce}">
body{display:flex;flex-direction:column;height:100vh;margin:0;padding:0;background:var(--vscode-editor-background);color:var(--vscode-editor-foreground)}
header{flex:none;display:flex;align-items:center;gap:12px;justify-content:space-between;padding:8px 12px;border-bottom:1px solid var(--vscode-panel-border)}
[role=status]{color:var(--vscode-descriptionForeground)}
nav{display:flex;gap:6px}
button{padding:5px 11px;border:1px solid var(--vscode-button-border,transparent);border-radius:2px;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);font:inherit;cursor:pointer;white-space:nowrap}
button:hover:enabled{background:var(--vscode-button-secondaryHoverBackground)}
button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}
button:disabled{opacity:.55;cursor:default}
iframe{flex:1;min-height:0;width:100%;border:0}
</style></head><body>
<header><span role="status">正在连接 Arena…</span><nav aria-label="Arena"><button type="button" hidden id="retry">重试连接</button><button type="button" id="open">在浏览器中打开</button></nav></header>
<iframe title="Arena 3D 比赛" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer"></iframe>
<script nonce="${nonce}">(${startPlaytestWebview})(${input})</script>
</body></html>`
}

function createPlaytestView(vscode, { onSelect = () => {}, onOpenExternal, onRerun } = {}) {
  let current, selection

  const openExternal = url => onOpenExternal ? onOpenExternal(url) : vscode.env.openExternal(vscode.Uri.parse(url))

  function post(view, type, data) {
    return view.panel.webview.postMessage({ channel: view.channel, type, ...data })
  }

  function show(session, { preserveFocus = false } = {}) {
    if (typeof session?.id !== 'string' || !session.id) throw Error('无效的 Arena 比赛会话')
    const external = playtestBrowserUrl(session)
    const embedded = watchUrl(session, true)
    if (current?.id === session.id && !current.ended) {
      current.panel.reveal(undefined, preserveFocus)
      return current.panel
    }
    current?.panel.dispose()
    const port = Number(embedded.port)
    const panel = vscode.window.createWebviewPanel('brainStudio.playtest', 'Arena Playtest', {
      viewColumn: vscode.ViewColumn.Beside, preserveFocus,
    }, {
      enableScripts: true,
      localResourceRoots: [],
      portMapping: [{ webviewPort: port, extensionHostPort: port }],
    })
    const view = { id: session.id, panel, channel: randomBytes(24).toString('hex') }
    current = view
    const subscription = panel.webview.onDidReceiveMessage(async message => {
      if (current !== view || message?.channel !== view.channel) return
      if (message.type === 'ready') {
        if (view.ended) void post(view, 'ended', { detail: view.ended })
        else void post(view, 'select-player', { seat: selection?.id === view.id ? selection.seat : null })
        return
      }
      if (view.ended) return
      if (message.type === 'open-external') {
        if (view.opening) return
        view.opening = true
        let ok = false
        try { ok = (await openExternal(external)) !== false } catch { /* Report through the view. */ }
        finally { view.opening = false }
        if (current === view && !view.ended) void post(view, 'open-result', { ok })
      } else if (message.type === 'select-player' && validSeat(message.seat)) {
        selection = { id: view.id, seat: message.seat }
        onSelect(view.id, message.seat)
      } else if (message.type === 'rerun-from-frame' && onRerun && !view.rerunning &&
          Number.isFinite(message.simTime) && message.simTime >= 0) {
        view.rerunning = true
        let ok = false
        try { ok = (await onRerun(view.id, message.simTime)) !== false } catch { /* Report through the view. */ }
        finally { view.rerunning = false }
        if (current === view && !view.ended) void post(view, 'rerun-result', { ok })
      }
    })
    panel.onDidDispose(() => {
      subscription.dispose()
      if (current === view) current = undefined
    })
    panel.webview.html = html(embedded, view.channel)
    return panel
  }

  function select(id, seat) {
    if (seat === '') seat = null
    if (!validSeat(seat) || (current?.id === id && current.ended)) return
    selection = { id, seat }
    if (current?.id === id) void post(current, 'select-player', { seat })
  }

  function end(id, detail = '比赛已结束') {
    if (selection?.id === id) selection = undefined
    if (current?.id !== id || current.ended) return
    current.ended = String(detail || '比赛已结束')
    void post(current, 'ended', { detail: current.ended })
  }

  return { show, select, end, dispose: () => current?.panel.dispose() }
}

module.exports = { createPlaytestView, playtestBrowserUrl }
