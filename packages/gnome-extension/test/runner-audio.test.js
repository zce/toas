// Audio loading uses the existing attempt signal for cancellation.
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import { CoreRunner } from '../host/runner.js'
import { AttemptSignal } from '../host/transport.js'
import { expectEqual, expectThrown, expectTruthy, run, test } from './harness.js'

test('audio loading succeeds and refuses a cancelled attempt', async () => {
  const directory = GLib.dir_make_tmp('toas-runner-test-XXXXXX')
  const path = GLib.build_filenamev([directory, 'clip.wav'])
  GLib.file_set_contents(path, new Uint8Array([1, 2, 3]))
  const runner = new CoreRunner({ settings: {} })
  const recording = { path, mimeType: 'audio/wav', sampleRate: 16000, durationMs: 100 }

  try {
    const audio = await runner._loadAudio(recording, null)
    expectEqual(audio.base64, 'AQID')
    expectEqual(audio.sampleRate, 16000)

    const signal = new AttemptSignal()
    signal.abort()
    let error = null
    try {
      await runner._loadAudio(recording, signal)
    } catch (caught) {
      error = caught
    }
    expectTruthy(error, 'a cancelled attempt must not load audio')
  } finally {
    runner.destroy()
    Gio.File.new_for_path(path).delete(null)
    GLib.rmdir(directory)
  }
})

test('in-memory recording bytes bypass disk I/O and release buffer after encoding', async () => {
  const runner = new CoreRunner({ settings: {} })
  try {
    const recording = {
      path: '/nonexistent/should-not-be-read.wav',
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/wav',
      sampleRate: 16000,
      durationMs: 100
    }
    const audio = await runner._loadAudio(recording, null)
    expectEqual(audio.base64, 'AQID')
    expectEqual(recording.bytes, null)
  } finally {
    runner.destroy()
  }
})

test('audio loading rejects recordings over the upload limit', async () => {
  const runner = new CoreRunner({ settings: {} })
  try {
    const threw = await expectThrown(() =>
      runner._loadAudio({
        bytes: new Uint8Array(25 * 1024 * 1024 + 1),
        mimeType: 'audio/wav',
        sampleRate: 16000,
        durationMs: 1000
      }, null)
    )
    expectEqual(threw.message, 'Recording exceeds the 25 MB upload limit')
  } finally {
    runner.destroy()
  }
})

test('primaryReady caches readiness and invalidates on processing-config or provider-secrets changes', () => {
  const listeners = new Map()
  let nextId = 1
  let getConfigReads = 0
  let configText = '{}'
  const secrets = {}
  const settings = {
    get_string(key) {
      if (key === 'processing-config') {
        getConfigReads++
        return configText
      }
      return ''
    },
    get_value(key) {
      return key === 'provider-secrets' ? GLib.Variant.new('a{ss}', secrets) : null
    },
    connect(signal, cb) {
      const id = nextId++
      listeners.set(id, { signal, cb })
      return id
    },
    disconnect(id) {
      listeners.delete(id)
    }
  }

  const runner = new CoreRunner({ settings })
  try {
    expectEqual(runner.primaryReady(), false)
    const afterFirst = getConfigReads
    expectEqual(runner.primaryReady(), false)
    expectEqual(getConfigReads, afterFirst, 'repeated readiness checks must hit the cache')

    secrets['providers/qwen/key'] = 'secret-key'
    for (const { signal, cb } of listeners.values()) {
      if (signal === 'changed::provider-secrets') cb()
    }
    expectEqual(runner.primaryReady(), true)
    expectTruthy(getConfigReads > afterFirst, 'secret change must invalidate cached readiness')

    const readsBeforeConfigChange = getConfigReads
    configText = JSON.stringify({ transcription: { provider: 'mimo', providers: { mimo: {} } } })
    for (const { signal, cb } of listeners.values()) {
      if (signal === 'changed::processing-config') cb()
    }
    expectEqual(runner.primaryReady(), false)
    expectTruthy(
      getConfigReads > readsBeforeConfigChange,
      'config change must invalidate cached readiness'
    )
  } finally {
    runner.destroy()
    expectEqual(listeners.size, 0, 'destroy must disconnect settings listeners')
  }
})

test('primaryReady works without cache when settings cannot notify', () => {
  let reads = 0
  const settings = {
    get_string(key) {
      if (key === 'processing-config') {
        reads++
        return '{}'
      }
      return ''
    },
    get_value(key) {
      return key === 'provider-secrets' ? GLib.Variant.new('a{ss}', {}) : null
    }
  }
  const runner = new CoreRunner({ settings })
  try {
    expectEqual(runner.primaryReady(), false)
    expectEqual(runner.primaryReady(), false)
    expectEqual(reads, 2)
  } finally {
    runner.destroy()
  }
})

await run()
