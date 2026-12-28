import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import { wavHeader } from '../core/wav.js'

Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async', 'read_bytes_finish')
Gio._promisify(Gio.File.prototype, 'replace_contents_async', 'replace_contents_finish')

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

const LEVEL_WINDOW_MS = 100
const BYTES_PER_SAMPLE = 2
// Bounds an accidentally open recording (~4 min at 48 kHz mono s16).
const MAX_PCM_BYTES = 24 * 1024 * 1024
const STOP_TIMEOUT_MS = 3000
const IS_LITTLE_ENDIAN = new Uint16Array(new Uint8Array([1, 0]).buffer)[0] === 1

let cachedPwRecordPath = null

function resolvePwRecord() {
  if (cachedPwRecordPath && GLib.file_test(cachedPwRecordPath, GLib.FileTest.IS_EXECUTABLE)) {
    return cachedPwRecordPath
  }
  cachedPwRecordPath = GLib.find_program_in_path('pw-record')
  return cachedPwRecordPath
}

export function recordingIdForNow() {
  const now = new Date()
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}` +
    `${pad(now.getUTCMilliseconds(), 3)}`
  )
}

// Wraps pw-record streaming raw s16 PCM into memory chunks during capture so
// recording never performs synchronous disk I/O on the GNOME Shell main loop.
// Valid captures assemble the WAV once on stop(), hand in-memory bytes directly
// to CoreRunner (eliminating disk re-reads), and persist asynchronously with
// 0600 permissions only when retention is enabled (zero disk I/O for private
// mode, recording-limit=0, short taps, and cancellations).
export class AudioRecorder {
  constructor({
    recordingsDirectory,
    onLevel,
    onError,
    sampleRate = DEFAULT_SAMPLE_RATE,
    minimumDurationMs = DEFAULT_MINIMUM_RECORDING_DURATION_MS,
    captureInitiallyMuted = false,
    stopTimeoutMs = STOP_TIMEOUT_MS,
    persistToDisk = true
  }) {
    this._recordingsDirectory = recordingsDirectory
    this._onLevel = onLevel
    this._onError = onError
    this._sampleRate = sampleRate || DEFAULT_SAMPLE_RATE
    this._minimumDurationMs = Number.isFinite(minimumDurationMs) && minimumDurationMs > 0
      ? minimumDurationMs
      : DEFAULT_MINIMUM_RECORDING_DURATION_MS
    this._stopTimeoutMs = stopTimeoutMs
    this._persistToDisk = Boolean(persistToDisk)
    this._bytesPerMs = (this._sampleRate * BYTES_PER_SAMPLE) / 1000
    this._minimumBytes = this._bytesPerMs * this._minimumDurationMs
    this._chunkBytes = Math.max(BYTES_PER_SAMPLE, Math.round((this._sampleRate * LEVEL_WINDOW_MS) / 1000) * BYTES_PER_SAMPLE)
    this._levelBuffer = new Uint8Array(this._chunkBytes)
    this._levelBufferSize = 0
    this._chunks = null
    this._output = null
    this._outcome = null
    this._captureEnabled = !captureInitiallyMuted
  }

  unmute() {
    this._captureEnabled = true
    this._levelBufferSize = 0
  }

  async start() {
    if (this._process) throw new Error('Audio capture is already running')

    const pwRecord = resolvePwRecord()
    if (!pwRecord) throw new Error('pw-record was not found. Install Fedora pipewire-utils.')

    this._process = Gio.Subprocess.new(
      [pwRecord, '--raw', `--rate=${this._sampleRate}`, '--channels=1', '--format=s16', '-'],
      Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
    )

    const id = recordingIdForNow()
    this._id = id
    this._path = this._persistToDisk && this._recordingsDirectory
      ? GLib.build_filenamev([this._recordingsDirectory, `${id}.wav`])
      : null
    this._limitReached = false
    this._cancelled = false
    this._levelBufferSize = 0
    this._totalBytes = 0
    this._chunks = []
    this._output = null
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
        ? { kind: 'cancelled' }
        : { kind: 'capture-failure', error: new Error('Audio capture is not running') })
    }

    // Let pw-record flush buffered tail audio before ending capture.
    process.send_signal(2)

    let stopTimedOut = false
    const readCancellable = this._readCancellable
    const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._stopTimeoutMs, () => {
      stopTimedOut = true
      try { process.force_exit() } catch { /* exited */ }
      readCancellable?.cancel()
      return GLib.SOURCE_REMOVE
    })

    try {
      await this._readPromise
    } catch (error) {
      if (this._cancelled) return (this._outcome = { kind: 'cancelled' })
      if (!stopTimedOut && !error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
        this._discardCapture()
        return (this._outcome = { kind: 'capture-failure', error })
      }
    } finally {
      if (!stopTimedOut) GLib.source_remove(timeoutId)
      this._captureEnabled = false
      this._process = this._stream = this._readCancellable = this._readPromise = null
    }

    if (stopTimedOut) {
      this._discardCapture()
      return (this._outcome = { kind: 'capture-failure', error: new Error('Audio capture did not stop within 3 seconds') })
    }
    if (this._cancelled) {
      this._discardCapture()
      return (this._outcome = { kind: 'cancelled' })
    }
    if (this._limitReached) {
      return (this._outcome = { kind: 'size-limit', recording: this._finalizeRecording() })
    }
    if (!this._totalBytes || this._totalBytes < this._minimumBytes) {
      const durationMs = this._totalBytes ? Math.round(this._totalBytes / this._bytesPerMs) : 0
      this._discardCapture()
      return (this._outcome = { kind: 'short-tap', durationMs })
    }

    return (this._outcome = { kind: 'ok', recording: this._finalizeRecording() })
  }

  _finalizeRecording() {
    const durationMs = Math.round(this._totalBytes / this._bytesPerMs)
    const id = this._id
    const path = this._path
    const sampleRate = this._sampleRate
    const totalBytes = this._totalBytes
    let wavBytes = null
    let persistPromise = null
    let persistCancellable = null

    if (this._output) {
      this._output.seek(0, GLib.SeekType.SET, null)
      this._output.write_all(wavHeader(totalBytes, sampleRate), null)
      this._output.close(null)
      this._output = null
    } else if (this._chunks) {
      wavBytes = assembleWav(this._chunks, totalBytes, sampleRate)
      this._chunks = null
      if (this._persistToDisk && path) {
        persistCancellable = new Gio.Cancellable()
        persistPromise = persistWavAsync(path, wavBytes, persistCancellable)
        // Mark handled so an early disk error never logs an unhandled rejection
        // while network processing runs in parallel; callers awaiting
        // persistPromise still observe the real rejection.
        persistPromise.catch(() => {})
      }
    }

    this._id = this._path = null
    this._totalBytes = 0

    const recording = {
      id,
      path,
      mimeType: 'audio/wav',
      sampleRate,
      channels: 1,
      durationMs
    }
    if (wavBytes) recording.bytes = wavBytes
    if (persistPromise) {
      recording.persistPromise = persistPromise
      recording.persistCancellable = persistCancellable
    }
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

      if (this._output) {
        this._output.write_all(data, null)
      } else {
        this._chunks ??= []
        this._chunks.push(data)
      }
      this._totalBytes += data.length
      this._appendLevelData(data)
    }
  }

  _appendLevelData(data) {
    let offset = 0
    const total = data.length
    const chunkBytes = this._chunkBytes

    // Fast zero-copy path when an aligned chunk fills a full level window.
    if (this._levelBufferSize === 0) {
      while (total - offset >= chunkBytes) {
        this._onLevel?.(calculateRmsSlice(data, offset, chunkBytes))
        offset += chunkBytes
      }
      if (offset < total) {
        const rem = total - offset
        this._levelBuffer.set(data.subarray(offset, total), 0)
        this._levelBufferSize = rem
      }
      return
    }

    while (offset < total) {
      const length = Math.min(total - offset, chunkBytes - this._levelBufferSize)
      this._levelBuffer.set(data.subarray(offset, offset + length), this._levelBufferSize)
      this._levelBufferSize += length
      offset += length

      if (this._levelBufferSize === chunkBytes) {
        this._onLevel?.(calculateRmsSlice(this._levelBuffer, 0, chunkBytes))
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
    this._discardCapture()
    this._id = this._levelBuffer = this._outcome = this._recordingsDirectory = this._onLevel = this._onError = null
    this._totalBytes = this._levelBufferSize = 0
    this._limitReached = this._cancelled = this._captureEnabled = false
  }

  _discardCapture() {
    this._chunks = null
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

function assembleWav(chunks, totalBytes, sampleRate) {
  const wav = new Uint8Array(44 + totalBytes)
  wav.set(wavHeader(totalBytes, sampleRate), 0)
  let offset = 44
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]
    wav.set(chunk, offset)
    offset += chunk.length
    chunks[i] = null
  }
  return wav
}

async function persistWavAsync(path, wavBytes, cancellable) {
  GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700)
  const file = Gio.File.new_for_path(path)
  await file.replace_contents_async(
    new GLib.Bytes(wavBytes),
    null,
    false,
    Gio.FileCreateFlags.PRIVATE,
    cancellable
  )
}

function calculateRmsSlice(data, offset, byteLength) {
  const samples = byteLength >> 1
  if (!samples) return 0
  let sum = 0
  const byteOffset = data.byteOffset + offset
  if (IS_LITTLE_ENDIAN && (byteOffset & 1) === 0) {
    const pcm = new Int16Array(data.buffer, byteOffset, samples)
    for (let i = 0; i < samples; i++) {
      const s = pcm[i]
      sum += s * s
    }
  } else {
    const end = offset + (samples << 1)
    for (let i = offset; i < end; i += 2) {
      const s = (data[i] | (data[i + 1] << 8)) << 16 >> 16
      sum += s * s
    }
  }
  return Math.sqrt(sum / samples) / 32768
}
