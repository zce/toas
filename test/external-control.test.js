// External desktop-client control through the session D-Bus adapter seam.

import { recordingOutcomeOk, recordingOutcomeShortTap } from '../host/audio.js'
import { ToasControl } from '../host/dbus.js'
import { ToasOrchestrator } from '../host/orchestrator.js'
import { FakeHistory, FakeKernel, FakeNotifier, FakeOverlay, FakePaster, FakeRecorder } from './fakes.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

class FakeSettings {
  constructor(values = {}) {
    this.values = {
      'private-mode': false,
      'auto-paste': true,
      'audio-quality': 'standard',
      'minimum-recording-duration': 600,
      ...values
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

function makeOrchestrator({
  recorder = new FakeRecorder(),
  kernel = new FakeKernel(),
  settings = new FakeSettings(),
  cues = null
} = {}) {
  const collaborators = {
    settings,
    history: new FakeHistory(),
    kernel,
    output: new FakePaster(),
    overlay: new FakeOverlay(),
    notifier: new FakeNotifier(),
    cues,
    recorderFactory: () => recorder
  }
  const orchestrator = new ToasOrchestrator(collaborators)
  return { orchestrator, recorder, ...collaborators }
}

function makeControl(orchestrator, { canStart = () => ({ ok: true, message: '' }) } = {}) {
  const events = []
  const control = new ToasControl({
    orchestrator,
    canStart,
    emit: (kind, ...args) => events.push([kind, ...args])
  })
  return { control, events }
}

function waitFor(predicate, timeoutMs = 2000) {
  const startedAt = Date.now()
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) {
        return resolve()
      }
      if (Date.now() - startedAt > timeoutMs) {
        return reject(new Error('waitFor timed out'))
      }
      setTimeout(check, 5)
    }
    check()
  })
}

test('external run is headless and returns text without pasting or notifying', async () => {
  const recording = { id: 'rec-ext', path: '/tmp/rec-ext.wav', durationMs: 3000, mimeType: 'audio/wav' }
  const cuesPlayed = []
  const cues = {
    play(kind) {
      cuesPlayed.push(kind)
      return 300
    },
    cancel() {
      cuesPlayed.push('cancel')
    }
  }
  const { orchestrator, output, notifier, history, kernel, overlay } = makeOrchestrator({
    recorder: new FakeRecorder({ recording: recordingOutcomeOk(recording) }),
    kernel: new FakeKernel({ text: 'external words' }),
    cues
  })
  const { control, events } = makeControl(orchestrator)

  expectEqual(control.start(), { ok: true, code: '', message: '' })
  expectEqual(control.state, 'recording')
  control.stop()
  expectEqual(control.state, 'processing')
  await waitFor(() => events.some(event => event[0] === 'text'))
  control.cancel()

  expectEqual(events, [
    ['state', 'recording'],
    ['state', 'transcribing'],
    ['state', 'idle'],
    ['text', 'external words']
  ])
  expectEqual(control.state, 'idle')
  expectEqual(overlay.states, [])
  expectEqual(overlay.monitors, [])
  expectEqual(overlay.resets, 0)
  expectEqual(cuesPlayed, [])
  expectEqual(output.writes, [])
  expectEqual(notifier.notifications, [])
  expectEqual(history.appends.length, 1)
  expectEqual(history.appends[0].text, 'external words')
  expectEqual(kernel.calls.length, 1)
  orchestrator.destroy()
})

test('external run honors private mode and returns text', async () => {
  const recording = { id: 'rec-ext-private', path: '/tmp/rec-ext-private.wav', durationMs: 3000, mimeType: 'audio/wav' }
  const { orchestrator, output, notifier, history } = makeOrchestrator({
    settings: new FakeSettings({ 'private-mode': true }),
    recorder: new FakeRecorder({ recording: recordingOutcomeOk(recording) }),
    kernel: new FakeKernel({ text: 'private words' })
  })
  const { control, events } = makeControl(orchestrator)

  expectEqual(control.start().ok, true)
  control.stop()
  await waitFor(() => events.some(event => event[0] === 'text'))

  expectEqual(events, [
    ['state', 'recording'],
    ['state', 'transcribing'],
    ['state', 'idle'],
    ['text', 'private words']
  ])
  expectEqual(history.appends, [])
  expectEqual(history.discarded, [recording])
  expectEqual(output.writes, [])
  expectEqual(notifier.notifications, [])
  orchestrator.destroy()
})

test('external processing failure returns presentation without pasting or notifying', async () => {
  const recording = { id: 'rec-ext-error', path: '/tmp/rec-ext-error.wav', durationMs: 3000, mimeType: 'audio/wav' }
  const error = Object.assign(new Error('HTTP 401'), { category: 'authentication' })
  const { orchestrator, output, notifier, overlay } = makeOrchestrator({
    recorder: new FakeRecorder({ recording: recordingOutcomeOk(recording) }),
    kernel: new FakeKernel({ error })
  })
  const { control, events } = makeControl(orchestrator)

  expectEqual(control.start().ok, true)
  control.stop()
  await waitFor(() => events.some(event => event[0] === 'failed'))

  expectEqual(events, [
    ['state', 'recording'],
    ['state', 'transcribing'],
    ['state', 'idle'],
    [
      'failed',
      'authentication',
      'Provider authentication failed',
      'Open Settings and update the API key for this provider.'
    ]
  ])
  expectEqual(overlay.states, [])
  expectEqual(output.writes, [])
  expectEqual(notifier.notifications, [])
  orchestrator.destroy()
})

test('external run reports recording, transcribing, refining, and idle state', async () => {
  const recording = { id: 'rec-refine-state', path: '/tmp/rec-refine-state.wav', durationMs: 3000, mimeType: 'audio/wav' }
  const states = []
  let outcome = null
  const kernel = {
    async run(_recording, _signal, onStage) {
      onStage?.('refine')
      return { text: 'refined words', trace: [], warning: null }
    }
  }
  const { orchestrator, overlay } = makeOrchestrator({
    recorder: new FakeRecorder({ recording: recordingOutcomeOk(recording) }),
    kernel
  })

  orchestrator.begin({
    external: {
      state: state => states.push(state),
      done: result => {
        outcome = result
      }
    }
  })
  await orchestrator.end()

  expectEqual(states, ['recording', 'transcribing', 'refining', 'idle'])
  expectEqual(outcome, { status: 'ok', text: 'refined words' })
  expectEqual(overlay.states, [])
  orchestrator.destroy()
})

test('external short tap reports no speech after returning to idle', async () => {
  const observations = []
  const { orchestrator } = makeOrchestrator({
    recorder: new FakeRecorder({ recording: recordingOutcomeShortTap(200) })
  })
  orchestrator.begin({
    external: {
      done: outcome => observations.push({ outcome, state: orchestrator.state })
    }
  })
  await orchestrator.end()

  expectEqual(observations, [{ outcome: { status: 'empty' }, state: 'idle' }])
  orchestrator.destroy()
})

test('control rejects busy and unconfigured starts and emits on cancel', async () => {
  const recording = { id: 'rec-cancel', path: '/tmp/rec-cancel.wav', durationMs: 3000, mimeType: 'audio/wav' }
  const { orchestrator, output } = makeOrchestrator({
    recorder: new FakeRecorder({ recording: recordingOutcomeOk(recording) })
  })
  const unconfigured = makeControl(orchestrator, {
    canStart: () => ({ ok: false, code: 'configuration', message: 'Add a provider API key' })
  })
  expectEqual(unconfigured.control.start(), {
    ok: false,
    code: 'configuration',
    message: 'Add a provider API key'
  })
  expectEqual(orchestrator.state, 'idle')

  const { control, events } = makeControl(orchestrator)
  expectEqual(control.start().ok, true)
  expectEqual(control.start(), {
    ok: false,
    code: 'busy',
    message: 'Toas is already busy'
  })
  control.cancel()

  expectEqual(events, [
    ['state', 'recording'],
    ['state', 'idle'],
    ['cancelled']
  ])
  expectEqual(orchestrator.state, 'idle')
  expectEqual(output.writes, [])
  orchestrator.destroy()
})

test('stale push-to-talk release does not end a later run', async () => {
  const { orchestrator } = makeOrchestrator()
  const first = orchestrator.begin()
  expectTruthy(first)
  orchestrator.cancel()
  const second = orchestrator.begin()
  expectTruthy(second)
  expectTruthy(second !== first)

  await orchestrator.end(first)

  expectEqual(orchestrator.state, 'recording')
  orchestrator.cancel()
  orchestrator.destroy()
})

test('control does not stop or cancel a local shortcut recording', async () => {
  const { orchestrator, recorder } = makeOrchestrator()
  const { control, events } = makeControl(orchestrator)

  orchestrator.begin()
  control.stop()
  control.cancel()

  expectEqual(orchestrator.state, 'recording')
  expectEqual(recorder.cancels, 0)
  expectEqual(events, [])
  expectTruthy(control.state === 'recording')
  orchestrator.cancel()
  orchestrator.destroy()
})

await run()
