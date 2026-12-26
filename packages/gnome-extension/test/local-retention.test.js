import GLib from 'gi://GLib'

import { HistoryStore } from '../host/history.js'
import { ToasOrchestrator } from '../host/orchestrator.js'
import { FakeHistory, FakeCore, FakeNotifier, FakeOverlay, FakePaster, FakeRecorder } from './fakes.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

const tmpRoot = GLib.dir_make_tmp('toas-retention-test-XXXXXX')
GLib.setenv('XDG_STATE_HOME', tmpRoot, true)

class FakeSettings {
  constructor(values = {}) {
    this.values = {
      'private-mode': false,
      'auto-paste': true,
      'audio-quality': 'standard',
      'minimum-recording-duration': 600,
      'history-limit': 30,
      'recording-limit': 20,
      ...values
    }
    this.handlers = new Map()
    this.nextHandlerId = 1
  }

  get_boolean(key) { return Boolean(this.values[key]) }
  get_uint(key) { return Number(this.values[key] ?? 0) }
  get_string(key) { return String(this.values[key] ?? '') }

  set_boolean(key, value) {
    const next = Boolean(value)
    if (this.values[key] === next) return false
    this.values[key] = next
    this._emitChanged(key)
    return true
  }

  set_uint(key, value) {
    const next = Number(value)
    if (this.values[key] === next) return false
    this.values[key] = next
    this._emitChanged(key)
    return true
  }

  connect(signal, callback) {
    const id = this.nextHandlerId++
    this.handlers.set(id, { signal, callback })
    return id
  }

  disconnect(id) { this.handlers.delete(id) }

  _emitChanged(key) {
    for (const { signal, callback } of this.handlers.values()) {
      if (signal === 'changed' || signal === `changed::${key}`) callback(this, key)
    }
  }
}

const fileExists = path => GLib.file_test(path, GLib.FileTest.EXISTS)

function makeStoredSession({ recordingLimit = 20, privateMode = false, coreError = null } = {}) {
  const settings = new FakeSettings({
    'recording-limit': recordingLimit,
    'private-mode': privateMode
  })
  const history = new HistoryStore(settings)
  history.clear()
  const recordingPath = GLib.build_filenamev([history.recordingsDirectory, `${GLib.uuid_string_random()}.wav`])
  GLib.file_set_contents(recordingPath, 'fake-audio')
  const recording = {
    id: GLib.uuid_string_random(),
    path: recordingPath,
    durationMs: 3000,
    mimeType: 'audio/wav',
    sampleRate: 16000
  }
  const orchestrator = new ToasOrchestrator({
    settings,
    history,
    core: new FakeCore({ error: coreError }),
    output: new FakePaster(),
    overlay: new FakeOverlay(),
    notifier: new FakeNotifier(),
    recorderFactory: () => new FakeRecorder({ recording: { kind: 'ok', recording } })
  })

  return {
    settings,
    history,
    recording,
    orchestrator,
    destroy: () => {
      orchestrator.destroy()
      history.clear()
      history.destroy()
    }
  }
}

test('saved recordings zero keeps successful text history but removes audio file', async () => {
  const session = makeStoredSession({ recordingLimit: 0 })
  session.orchestrator.begin()
  await session.orchestrator.end()

  const entries = session.history.readEntries()
  expectEqual(entries.length, 1)
  expectEqual(entries[0].status, 'ok')
  expectEqual(entries[0].text, 'hello')
  expectEqual(Object.hasOwn(entries[0].audio, 'file'), false)
  expectEqual(entries[0].audio.durationMs, 3000)
  expectEqual(entries[0].audio.sampleRate, 16000)
  expectEqual(fileExists(session.recording.path), false)
  expectEqual(session.history.resolveAudio(entries[0]).available, false)
  session.destroy()
})

test('saved recordings zero keeps failure history but removes audio file', async () => {
  const session = makeStoredSession({ recordingLimit: 0, coreError: new Error('provider down') })
  session.orchestrator.begin()
  await session.orchestrator.end()

  const entries = session.history.readEntries()
  expectEqual(entries.length, 1)
  expectEqual(entries[0].status, 'error')
  expectEqual(Object.hasOwn(entries[0].audio, 'file'), false)
  expectEqual(fileExists(session.recording.path), false)
  session.destroy()
})

test('retained failed recording remains available for retry', async () => {
  const session = makeStoredSession({ recordingLimit: 20, coreError: new Error('provider down') })
  session.orchestrator.begin()
  await session.orchestrator.end()

  const entry = session.history.readEntries()[0]
  expectTruthy(entry.audio.file)
  expectEqual(fileExists(session.recording.path), true)
  expectEqual(session.history.resolveAudio(entry).available, true)
  session.destroy()
})

test('changing saved recordings to zero prunes audio file without dropping metadata or text', async () => {
  const session = makeStoredSession({ recordingLimit: 20 })
  session.orchestrator.begin()
  await session.orchestrator.end()
  expectEqual(fileExists(session.recording.path), true)

  session.settings.set_uint('recording-limit', 0)

  const entry = session.history.readEntries()[0]
  expectEqual(entry.text, 'hello')
  expectEqual(Object.hasOwn(entry.audio, 'file'), false)
  expectEqual(entry.audio.durationMs, 3000)
  expectEqual(entry.audio.sampleRate, 16000)
  expectEqual(fileExists(session.recording.path), false)
  session.destroy()
})

test('private mode overrides all local retention', async () => {
  const session = makeStoredSession({ recordingLimit: 20, privateMode: true })
  session.orchestrator.begin()
  await session.orchestrator.end()

  expectEqual(session.history.readEntries(), [])
  expectEqual(fileExists(session.recording.path), false)
  session.destroy()
})

test('private mode is snapshotted at the start of each live voice input', async () => {
  const recording = {
    id: 'snapshot-recording',
    path: '/tmp/snapshot-recording.wav',
    durationMs: 3000,
    mimeType: 'audio/wav'
  }
  const settings = new FakeSettings({ 'private-mode': false })
  const history = new FakeHistory()
  const orchestrator = new ToasOrchestrator({
    settings,
    history,
    core: new FakeCore(),
    output: new FakePaster(),
    overlay: new FakeOverlay(),
    notifier: new FakeNotifier(),
    recorderFactory: () => new FakeRecorder({ recording: { kind: 'ok', recording } })
  })

  orchestrator.begin()
  settings.set_boolean('private-mode', true)
  await orchestrator.end()

  expectEqual(history.appends.length, 1)
  expectEqual(history.discarded, [])
  orchestrator.destroy()
})

await run()
