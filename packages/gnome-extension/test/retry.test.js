// Retry-from-history: borrowed audio, in-place entry updates, and no
// recording or delivery side effects.

import { ToasOrchestrator } from '../host/orchestrator.js'
import { FakeHistory, FakeCore, FakeNotifier, FakeOverlay, FakePaster } from './fakes.js'
import { expectEqual, run, test } from './harness.js'

function makeOrchestrator({
  history,
  core = new FakeCore(),
  recorderFactory = () => {
    throw new Error('retry must not create a recorder')
  }
}) {
  const output = new FakePaster()
  const overlay = new FakeOverlay()
  const orchestrator = new ToasOrchestrator({
    settings: { get_boolean: () => false },
    history,
    core,
    output,
    overlay,
    notifier: new FakeNotifier(),
    recorderFactory,
    onStateChanged: () => {}
  })
  return { orchestrator, output, overlay }
}

function original(id = 'orig-1', file = `${id}.wav`) {
  return {
    id,
    status: 'error',
    audio: file ? { file, durationMs: 3000, sampleRate: 16000 } : {},
    transcribe: { error: { code: 'no-text', message: 'No speech was recognized' } }
  }
}

function waitFor(predicate, timeoutMs = 2000) {
  const startedAt = Date.now()
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) return resolve()
      if (Date.now() - startedAt > timeoutMs) return reject(new Error('waitFor timed out'))
      setTimeout(check, 5)
    }
    check()
  })
}

test('retry processes retained audio and updates the entry in place without recording or pasting', async () => {
  const history = new FakeHistory()
  const entry = original()
  history.entries.push(entry)
  const core = new FakeCore({ text: 'retried text' })
  const { orchestrator, output, overlay } = makeOrchestrator({ history, core })

  const updated = await orchestrator.retry(entry)

  expectEqual(core.calls.length, 1)
  expectEqual(output.writes, [])
  expectEqual(overlay.monitors, [null])
  expectEqual(overlay.resets, 1)
  expectEqual(updated.id, entry.id)
  expectEqual(updated.status, 'ok')
  expectEqual(updated.text, 'retried text')
  expectEqual(updated.audio, entry.audio)
  expectEqual(Object.hasOwn(updated, 'retryOf'), false)
  expectEqual(history.entries.length, 1)
  expectEqual(history.get(entry.id), updated)
  expectEqual(history.discarded, [])
  orchestrator.destroy()
})

test('retry failure updates entry with categorized error, clears stale text, and preserves retained audio', async () => {
  const history = new FakeHistory()
  const entry = { ...original('orig-2'), status: 'ok', text: 'stale text' }
  history.entries.push(entry)
  const failure = Object.assign(new Error('DNS lookup detail'), { category: 'network' })
  const { orchestrator } = makeOrchestrator({ history, core: new FakeCore({ error: failure }) })

  const updated = await orchestrator.retry(entry)

  expectEqual(updated.id, entry.id)
  expectEqual(updated.status, 'error')
  expectEqual(Object.hasOwn(updated, 'text'), false)
  expectEqual(updated.audio, entry.audio)
  expectEqual(updated.transcribe.error.code, 'network')
  expectEqual(updated.transcribe.error.message, 'DNS lookup detail')
  expectEqual(history.entries.length, 1)
  expectEqual(history.discarded, [])
  orchestrator.destroy()
})

test('retry with pruned audio returns null and does nothing', async () => {
  const history = new FakeHistory()
  const entry = original('orig-3', null)
  history.entries.push(entry)
  const { orchestrator } = makeOrchestrator({ history })

  expectEqual(await orchestrator.retry(entry), null)
  expectEqual(history.updates, [])
  orchestrator.destroy()
})

test('retry is blocked while a live voice input is active', async () => {
  const history = new FakeHistory()
  const entry = original('orig-4')
  history.entries.push(entry)
  let recorderCreated = 0
  const { orchestrator } = makeOrchestrator({
    history,
    recorderFactory: () => {
      recorderCreated++
      return { start: async () => {}, cancel: () => {}, destroy: () => {} }
    }
  })

  orchestrator.begin()
  const updated = await orchestrator.retry(entry)

  expectEqual(updated, null)
  expectEqual(recorderCreated, 1)
  orchestrator.cancel()
  orchestrator.destroy()
})

test('destroy during retry aborts processing without deleting retained audio', async () => {
  const history = new FakeHistory()
  const entry = original('orig-destroy')
  history.entries.push(entry)
  const core = new FakeCore({ delayMs: 100 })
  const { orchestrator } = makeOrchestrator({ history, core })

  const pending = orchestrator.retry(entry)
  await waitFor(() => core.receivedSignals.length > 0)
  const signal = core.receivedSignals[0]
  orchestrator.destroy()
  const updated = await pending

  expectEqual(signal.aborted, true)
  expectEqual(updated, null)
  expectEqual(history.discarded, [])
})

await run()
