// Live transport regression checks against a local libsoup server on an
// ephemeral port: whole-response round trip, timeouts, and AttemptSignal abort.
import GLib from 'gi://GLib'
import Soup from 'gi://Soup?version=3.0'

import { AttemptSignal, SoupHttpTransport } from '../host/transport.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function startServer() {
  const server = new Soup.Server()
  server.add_handler('/ok', (_server, message) => {
    message.set_status(200, null)
    message.set_response('text/plain', Soup.MemoryUse.COPY, encoder.encode('ok'))
  })
  server.add_handler('/hang', (_server, message) => {
    message.pause()
  })
  server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY)
  const port = server.get_uris()[0].get_port()
  return { server, base: `http://127.0.0.1:${port}` }
}

const { server, base } = startServer()

test('whole-response round trip returns status and body', async () => {
  const transport = new SoupHttpTransport({ timeoutMs: 5000 })
  try {
    const res = await transport.send(
      {
        method: 'POST',
        url: `${base}/ok`,
        headers: { 'Content-Type': 'application/json' },
        body: encoder.encode('{}')
      },
      null
    )
    expectEqual(res.status, 200)
    expectEqual(decoder.decode(res.body), 'ok')
  } finally {
    transport.destroy()
  }
})

test('default timeout is classified as timeout', async () => {
  const transport = new SoupHttpTransport({ timeoutMs: 300 })
  const startedAt = GLib.get_monotonic_time()
  let caught = null
  try {
    await transport.send({ method: 'POST', url: `${base}/hang`, headers: {}, body: encoder.encode('{}') }, null)
  } catch (error) {
    caught = error
  } finally {
    transport.destroy()
  }
  const elapsedMs = (GLib.get_monotonic_time() - startedAt) / 1000
  expectEqual(caught?.category, 'timeout')
  expectTruthy(elapsedMs < 3000, `elapsed=${Math.round(elapsedMs)}ms`)
})

test('per-request deadline overrides the transport default', async () => {
  const transport = new SoupHttpTransport({ timeoutMs: 5000 })
  const startedAt = GLib.get_monotonic_time()
  let caught = null
  try {
    await transport.send({ method: 'POST', url: `${base}/hang`, headers: {}, body: encoder.encode('{}') }, null, 250)
  } catch (error) {
    caught = error
  } finally {
    transport.destroy()
  }
  const elapsedMs = (GLib.get_monotonic_time() - startedAt) / 1000
  expectEqual(caught?.category, 'timeout')
  expectTruthy(elapsedMs < 3000, `elapsed=${Math.round(elapsedMs)}ms`)
})

test('libsoup socket I/O timeout is classified as timeout', async () => {
  const transport = new SoupHttpTransport({ timeoutMs: 10000 })
  transport._session.set_timeout(1)
  const startedAt = GLib.get_monotonic_time()
  let caught = null
  try {
    await transport.send({ method: 'POST', url: `${base}/hang`, headers: {}, body: encoder.encode('{}') }, null)
  } catch (error) {
    caught = error
  } finally {
    transport.destroy()
  }
  const elapsedMs = (GLib.get_monotonic_time() - startedAt) / 1000
  expectEqual(caught?.category, 'timeout')
  expectTruthy(elapsedMs < 5000, `elapsed=${Math.round(elapsedMs)}ms`)
})

test('AttemptSignal abort cancels an in-flight request promptly', async () => {
  const transport = new SoupHttpTransport({ timeoutMs: 10000 })
  const signal = new AttemptSignal()
  const startedAt = GLib.get_monotonic_time()
  GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
    signal.abort()
    return GLib.SOURCE_REMOVE
  })

  let caught = null
  try {
    await transport.send({ method: 'POST', url: `${base}/hang`, headers: {}, body: encoder.encode('{}') }, signal)
  } catch (error) {
    caught = error
  } finally {
    transport.destroy()
  }
  const elapsedMs = (GLib.get_monotonic_time() - startedAt) / 1000
  expectEqual(caught?.category, 'cancelled')
  expectTruthy(elapsedMs < 3000, `elapsed=${Math.round(elapsedMs)}ms`)
})

try {
  await run()
} finally {
  server.disconnect()
}
