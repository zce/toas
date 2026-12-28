// AudioRecorder sizing, settings resolution, WAV header, and PCM lifecycle checks.
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import {
  AUDIO_QUALITY_PRESETS,
  AudioRecorder,
  DEFAULT_MINIMUM_RECORDING_DURATION_MS,
  DEFAULT_SAMPLE_RATE,
  recordingIdForNow,
  resolveMinimumRecordingDuration,
  resolveSampleRate
} from '../host/audio.js'
import { wavHeader } from '../core/wav.js'
import { expectEqual, run, test } from './harness.js'

function recorder(options = {}) {
  return new AudioRecorder({ recordingsDirectory: '/tmp/x', ...options })
}

test('resolveSampleRate and resolveMinimumRecordingDuration fall back safely', () => {
  for (const [preset, { sampleRate }] of Object.entries(AUDIO_QUALITY_PRESETS)) {
    expectEqual(resolveSampleRate({ get_string: () => preset }), sampleRate)
  }
  expectEqual(resolveSampleRate({ get_string: () => 'unknown' }), DEFAULT_SAMPLE_RATE)
  expectEqual(resolveSampleRate({}), DEFAULT_SAMPLE_RATE)

  expectEqual(resolveMinimumRecordingDuration({ get_uint: () => 900 }), 900)
  expectEqual(resolveMinimumRecordingDuration({ get_uint: () => 0 }), DEFAULT_MINIMUM_RECORDING_DURATION_MS)
  expectEqual(resolveMinimumRecordingDuration({ get_uint: () => Number.NaN }), DEFAULT_MINIMUM_RECORDING_DURATION_MS)
  expectEqual(resolveMinimumRecordingDuration({}), DEFAULT_MINIMUM_RECORDING_DURATION_MS)
})

test('recorder defaults and rate scaling preserve time-based cutoff', () => {
  const standard = recorder()
  expectEqual(standard._sampleRate, 16000)
  expectEqual(standard._chunkBytes, 3200)
  expectEqual(standard._bytesPerMs, 32)
  expectEqual(standard._minimumDurationMs, 600)
  expectEqual(standard._minimumBytes, 19200)

  const high = recorder({ sampleRate: 48000 })
  expectEqual(high._chunkBytes, 9600)
  expectEqual(high._bytesPerMs, 96)
  expectEqual(high._minimumBytes, 57600)

  expectEqual(recorder({ sampleRate: 0 })._sampleRate, 16000)
  expectEqual(recorder({ minimumDurationMs: Number.NaN })._minimumDurationMs, 600)
})

test('mono s16 WAV headers preserve sizes at every capture rate', () => {
  for (const { sampleRate } of Object.values(AUDIO_QUALITY_PRESETS)) {
    const pcmBytes = sampleRate * 2
    const header = wavHeader(pcmBytes, sampleRate)
    const view = new DataView(header.buffer)

    expectEqual(header.length, 44)
    expectEqual(String.fromCharCode(...header.slice(0, 4)), 'RIFF')
    expectEqual(view.getUint32(4, true), 36 + pcmBytes)
    expectEqual(String.fromCharCode(...header.slice(8, 16)), 'WAVEfmt ')
    expectEqual(view.getUint32(16, true), 16)
    expectEqual(view.getUint16(20, true), 1)
    expectEqual(view.getUint16(22, true), 1)
    expectEqual(view.getUint32(24, true), sampleRate)
    expectEqual(view.getUint32(28, true), sampleRate * 2)
    expectEqual(view.getUint16(32, true), 2)
    expectEqual(view.getUint16(34, true), 16)
    expectEqual(String.fromCharCode(...header.slice(36, 40)), 'data')
    expectEqual(view.getUint32(40, true), pcmBytes)
  }
})

test('recording ids are UTC timestamps that advance across milliseconds', () => {
  const a = recordingIdForNow()
  expectEqual(/^\d{8}T\d{6}\d{3}$/.test(a), true)
  const t = Date.now()
  while (Date.now() <= t) { /* spin to next ms */ }
  expectEqual(a === recordingIdForNow(), false)
})

test('muted capture drops cue-period PCM and unmute resumes writing', async () => {
  const value = recorder({ captureInitiallyMuted: true })
  const writes = []
  value._output = { write_all: data => writes.push(data.length) }
  value._totalBytes = 0
  let count = 0
  const bytes = new Uint8Array(value._chunkBytes)
  value._stream = {
    read_bytes_async: async () => {
      if (count++ === 0) return { get_size: () => bytes.length, get_data: () => bytes }
      return { get_size: () => 0 }
    }
  }
  await value._readLoop()
  expectEqual(value._totalBytes, 0)
  expectEqual(writes.length, 0)

  value.unmute()
  count = 0
  await value._readLoop()
  expectEqual(value._totalBytes, bytes.length)
  expectEqual(writes.length, 1)
})

test('a read requested before the sound gate opens is never accepted later', async () => {
  const value = recorder({ captureInitiallyMuted: true })
  const writes = []
  value._output = { write_all: data => writes.push(data.length) }
  value._totalBytes = 0
  const data = new Uint8Array(value._chunkBytes)
  let release
  let calls = 0
  value._stream = {
    read_bytes_async: async () => {
      if (calls++ === 0) {
        return new Promise(resolve => {
          release = () => resolve({ get_size: () => data.length, get_data: () => data })
        })
      }
      return { get_size: () => 0 }
    }
  }
  const reading = value._readLoop()
  value.unmute()
  release()
  await reading
  expectEqual(value._totalBytes, 0)
  expectEqual(writes, [])
})

test('stop preserves buffered tail PCM in the completed WAV', async () => {
  const value = recorder({ minimumDurationMs: 200 })
  const captured = new Uint8Array(value._chunkBytes).fill(0x11)
  const tail = new Uint8Array(value._chunkBytes).fill(0x22)
  const output = Gio.MemoryOutputStream.new_resizable()
  output.write_all(new Uint8Array(44), null)
  output.write_all(captured, null)
  value._output = output
  value._totalBytes = captured.length
  let signalled = false
  let releaseTail
  let reads = 0
  value._process = {
    send_signal: signal => {
      expectEqual(signal, 2)
      signalled = true
    }
  }
  value._stream = {
    read_bytes_async: async () => {
      if (reads++ === 0) {
        return new Promise(resolve => { releaseTail = () => resolve(new GLib.Bytes(tail)) })
      }
      return new GLib.Bytes(new Uint8Array())
    }
  }
  value._readPromise = value._readLoop()
  value._path = null

  const pending = value.stop()
  expectEqual(signalled, true)
  expectEqual(output.is_closed(), false)
  releaseTail()
  const outcome = await pending
  expectEqual(outcome.kind, 'ok')
  expectEqual(outcome.recording.durationMs, 200)
  expectEqual(value._captureEnabled, false)
  const wav = output.steal_as_bytes().get_data()
  const header = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  expectEqual(header.getUint32(40, true), captured.length + tail.length)
  expectEqual(Array.from(wav.slice(44)), [...captured, ...tail])
})

test('short capture returns short-tap and discards partial file', async () => {
  const value = recorder({ minimumDurationMs: 600 })
  value._process = { send_signal: () => {} }
  value._readPromise = Promise.resolve()
  value._output = Gio.MemoryOutputStream.new_resizable()
  value._totalBytes = 3200 // 100ms at 16 kHz

  const outcome = await value.stop()
  expectEqual(outcome, { kind: 'short-tap', durationMs: 100 })
  expectEqual(value._output, null)
})

test('stalled pw-record is terminated and its partial recording discarded', async () => {
  const value = recorder({ stopTimeoutMs: 40 })
  const cancellable = new Gio.Cancellable()
  let forced = false
  let signalled = false
  value._process = {
    send_signal: signal => { signalled = signal === 2 },
    force_exit: () => { forced = true }
  }
  value._readCancellable = cancellable
  value._readPromise = new Promise(resolve => {
    cancellable.connect(resolve)
  })
  value._output = Gio.MemoryOutputStream.new_resizable()
  value._output.write_all(new Uint8Array(44), null)
  value._totalBytes = 32000

  const outcome = await value.stop()
  expectEqual(signalled, true)
  expectEqual(forced, true)
  expectEqual(outcome.kind, 'capture-failure')
  expectEqual(outcome.error.message, 'Audio capture did not stop within 3 seconds')
  expectEqual(value._output, null)
})

test('in-memory capture assembles valid WAV, persists asynchronously when enabled, and stays zero-disk when disabled', async () => {
  const dir = GLib.dir_make_tmp('toas-audio-mem-XXXXXX')
  const pcm = new Uint8Array(6400)
  for (let i = 0; i < pcm.length; i += 2) {
    pcm[i] = 0x10
    pcm[i + 1] = 0x04
  }

  // persistToDisk: false -> zero files written, in-memory WAV bytes populated.
  const levels = []
  const ephemeral = recorder({
    recordingsDirectory: dir,
    minimumDurationMs: 200,
    persistToDisk: false,
    onLevel: rms => levels.push(rms)
  })
  ephemeral._id = 'ephem-1'
  ephemeral._path = null
  ephemeral._totalBytes = 0
  ephemeral._chunks = []
  let readIdx = 0
  ephemeral._process = { send_signal: () => {} }
  ephemeral._stream = {
    read_bytes_async: async () => {
      if (readIdx++ === 0) return new GLib.Bytes(pcm)
      return new GLib.Bytes(new Uint8Array())
    }
  }
  ephemeral._readPromise = ephemeral._readLoop()

  const ephemOutcome = await ephemeral.stop()
  expectEqual(ephemOutcome.kind, 'ok')
  expectEqual(ephemOutcome.recording.path, null)
  expectEqual(ephemOutcome.recording.persistPromise, undefined)
  expectEqual(ephemOutcome.recording.bytes.length, 44 + pcm.length)
  expectEqual(levels.length, 2)
  const expectedSample = ((0x10 | (0x04 << 8)) << 16 >> 16) / 32768
  expectEqual(Math.abs(levels[0] - Math.abs(expectedSample)) < 1e-6, true)

  // persistToDisk: true -> in-memory WAV + async 0600 file persistence.
  const persisted = recorder({
    recordingsDirectory: dir,
    minimumDurationMs: 200,
    persistToDisk: true
  })
  const outPath = GLib.build_filenamev([dir, 'persisted-1.wav'])
  persisted._id = 'persisted-1'
  persisted._path = outPath
  persisted._totalBytes = 0
  persisted._chunks = []
  let pIdx = 0
  persisted._process = { send_signal: () => {} }
  persisted._stream = {
    read_bytes_async: async () => {
      if (pIdx++ === 0) return new GLib.Bytes(pcm)
      return new GLib.Bytes(new Uint8Array())
    }
  }
  persisted._readPromise = persisted._readLoop()

  const persOutcome = await persisted.stop()
  expectEqual(persOutcome.kind, 'ok')
  expectEqual(persOutcome.recording.path, outPath)
  expectEqual(persOutcome.recording.bytes.length, 44 + pcm.length)
  await persOutcome.recording.persistPromise

  const file = Gio.File.new_for_path(outPath)
  const mode = file.query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint32('unix::mode') & 0o777
  expectEqual(mode, 0o600)
  const [, diskBytes] = file.load_contents(null)
  expectEqual(diskBytes.length, 44 + pcm.length)

  file.delete(null)
  GLib.rmdir(dir)
})

await run()
