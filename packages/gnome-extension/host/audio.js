import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import { wavHeader } from './wav.js'

Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async', 'read_bytes_finish')

export const AUDIO_QUALITY_PRESETS = {
  minimum: { sampleRate: 8000 },
  low: { sampleRate: 12000 },
  standard: { sampleRate: 16000 },
  high: { sampleRate: 24000 },
  maximum: { sampleRate: 48000 }
}

export const DEFAULT_SAMPLE_RATE = AUDIO_QUALITY_PRESETS.standard.sampleRate
export const DEFAULT_MINIMUM_RECORDING_DURATION_MS = 600

export function resolveSampleRate(settings) {
  return (AUDIO_QUALITY_PRESETS[settings.get_string?.('audio-quality') ?? 'standard'] ?? AUDIO_QUALITY_PRESETS.standard).sampleRate
}

export function resolveMinimumRecordingDuration(settings) {
  const ms = settings.get_uint?.('minimum-recording-duration')
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_MINIMUM_RECORDING_DURATION_MS
}

export const RecorderOutcomeKind = {
  OK: 'ok',
  SHORT_TAP: 'short-tap',
  SIZE_LIMIT: 'size-limit',
  CAPTURE_FAILURE: 'capture-failure',
  CANCELLED: 'cancelled'
}

export const recordingOutcomeOk = recording => ({ kind: RecorderOutcomeKind.OK, recording, error: null })
export const recordingOutcomeShortTap = durationMs => ({ kind: RecorderOutcomeKind.SHORT_TAP, recording: null, error: null, durationMs })
export const recordingOutcomeSizeLimit = recording => ({ kind: RecorderOutcomeKind.SIZE_LIMIT, recording, error: null })
export const recordingOutcomeCaptureFailure = error => ({ kind: RecorderOutcomeKind.CAPTURE_FAILURE, recording: null, error })
export const recordingOutcomeCancelled = () => ({ kind: RecorderOutcomeKind.CANCELLED, recording: null, error: null })

const LEVEL_WINDOW_MS = 100
const BYTES_PER_SAMPLE = 2
// Bounds an accidentally open recording (~4 min at 48 kHz mono s16).
const MAX_PCM_BYTES = 24 * 1024 * 1024
const STOP_TIMEOUT_MS = 3000

export function recordingIdForNow() {
  const now = new Date()
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}` +
    `${pad(now.getUTCMilliseconds(), 3)}`
  )
}

// Wraps pw-record streaming raw s16 PCM into a WAV file. Writes a 44-byte
// placeholder header first and rewrites it with real sizes on stop().
export class AudioRecorder {
  constructor({
    recordingsDirectory,
    onLevel,
    onError,
    sampleRate = DEFAULT_SAMPLE_RATE,
    minimumDurationMs = DEFAULT_MINIMUM_RECORDING_DURATION_MS,
    captureInitiallyMuted = false
  }) {
    this._recordingsDirectory = recordingsDirectory
    this._onLevel = onLevel
    this._onError = onError
    this._sampleRate = sampleRate || DEFAULT_SAMPLE_RATE
    this._minimumDurationMs = Number.isFinite(minimumDurationMs) && minimumDurationMs > 0
      ? minimumDurationMs
      : DEFAULT_MINIMUM_RECORDING_DURATION_MS
    this._bytesPerMs = (this._sampleRate * BYTES_PER_SAMPLE) / 1000
    this._minimumBytes = this._bytesPerMs * this._minimumDurationMs
    this._chunkBytes = Math.max(BYTES_PER_SAMPLE, Math.round((this._sampleRate * LEVEL_WINDOW_MS) / 1000) * BYTES_PER_SAMPLE)
    this._levelBuffer = new Uint8Array(this._chunkBytes)
    this._levelBufferSize = 0
    this._outcome = null
    this._captureEnabled = !captureInitiallyMuted
  }

  unmute() {
    this._captureEnabled = true
    this._levelBufferSize = 0
  }

  async start() {
    if (this._process) throw new Error('Audio capture is already running')

    const pwRecord = GLib.find_program_in_path('pw-record')
    if (!pwRecord) throw new Error('pw-record was not found. Install Fedora pipewire-utils.')

    this._process = Gio.Subprocess.new(
      [pwRecord, '--raw', `--rate=${this._sampleRate}`, '--channels=1', '--format=s16', '-'],
      Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
    )

    const id = recordingIdForNow()
    this._id = id
    this._path = GLib.build_filenamev([this._recordingsDirectory, `${id}.wav`])
    this._limitReached = false
    this._cancelled = false
    this._levelBufferSize = 0
    this._totalBytes = 0
    this._output = Gio.File.new_for_path(this._path).replace(null, false, Gio.FileCreateFlags.PRIVATE, null)
    this._output.write_all(new Uint8Array(44), null)
    this._stream = this._process.get_stdout_pipe()
    this._readCancellable = new Gio.Cancellable()
    this._readPromise = this._readLoop()
    this._readPromise.catch(error => {
      if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
        this._onError?.(error)
      }
    })
  }

  async stop() {
    if (this._outcome) return this._outcome

    const process = this._process
    if (!process) {
      return (this._outcome = this._cancelled
        ? recordingOutcomeCancelled()
        : recordingOutcomeCaptureFailure(new Error('Audio capture is not running')))
    }

    // Let pw-record flush buffered tail audio before ending capture.
    process.send_signal(2)

    let stopTimedOut = false
    const readCancellable = this._readCancellable
    const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, STOP_TIMEOUT_MS, () => {
      stopTimedOut = true
      try { process.force_exit() } catch { /* exited */ }
      readCancellable?.cancel()
      return GLib.SOURCE_REMOVE
    })

    try {
      await this._readPromise
    } catch (error) {
      if (this._cancelled) return (this._outcome = recordingOutcomeCancelled())
      if (!stopTimedOut && !error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
        this._discardFile()
        return (this._outcome = recordingOutcomeCaptureFailure(error))
      }
    } finally {
      if (!stopTimedOut) GLib.source_remove(timeoutId)
      this._captureEnabled = false
      this._process = this._stream = this._readCancellable = this._readPromise = null
    }

    if (stopTimedOut) {
      this._discardFile()
      return (this._outcome = recordingOutcomeCaptureFailure(new Error('Audio capture did not stop within 3 seconds')))
    }
    if (this._cancelled) {
      this._discardFile()
      return (this._outcome = recordingOutcomeCancelled())
    }
    if (this._limitReached) {
      this._finalizeWav()
      return (this._outcome = recordingOutcomeSizeLimit(this._takeRecording()))
    }
    if (!this._totalBytes || this._totalBytes < this._minimumBytes) {
      const durationMs = this._totalBytes ? Math.round(this._totalBytes / this._bytesPerMs) : 0
      this._discardFile()
      return (this._outcome = recordingOutcomeShortTap(durationMs))
    }

    this._finalizeWav()
    return (this._outcome = recordingOutcomeOk(this._takeRecording()))
  }

  _finalizeWav() {
    this._output.seek(0, GLib.SeekType.SET, null)
    this._output.write_all(wavHeader(this._totalBytes, this._sampleRate), null)
    this._output.close(null)
    this._output = null
  }

  _takeRecording() {
    const recording = {
      id: this._id,
      path: this._path,
      mimeType: 'audio/wav',
      sampleRate: this._sampleRate,
      channels: 1,
      durationMs: Math.round(this._totalBytes / this._bytesPerMs)
    }
    this._id = this._path = null
    this._totalBytes = 0
    return recording
  }

  async _readLoop() {
    while (this._stream) {
      // Drop chunks whose read began before the sound capture gate opened.
      const acceptAtRead = this._captureEnabled
      const bytes = await this._stream.read_bytes_async(this._chunkBytes, GLib.PRIORITY_DEFAULT, this._readCancellable)
      if (bytes.get_size() === 0 || !this._stream) break

      const data = bytes.get_data()
      if (this._totalBytes + data.length > MAX_PCM_BYTES) {
        this._limitReached = true
        this._process?.send_signal(2)
        break
      }
      if (!acceptAtRead || !this._captureEnabled) continue

      this._output.write_all(data, null)
      this._totalBytes += data.length
      this._appendLevelData(data)
    }
  }

  _appendLevelData(data) {
    let offset = 0
    while (offset < data.length) {
      const length = Math.min(data.length - offset, this._chunkBytes - this._levelBufferSize)
      this._levelBuffer.set(data.subarray(offset, offset + length), this._levelBufferSize)
      this._levelBufferSize += length
      offset += length

      if (this._levelBufferSize === this._chunkBytes) {
        this._onLevel?.(calculateRms(this._levelBuffer))
        this._levelBufferSize = 0
      }
    }
  }

  cancel() {
    this._cancelled = true
    try { this._process?.send_signal(2) } catch { /* exited */ }
  }

  destroy() {
    this._readCancellable?.cancel()
    try { this._process?.force_exit() } catch { /* exited */ }
    this._process = this._readCancellable = this._stream = this._readPromise = null
    this._discardFile()
    this._id = this._levelBuffer = this._outcome = this._recordingsDirectory = this._onLevel = this._onError = null
    this._totalBytes = this._levelBufferSize = 0
    this._limitReached = this._cancelled = this._captureEnabled = false
  }

  _discardFile() {
    try { this._output?.close(null) } catch { /* closed */ }
    this._output = null
    if (!this._path) return
    try {
      Gio.File.new_for_path(this._path).delete(null)
    } catch (error) {
      if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
        console.warn(`[toas] Could not remove partial recording: ${error.message}`)
      }
    }
    this._path = null
  }
}

function calculateRms(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const samples = Math.floor(data.byteLength / BYTES_PER_SAMPLE)
  let sum = 0
  for (let i = 0; i < samples; i++) {
    const s = view.getInt16(i * BYTES_PER_SAMPLE, true) / 32768
    sum += s * s
  }
  return samples ? Math.sqrt(sum / samples) : 0
}
