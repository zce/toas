// Session-bus contract for the external Toas control service. Runs against the
// current session bus under unique names so it cannot collide with a live
// extension instance.

import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import { recordingOutcomeOk } from '../host/audio.js'
import { ToasDbusService } from '../host/dbus.js'
import { ToasOrchestrator } from '../host/orchestrator.js'
import { FakeHistory, FakeKernel, FakeNotifier, FakeOverlay, FakePaster, FakeRecorder } from './fakes.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

const address = GLib.getenv('DBUS_SESSION_BUS_ADDRESS')

class FakeSettings {
  constructor() {
    this.values = {
      'private-mode': false,
      'auto-paste': true,
      'audio-quality': 'standard',
      'minimum-recording-duration': 600
    }
  }
  get_boolean(key) {
    return Boolean(this.values[key])
  }
  get_string(key) {
    return String(this.values[key] ?? '')
  }
  get_uint(key) {
    return Number(this.values[key] ?? 0)
  }
}

let nextId = 0

function uniqueSuffix() {
  nextId += 1
  return `${Date.now()}${nextId}`
}

function hasOwner(busName) {
  try {
    const reply = Gio.DBus.session.call_sync(
      'org.freedesktop.DBus',
      '/org/freedesktop/DBus',
      'org.freedesktop.DBus',
      'NameHasOwner',
      new GLib.Variant('(s)', [busName]),
      null,
      Gio.DBusCallFlags.NONE,
      2000,
      null
    )
    return reply.deepUnpack()[0] === true
  } catch (_) {
    return false
  }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt <= timeoutMs) {
    if (await predicate()) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('waitFor timed out')
}

function openClient() {
  return Gio.DBusConnection.new_for_address_sync(
    address,
    Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
    null,
    null
  )
}

function callOn(client, busName, objectPath, interfaceName, member) {
  return new Promise((resolve, reject) => {
    client.conn.call(
      busName,
      objectPath,
      interfaceName,
      member,
      null,
      null,
      Gio.DBusCallFlags.NONE,
      3000,
      null,
      (connection, result) => {
        try {
          resolve(connection.call_finish(result).deepUnpack())
        } catch (error) {
          reject(error)
        }
      }
    )
  })
}

async function setup({ kernel = new FakeKernel(), canStart = undefined } = {}) {
  const suffix = uniqueSuffix()
  const busName = `me.zce.ToasTest${suffix}`
  const objectPath = `/me/zce/ToasTest${suffix}`
  const interfaceName = busName
  const recording = {
    id: `rec-${suffix}`,
    path: `/tmp/rec-${suffix}.wav`,
    durationMs: 3000,
    mimeType: 'audio/wav'
  }
  const collaborators = {
    settings: new FakeSettings(),
    history: new FakeHistory(),
    kernel,
    output: new FakePaster(),
    overlay: new FakeOverlay(),
    notifier: new FakeNotifier(),
    recorderFactory: () => new FakeRecorder({ recording: recordingOutcomeOk(recording) })
  }
  const orchestrator = new ToasOrchestrator(collaborators)
  const service = new ToasDbusService({ orchestrator, canStart, busName, objectPath, interfaceName })
  service.enable()
  await waitFor(() => hasOwner(busName))

  function client() {
    const conn = openClient()
    const events = []
    const subscription = conn.signal_subscribe(
      busName,
      interfaceName,
      null,
      objectPath,
      null,
      Gio.DBusSignalFlags.NONE,
      (_connection, _sender, _path, _interface, name, params) => {
        events.push([name, ...params.deepUnpack()])
      }
    )
    return {
      conn,
      events,
      call(member) {
        return callOn(this, busName, objectPath, interfaceName, member)
      },
      close() {
        try {
          conn.signal_unsubscribe(subscription)
        } catch (_) {}
        try {
          conn.close_sync(null)
        } catch (_) {}
      }
    }
  }

  const a = client()
  const b = client()
  return {
    a,
    b,
    overlay: collaborators.overlay,
    callA: member => callOn(a, busName, objectPath, interfaceName, member),
    callB: member => callOn(b, busName, objectPath, interfaceName, member),
    cleanup() {
      a.close()
      b.close()
      service.disable()
      orchestrator.destroy()
    }
  }
}

if (!address) {
  print('skip - needs a session bus')
} else {
  test('start, ownership isolation, directed events, and stop result', async () => {
    const { a, b, callA, callB, cleanup } = await setup()
    try {
      expectEqual(await callA('Start'), [true, '', ''])
      expectEqual(await callA('Status'), ['recording'])
      expectEqual(await callB('Start'), [false, 'busy', 'Toas is already busy'])
      await callB('Stop')
      await callB('Cancel')
      expectEqual(await callA('Status'), ['recording'])

      await callA('Stop')
      await waitFor(() => a.events.some(event => event[0] === 'TextReady'))
      expectEqual(a.events, [
        ['StateChanged', 'recording'],
        ['StateChanged', 'transcribing'],
        ['StateChanged', 'idle'],
        ['TextReady', 'hello']
      ])
      expectEqual(b.events, [])
      expectEqual(await callA('Status'), ['idle'])
    } finally {
      cleanup()
    }
  })

  test('external state changes include the refine stage', async () => {
    const kernel = {
      async run(_recording, _signal, onStage) {
        onStage?.('refine')
        return { text: 'refined words', trace: [], warning: null }
      }
    }
    const { a, callA, cleanup } = await setup({ kernel })
    try {
      expectEqual(await callA('Start'), [true, '', ''])
      await callA('Stop')
      await waitFor(() => a.events.some(event => event[0] === 'TextReady'))
      expectEqual(a.events, [
        ['StateChanged', 'recording'],
        ['StateChanged', 'transcribing'],
        ['StateChanged', 'refining'],
        ['StateChanged', 'idle'],
        ['TextReady', 'refined words']
      ])
    } finally {
      cleanup()
    }
  })

  test('external failure returns a stable code and headless copy', async () => {
    const error = Object.assign(new Error('HTTP 401'), { category: 'authentication' })
    const { a, overlay, callA, cleanup } = await setup({ kernel: new FakeKernel({ error }) })
    try {
      expectEqual(await callA('Start'), [true, '', ''])
      await callA('Stop')
      await waitFor(() => a.events.some(event => event[0] === 'Failed'))
      expectEqual(a.events, [
        ['StateChanged', 'recording'],
        ['StateChanged', 'transcribing'],
        ['StateChanged', 'idle'],
        [
          'Failed',
          'authentication',
          'Provider authentication failed',
          'Open Settings and update the API key for this provider.'
        ]
      ])
      expectEqual(overlay.states, [])
    } finally {
      cleanup()
    }
  })

  test('start rejection carries a stable configuration code', async () => {
    const { a, callA, cleanup } = await setup({
      canStart: () => ({
        ok: false,
        code: 'configuration',
        message: 'Toas is not configured yet.'
      })
    })
    try {
      expectEqual(await callA('Start'), [
        false,
        'configuration',
        'Toas is not configured yet.'
      ])
      await new Promise(resolve => setTimeout(resolve, 30))
      expectEqual(a.events, [])
      expectEqual(await callA('Status'), ['idle'])
    } finally {
      cleanup()
    }
  })

  test('owner disconnect cancels the active run and frees the service', async () => {
    const { a, b, callB, cleanup } = await setup()
    try {
      expectEqual(await a.call('Start'), [true, '', ''])
      await waitFor(() => a.events.some(event => event[0] === 'StateChanged'))
      a.close()
      await waitFor(async () => (await callB('Status'))[0] === 'idle')
      expectEqual(b.events, [])
      expectEqual(await callB('Start'), [true, '', ''])
      await callB('Cancel')
      await waitFor(async () => (await callB('Status'))[0] === 'idle')
    } finally {
      cleanup()
    }
  })
}

await run()
