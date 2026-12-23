import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import spectator from '../vscode/spectator.cjs'

const token = 'test_token'.repeat(4)
const snapshot = { schema_version: 1, kind: 'spectator_truth', sim_time_s: 4.25, wall_time_ns: Date.now() * 1e6,
  generation: 1, ball: { position: [2, 3, 0.1], velocity: [0, 0, 0] },
  seats: { blue_2: { team_id: 1, player_number: 2, position: [-1, 4, 0.6], yaw: 0.25 } } }

test('spectator authenticates over loopback and only forwards display fields', async t => {
  const work = await mkdtemp(join(tmpdir(), 'brain-spectator-'))
  const endpoint = join(work, 'spectator.json')
  const received = []
  let handshake
  const server = createServer(socket => {
    socket.once('data', data => {
      handshake = JSON.parse(data)
      socket.write(`${JSON.stringify({ ...snapshot, token })}\n`)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.close()
    await rm(work, { recursive: true, force: true })
  })
  const stop = spectator.followSpectator(endpoint, s => received.push(s), { timeout: 3000, interval: 10 })
  t.after(stop)
  await writeFile(endpoint, JSON.stringify({ port: server.address().port, token }), { mode: 0o600 })
  for (let i = 0; i < 100 && received.length < 2; i++) await delay(10)
  assert.deepEqual(handshake, { token })
  assert.deepEqual(received, [{ phase: 'connecting' }, { phase: 'live', frame: {
    simTime: 4.25, generation: 1, ball: snapshot.ball,
    seats: [{ id: 'blue_2', team: 1, player: 2, position: [-1, 4, 0.6], yaw: 0.25 }]
  } }])
  assert.throws(() => spectator.parseSnapshot(JSON.stringify({ ...snapshot, kind: 'trace' })), /无效的真值帧/)
  stop()
})
