import GLib from 'gi://GLib'

import { AudioRecorder, DEFAULT_SAMPLE_RATE, resolveMinimumRecordingDuration, resolveSampleRate } from './audio.js'
import { presentFailure } from './feedback.js'
import { AttemptSignal } from './transport.js'

// Drives one voice input through record -> process -> deliver. Each run owns
// its recorder and recording until History (or deletion in private mode)
// takes ownership; async steps re-check that the run is still current.
export class ToasOrchestrator {
  constructor({ settings, history, core, output, overlay, notifier, recorderFactory = null, onStateChanged = null, cues = null }) {
    const required = { history, core, output, overlay, notifier }
    const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k)
    if (missing.length > 0) {
      throw new Error(`ToasOrchestrator requires collaborators: ${missing.join(', ')}`)
    }

    this._settings = settings
    this._history = history
    this._core = core
    this._output = output
    this._overlay = overlay
    this._notifier = notifier
    this._onStateChanged = onStateChanged
    this._cues = cues
    this._recorderFactory = recorderFactory ?? (options => new AudioRecorder(options))
    this._state = 'idle'
    this._run = null
    this._abortSignal = null
  }

  toggle() {
    if (this._state === 'idle') this.begin()
    else if (this._state === 'recording') this.end()
  }

  begin() {
    if (this._state !== 'idle') return

    // Finish any deferred startup orphan cleanup before a live recording can
    // write into recordingsDirectory.
    this._history.ensureReady?.()

    // Private mode is snapshotted at start so flipping it mid-run does not alter retention.
    const isPrivate = Boolean(this._settings?.get_boolean?.('private-mode'))
    const recordingLimit = typeof this._settings?.get_uint === 'function'
      ? this._settings.get_uint('recording-limit')
      : 1
    const run = {
      time: new Date().toISOString(),
      private: isPrivate,
      recorder: null,
      recording: null,
      ownsRecording: false,
      result: null,
      gateId: 0,
      captureEnabled: false
    }

    this._overlay.setMonitor(this._output.getFocusedMonitorIndex())
    this._overlay.setPrivate(run.private)
    const captureInitiallyMuted = Boolean(this._cues)

    run.recorder = this._recorderFactory({
      recordingsDirectory: this._history.recordingsDirectory,
      onLevel: level => {
        if (this._run === run && this._state === 'recording') this._overlay.setLevel(level)
      },
      onError: error => this._failLive(run, 'recording', error),
      sampleRate: resolveSampleRate(this._settings ?? {}),
      minimumDurationMs: resolveMinimumRecordingDuration(this._settings ?? {}),
      captureInitiallyMuted,
      persistToDisk: !isPrivate && recordingLimit > 0
    })

    this._run = run
    this._overlay.resetLevels()
    this._transition('recording')

    // Pre-establish TLS/TCP to configured provider endpoints while the user speaks.
    this._core.warmConnection?.()

    const gateMs = this._cues?.play('start') ?? 0
    if (!gateMs && captureInitiallyMuted) run.recorder.unmute()

    run.recorder.start().catch(error => this._failLive(run, 'recording', error))

    if (gateMs > 0) {
      run.gateId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, gateMs, () => {
        run.gateId = 0
        if (this._run === run && this._state === 'recording') {
          run.captureEnabled = true
          run.recorder.unmute()
        }
        return GLib.SOURCE_REMOVE
      })
    } else {
      run.captureEnabled = true
    }
  }

  async end() {
    if (this._state !== 'recording') return

    const run = this._run
    this._state = 'transcribing'
    this._clearCaptureGate(run)
    if (!run.captureEnabled) this._cues?.cancel()
    else this._transition('transcribing')

    let outcome
    try {
      outcome = await run.recorder.stop()
    } catch (error) {
      this._failLive(run, 'recording', error)
      return
    }
    if (this._run !== run) return

    if (outcome.kind === 'short-tap' || outcome.kind === 'cancelled') {
      this._finishRun(run)
      this._transition('idle')
      return
    }
    if (outcome.kind === 'capture-failure') {
      this._failLive(run, 'recording', outcome.error ?? new Error('Recording failed'))
      return
    }

    run.recording = outcome.recording
    run.ownsRecording = true
    if (!run.captureEnabled) this._transition('transcribing')

    // Stop cue plays only for a valid completed capture.
    this._cues?.play('end')
    if (outcome.kind === 'size-limit') {
      this._notifier.notify('Recording limit reached', 'The recording hit its cap, so it was cut off and is being processed.')
    }

    // Pin the target window before async processing can yield focus.
    this._output.captureFocusedWindow()
    await this._processLive(run)
  }

  async _processLive(run) {
    let result
    try {
      result = await this._process(run.recording, run)
    } catch (error) {
      if (this._run === run) {
        await this._awaitPersist(run)
        if (this._run !== run) return
        this._failLive(run, error.category === 'configuration' ? 'configuration' : 'processing', error)
      }
      return
    }
    if (this._run !== run) return

    await this._awaitPersist(run)
    if (this._run !== run) return

    run.result = result
    this._persistLive(run, 'ok')

    const insert = Boolean(this._settings?.get_boolean?.('auto-paste'))
    this._transition(insert ? 'outputting' : 'copying')

    let delivery
    try {
      delivery = await this._output.write(result.text)
    } catch (error) {
      if (this._run === run) this._failDelivery(run, error)
      return
    }
    if (this._run !== run) return

    this._finishRun(run)

    if (delivery?.reason === 'focus-mismatch') {
      this._notifier.notify('Copied to clipboard', 'The original target window is unavailable, so your text was copied to the clipboard.')
    } else if (delivery?.reason === 'paste-unavailable') {
      this._notifier.notify('Copied to clipboard', 'Automatic paste could not be confirmed. Paste manually if needed.')
    }
    if (result.warning?.type === 'refine-failed') {
      this._notifier.notify(
        delivery?.mode === 'copied' ? 'Copied the transcription' : 'Inserted the transcription',
        'Refine failed, so the original transcription was used.'
      )
    }

    this._transition('idle')
  }

  async _awaitPersist(run) {
    const pending = run.recording?.persistPromise
    if (!pending) return
    try {
      await pending
    } catch (error) {
      const failedPath = run.recording?.path
      if (run.recording) run.recording.path = null
      if (failedPath) this._history?.discardRecording({ path: failedPath })
      console.warn(`[toas] Could not save recording file: ${error.message}`)
    } finally {
      if (run.recording) {
        run.recording.persistPromise = null
        run.recording.persistCancellable = null
      }
    }
  }

  // Retry borrows retained audio, processes it with current config, and
  // updates the history entry in place without recording, deleting audio, or pasting.
  async retry(originalEntry) {
    if (this._state !== 'idle') return null
    const audio = this._history.resolveAudio(originalEntry)
    if (!audio.available || !audio.path) return null

    const run = {
      time: new Date().toISOString(),
      recording: {
        id: originalEntry.id,
        path: audio.path,
        mimeType: 'audio/wav',
        sampleRate: originalEntry.audio?.sampleRate ?? DEFAULT_SAMPLE_RATE,
        channels: 1,
        durationMs: originalEntry.audio?.durationMs ?? 0
      },
      ownsRecording: false,
      result: null
    }

    this._run = run
    this._overlay.setMonitor(null)
    this._overlay.setPrivate(false)
    this._overlay.resetLevels()
    this._transition('transcribing')

    try {
      run.result = await this._process(run.recording, run)
      if (this._run !== run) return null
      const updated = this._updateRetryEntry(originalEntry, run)
      this._finishRun(run)
      this._transition('idle')
      return updated
    } catch (error) {
      return this._run === run ? this._failRetry(run, originalEntry, error) : null
    }
  }

  async _process(recording, run) {
    const signal = new AttemptSignal()
    this._abortSignal = signal
    try {
      return await this._core.run(recording, signal, stage => {
        if (stage === 'refine' && !signal.aborted && this._run === run) {
          this._transition('refining')
        }
      })
    } finally {
      if (this._abortSignal === signal) this._abortSignal = null
    }
  }

  cancel() {
    if (this._state === 'idle') return
    this._cues?.cancel()
    const run = this._run
    this._abortSignal?.abort()
    this._output.cancel()
    run?.recorder?.cancel()
    this._finishRun(run)
    this._transition('idle')
  }

  clearHistory() {
    return this._state === 'idle' ? this._history.clear() : null
  }

  _failLive(run, stage, error) {
    if (this._run !== run) return
    if (stage === 'recording') this._cues?.cancel()

    const failure = failureFrom(error, stage)
    const presentation = presentFailure(failure, stage)
    if (!presentation) {
      this._finishRun(run)
      this._transition('idle')
      return
    }

    console.error(`[toas] ${error?.stack ?? error}`)
    if (run.recording) this._persistLive(run, 'error', failure)

    this._finishRun(run)
    this._presentError(presentation.summary)
    this._notifier.notify(presentation.summary, presentation.guidance)
  }

  _failRetry(run, originalEntry, error) {
    const failure = failureFrom(error, error?.category === 'configuration' ? 'configuration' : 'processing')
    const presentation = presentFailure(failure, failure.stage)
    if (!presentation) {
      this._finishRun(run)
      this._transition('idle')
      return null
    }

    console.error(`[toas] ${error?.stack ?? error}`)
    const updated = this._updateRetryEntry(originalEntry, run, failure)
    this._finishRun(run)
    this._presentError(presentation.summary)
    return updated
  }

  _failDelivery(run, error) {
    console.error(`[toas] ${error?.stack ?? error}`)
    this._finishRun(run)
    const summary = 'Text delivery failed'
    this._presentError(summary)
    this._notifier.notify(summary, 'The voice input was processed, but the text could not be delivered.')
  }

  _persistLive(run, status, error = null) {
    if (!run.recording || !run.ownsRecording) return false
    if (run.private) {
      this._discardOwnedRecording(run.recording)
      run.ownsRecording = false
      return false
    }

    try {
      this._history.append(this._historyEntry(run, status, error))
      run.ownsRecording = false
      return true
    } catch (historyError) {
      console.error(`[toas] Could not save history: ${historyError.message}`)
      this._discardOwnedRecording(run.recording)
      run.ownsRecording = false
      return false
    }
  }

  _updateRetryEntry(originalEntry, run, error = null) {
    try {
      const updated = this._history.update(originalEntry.id, this._historyEntry(run, error ? 'error' : 'ok', error))
      if (!updated) console.warn('[toas] Retry update dropped: original voice input is gone')
      return updated
    } catch (historyError) {
      console.error(`[toas] Could not update retry entry: ${historyError.message}`)
      return null
    }
  }

  _historyEntry(run, status, error = null) {
    const result = run.result || {}
    const trace = result.trace ?? error?.trace ?? []
    const transcribeTrace = trace.find(item => item.role === 'primary' || item.role === 'transcribe')
    const refineTrace = trace.find(item => item.role === 'refine')
    const entry = { id: GLib.uuid_string_random(), time: run.time, status }

    if (run.ownsRecording && run.recording) {
      entry.audio = {
        ...(run.recording.path ? { file: GLib.path_get_basename(run.recording.path) } : {}),
        durationMs: run.recording.durationMs ?? 0,
        sampleRate: run.recording.sampleRate ?? DEFAULT_SAMPLE_RATE
      }
    }
    if (typeof result.text === 'string' && result.text) entry.text = result.text

    if (transcribeTrace) {
      entry.transcribe = historyStep(transcribeTrace)
      if (!entry.transcribe.text && !refineTrace && entry.text) entry.transcribe.text = entry.text
    } else if (error) {
      entry.transcribe = { error: historyError(error) }
    }
    if (refineTrace) entry.refine = historyStep(refineTrace)
    return entry
  }

  _presentError(summary) {
    this._state = 'idle'
    this._overlay.render('error', summary)
    this._onStateChanged?.('error', summary)
  }

  _transition(state, message = '') {
    this._state = state
    this._overlay.render(state, message)
    this._onStateChanged?.(state, message)
  }

  _clearCaptureGate(run) {
    if (run?.gateId) {
      GLib.source_remove(run.gateId)
      run.gateId = 0
    }
  }

  _discardOwnedRecording(recording) {
    if (!recording) return
    recording.bytes = null
    const path = recording.path
    const pending = recording.persistPromise
    const cancellable = recording.persistCancellable
    recording.persistPromise = null
    recording.persistCancellable = null
    if (cancellable) {
      try { cancellable.cancel() } catch { /* already done */ }
    }
    const history = this._history
    if (pending) {
      // Snapshot the original path before settling so concurrent _awaitPersist()
      // failure clearing recording.path cannot prevent orphan cleanup on destroy().
      const cleanup = () => {
        if (!history) return
        history.discardRecording(recording.path ? recording : path ? { ...recording, path } : recording)
      }
      pending.then(cleanup, cleanup)
      return
    }
    history?.discardRecording(recording)
  }

  _finishRun(run) {
    if (!run) return
    this._clearCaptureGate(run)
    try { run.recorder?.destroy() } catch { /* recorder may already be gone */ }
    if (run.ownsRecording && run.recording) {
      this._discardOwnedRecording(run.recording)
      run.ownsRecording = false
    } else if (run.recording) {
      run.recording.bytes = null
    }
    if (this._run === run) this._run = null
  }

  destroy() {
    this._onStateChanged = null
    this._cues?.cancel()
    this._abortSignal?.abort()
    this._output?.cancel()
    this._run?.recorder?.cancel()
    this._finishRun(this._run)
    this._core = this._output = this._history = this._overlay = this._notifier = this._cues = this._settings = this._abortSignal = null
    this._state = 'idle'
  }
}

function failureFrom(error, stage) {
  return {
    stage,
    message: error?.message ?? String(error),
    ...(error?.category ? { category: error.category } : {}),
    ...(error?.trace ? { trace: error.trace } : {})
  }
}

function historyStep(trace) {
  const step = {}
  if (trace.provider) step.provider = trace.provider
  if (trace.model) step.model = trace.model
  if (trace.text) step.text = trace.text
  if (Number.isFinite(trace.elapsedMs)) step.latencyMs = Math.round(trace.elapsedMs)
  if (trace.usage) step.usage = trace.usage
  if (trace.requestId) step.requestId = trace.requestId
  if (trace.responseId) step.responseId = trace.responseId
  if (trace.status === 'error' || trace.error) {
    step.error = historyError({ category: trace.errorCategory, message: trace.error ?? 'Processing failed' })
  }
  return step
}

function historyError(error) {
  return { ...(error?.category ? { code: error.category } : {}), message: error?.message ?? String(error) }
}
