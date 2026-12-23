import assert from 'node:assert/strict'
import test from 'node:test'
import { createPlaytestView, playtestBrowserUrl } from '../vscode/playtest_view.cjs'

const match = { id: '/session/one', browserUrl: 'http://127.0.0.1:47391/watch', controlToken: 'a'.repeat(43) }

function fixture(callbacks) {
  const panels = []
  const vscode = {
    ViewColumn: { Beside: -2 },
    window: { createWebviewPanel(type, title, place, options) {
      const messages = [], reveals = []
      let receive, onDispose
      const panel = { type, title, options, place, messages, reveals,
        webview: { onDidReceiveMessage(callback) {
          receive = callback
          return { dispose() { panel.unsubscribed = true } }
        }, postMessage(message) { messages.push(message) } },
        reveal(...args) { reveals.push(args) },
        onDidDispose(callback) { onDispose = callback },
        dispose() { panel.closed = true; onDispose() },
        send(type, data, channel = panel.channel) { return receive({ type, channel, ...data }) },
        get channel() { return panel.webview.html.match(/"channel":"([a-f0-9]+)"/)[1] },
      }
      panels.push(panel)
      return panel
    } },
  }
  return { view: createPlaytestView(vscode, callbacks), panels }
}

test('opens exactly the live loopback watch session, with separate embedded presentation', async () => {
  const opened = []
  const { view, panels } = fixture({ onOpenExternal: url => opened.push(url) })
  const panel = view.show(match, { preserveFocus: true })
  assert.equal(view.show(match), panel)
  assert.equal(panels.length, 1)
  assert.deepEqual(panel.place, { viewColumn: -2, preserveFocus: true })
  assert.deepEqual(panel.options.portMapping, [{ extensionHostPort: 47391, webviewPort: 47391 }])
  assert.match(panel.webview.html, /http:\/\/127\.0\.0\.1:47391\/watch\?studio=1&embed=1#a+/)
  assert.match(panel.webview.html, /frame-src http:\/\/127\.0\.0\.1:47391;/)
  assert.equal(playtestBrowserUrl({ browserUrl: match.browserUrl }), match.browserUrl)
  await panel.send('open-external', { url: 'https://other.example' }, 'wrong-channel')
  await panel.send('open-external', { url: 'https://other.example' })
  assert.deepEqual(opened, [`${match.browserUrl}?studio=1#${match.controlToken}`])
  assert.equal(panel.messages.at(-1).ok, true)
  for (const browserUrl of ['https://127.0.0.1:47391/watch', 'http://127.0.0.1:47391/referee',
    'http://other.example:47391/watch', `${match.browserUrl}?x=1`, `${match.browserUrl}#unchecked`]) {
    assert.throws(() => view.show({ ...match, browserUrl }), /无效的 Arena 观战地址/)
  }
  assert.throws(() => view.show({ ...match, controlToken: 'not-a-debug-token' }), /无效的 Arena 调试凭据/)
  assert.equal(panel.closed, undefined)
})

test('replays current selection on reload and rejects stale panel, match and replay messages', async () => {
  const seats = [], reruns = []
  const { view } = fixture({
    onSelect: (...args) => seats.push(args),
    onRerun: async (...args) => { reruns.push(args); return false },
  })
  view.select(match.id, 'blue1')
  const first = view.show(match)
  await first.send('ready')
  assert.equal(first.messages.at(-1).seat, 'blue1')
  await first.send('select-player', { seat: 'red2' })
  await first.send('select-player', { seat: '../../../tmp' })
  assert.deepEqual(seats, [[match.id, 'red2']])
  await first.send('ready')
  assert.equal(first.messages.at(-1).seat, 'red2')
  await first.send('select-player', { seat: null })
  assert.deepEqual(seats, [[match.id, 'red2'], [match.id, null]])
  await first.send('ready')
  assert.equal(first.messages.at(-1).seat, null)
  view.select(match.id, 'blue1')
  assert.equal(first.messages.at(-1).seat, 'blue1')
  view.select(match.id, '')
  assert.equal(first.messages.at(-1).seat, null)

  await first.send('rerun-from-frame', { simTime: -1 })
  await first.send('rerun-from-frame', { simTime: '12.5' })
  await first.send('rerun-from-frame', { simTime: 12.5, id: '/forged/session' })
  assert.deepEqual(reruns, [[match.id, 12.5]])
  assert.deepEqual(first.messages.at(-1), { channel: first.channel, type: 'rerun-result', ok: false })

  const next = view.show({ ...match, id: '/session/two' })
  assert.equal(first.closed, true)
  assert.equal(first.unsubscribed, true)
  await first.send('select-player', { seat: 'red2' })
  view.end(match.id)
  assert.deepEqual(seats, [[match.id, 'red2'], [match.id, null]])
  await next.send('ready')
  assert.equal(next.messages.at(-1).seat, null)
  view.end('/session/two', '已停止')
  await next.send('select-player', { seat: 'blue2' })
  await next.send('ready')
  assert.deepEqual(next.messages.at(-1), { channel: next.channel, type: 'ended', detail: '已停止' })
  assert.deepEqual(seats, [[match.id, 'red2'], [match.id, null]])
})
