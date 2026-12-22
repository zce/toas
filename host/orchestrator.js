import GLib from 'gi://GLib'

import {
  AudioRecorder,
  DEFAULT_SAMPLE_RATE,
  RecorderOutcomeKind,
  resolveMinimumRecordingDuration,
  resolveSampleRate
} from './audio.js'
import { failureCode, presentFailure } from './feedback.js'
import { AttemptSignal } from './transport.js'

// Drives one voice input through record -> process -> deliver. Each run owns
// its recorder and recording until History (or deletion in private mode)
// takes them over; every asynchronous step re-checks that the run is still
// the live one before touching state.
export class ToasOrchestrator {
  constructor({
    settings,
    history,
    kernel,
    output,
    overlay,
    notifier,
    recorderFactory = null,
    onStateChanged = null,
    cues = null
  }) {
    this._settings = settings
    this._history = history
    this._kernel = kernel
    this._output = output
    this._overlay = overlay
    this._notifier = notifier
    this._onStateChanged = onStateChanged
    this._cues = cues

    const missing = [
      ['history', history],
      ['kernel', kernel],
      ['output', output],
      ['overlay', overlay],
      ['notifier', notifier]
    ]
      .filter(([, value]) => !value)
      .map(([name]) => name)
    if (missing.length > 0) {
      throw new Error(`ToasOrchestrator requires collaborators: ${missing.join(', ')}`)
    }

    this._recorderFactory = recorderFactory ?? (options => new AudioRecorder(options))
    this._state = 'idle'
    this._run = null
    this._nextRunId = 0
    this._abortSignal = null
  }

  get state() {
    return this._state
  }

  toggle() {
    if (this._state === 'idle') {
      this.begin()
    } else if (this._state === 'recording') {
      this.end()
    }
  }

  begin(options = {}) {
    if (this._state !== 'idle') {
      return null
    }

    // Private mode is snapshotted at begin; flipping the switch mid-run
    // cannot change what this run retains.
    const run = {
      id: ++this._nextRunId,
      time: new Date().toISOString(),
      private: Boolean(this._settings?.get_boolean?.('private-mode')),
      external: options.external ?? null,
      recorder: null,
      recording: null,
      ownsRecording: false,
      result: null,
      gateId: 0,
      captureEnabled: false
    }

    if (!run.external) {
      this._overlay.setMonitor(this._output.getFocusedMonitorIndex())
      this._overlay.setPrivate(run.private)
    }
    const captureInitiallyMuted = !run.external && Boolean(this._cues)
    // Construct the recorder before the UI and sound are activated. If this
    // fails, no start cue or visible recording state is left behind.
    run.recorder = this._recorderFactory({
      recordingsDirectory: this._history.recordingsDirectory,
      onLevel: level => {
        if (this._run === run && this._state === 'recording' && !run.external) {
          this._overlay.setLevel(level)
        }
      },
      onError: error => this._failLive(run, 'recording', error),
      sampleRate: resolveSampleRate(this._settings ?? {}),
      minimumDurationMs: resolveMinimumRecordingDuration(this._settings ?? {}),
      captureInitiallyMuted
    })

    this._run = run
    if (!run.external) {
      this._overlay.resetLevels()
    }
    this._transition('recording', '', run.external)

    // Start cue and visual entry share the same turn. Discard microphone PCM
    // until the cue and hardware buffer allowance have elapsed.
    const gateMs = run.external ? 0 : (this._cues?.play('start') ?? 0)
    if (!gateMs && captureInitiallyMuted) {
      run.recorder.unmute()
    }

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
    return run.id
  }

  async end(runId = null) {
    if (this._state !== 'recording') {
      return
    }

    const run = this._run
    if (runId != null && run?.id !== runId) {
      return
    }
    this._state = 'transcribing'
    this._clearCaptureGate(run)
    if (!run.captureEnabled) {
      this._cues?.cancel()
    }

    // Show Processing immediately. The recorder still needs to drain
    // already captured PCM, so do not play the end cue until it has
    // completely stopped; otherwise the cue can enter the tail of the WAV.
    if (run.captureEnabled) {
      this._transition('transcribing', '', run.external)
    }

    let outcome
    try {
      outcome = await run.recorder.stop()
    } catch (error) {
      this._failLive(run, 'recording', error)
      return
    }
    if (this._run !== run) {
      return
    }

    if (outcome.kind === RecorderOutcomeKind.SHORT_TAP || outcome.kind === RecorderOutcomeKind.CANCELLED) {
      const status = outcome.kind === RecorderOutcomeKind.SHORT_TAP ? 'empty' : 'cancelled'
      this._finishRun(run)
      this._transition('idle', '', run.external)
      this._finishExternal(run, { status })
      return
    }

    if (outcome.kind === RecorderOutcomeKind.CAPTURE_FAILURE) {
      this._failLive(run, 'recording', outcome.error ?? new Error('Recording failed'))
      return
    }

    run.recording = outcome.recording
    run.ownsRecording = true

    if (!run.captureEnabled) {
      this._transition('transcribing', '', run.external)
    }

    // Only a valid completed capture earns the stop cue. Short taps,
    // cancellations and capture failures are all silent.
    if (!run.external) {
      this._cues?.play('end')
    }

    if (outcome.kind === RecorderOutcomeKind.SIZE_LIMIT && !run.external) {
      this._notifier.notify('Recording limit reached', 'The recording hit its cap, so it was cut off and is being processed.')
    }

    // The window focused when recording stops owns this delivery. Capture it
    // before config/audio loading or provider I/O can yield to another window.
    if (!run.external) {
      this._output.captureFocusedWindow()
    }
    await this._processLive(run)
  }

  async _processLive(run) {
    let result
    try {
      result = await this._process(run.recording, run)
    } catch (error) {
      if (this._run === run) {
        this._failLive(run, error.category === 'configuration' ? 'configuration' : 'processing', error)
      }
      return
    }
    if (this._run !== run) {
      return
    }

    run.result = result
    this._persistLive(run, 'ok')

    if (run.external) {
      this._finishRun(run)
      this._transition('idle', '', run.external)
      this._finishExternal(run, { status: 'ok', text: result.text })
      return
    }

    const insert = Boolean(this._settings?.get_boolean?.('auto-paste'))
    this._transition(insert ? 'outputting' : 'copying')

    let delivery
    try {
      delivery = await this._output.write(result.text)
    } catch (error) {
      if (this._run === run) {
        this._failDelivery(run, error)
      }
      return
    }
    if (this._run !== run) {
      return
    }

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

  // Retry borrows retained audio, processes it with the current config, and
  // appends another attempt. It never records, owns/deletes source audio, or
  // delivers text to another app.
  async retry(originalEntry) {
    if (this._state !== 'idle') {
      return null
    }

    const audio = this._history.resolveAudio(originalEntry)
    if (!audio.available || !audio.path) {
      return null
    }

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
    this._transition('transcribing')

    try {
      run.result = await this._process(run.recording, run)
      if (this._run !== run) {
        return null
      }

      const attempt = this._appendRetryAttempt(originalEntry, run)
      this._finishRun(run)
      this._transition('idle')
      return attempt
    } catch (error) {
      if (this._run !== run) {
        return null
      }
      return this._failRetry(run, originalEntry, error)
    }
  }

  async _process(recording, run) {
    const signal = new AttemptSignal()
    this._abortSignal = signal
    try {
      return await this._kernel.run(recording, signal, stage => {
        if (stage !== 'refine' || signal.aborted || this._run !== run) {
          return
        }
        this._transition('refining', '', run.external)
      })
    } finally {
      if (this._abortSignal === signal) {
        this._abortSignal = null
      }
    }
  }

  cancel() {
    if (this._state === 'idle') {
      return
    }

    const run = this._run
    if (!run?.external) {
      this._cues?.cancel()
    }
    this._abortSignal?.abort()
    this._output.cancel()
    run?.recorder?.cancel()
    this._finishRun(run)
    this._transition('idle', '', run?.external)
    this._finishExternal(run, { status: 'cancelled' })
  }

  clearHistory() {
    if (this._state !== 'idle') {
      return null
    }
    return this._history.clear()
  }

  _failLive(run, stage, error) {
    if (this._run !== run) {
      return
    }

    // If capture itself failed, stop the start/stop cue immediately. A
    // failure must not keep sounding like a successful recording boundary.
    if (stage === 'recording' && !run.external) {
      this._cues?.cancel()
    }

    const failure = failureFrom(error, stage)
    const presentation = presentFailure(failure, stage)
    if (!presentation) {
      this._finishRun(run)
      this._transition('idle', '', run.external)
      this._finishExternal(run, { status: 'cancelled' })
      return
    }

    const external = run.external
    console.error(`[toas] ${error?.stack ?? error}`)
    if (run.recording) {
      this._persistLive(run, 'error', failure)
    }

    this._finishRun(run)
    this._presentError(presentation, external)
    this._finishExternal(run, {
      status: 'error',
      code: failureCode(failure, stage),
      summary: presentation.summary,
      guidance: presentation.guidance
    })
    if (!external) {
      this._notifier.notify(presentation.summary, presentation.guidance)
    }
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
    const attempt = this._appendRetryAttempt(originalEntry, run, failure)
    this._finishRun(run)
    this._presentError(presentation)
    return attempt
  }

  _failDelivery(run, error) {
    console.error(`[toas] ${error?.stack ?? error}`)
    // Processing was already persisted; a delivery failure is not a second
    // processing failure and must not append another history row.
    this._finishRun(run)
    const summary = 'Text delivery failed'
    this._state = 'idle'
    this._overlay.render('error', summary)
    this._onStateChanged?.('error', summary)
    this._notifier.notify(summary, 'The voice input was processed, but the text could not be delivered.')
  }

  _persistLive(run, status, error = null) {
    if (!run.recording || !run.ownsRecording) {
      return false
    }

    if (run.private) {
      this._history.discardRecording(run.recording)
      run.ownsRecording = false
      return false
    }

    try {
      this._history.append(this._historyEntry(run, status, error))
      // A successful append transfers ownership to History, which retains or
      // deletes the WAV according to the recording limit.
      run.ownsRecording = false
      return true
    } catch (historyError) {
      console.error(`[toas] Could not save history: ${historyError.message}`)
      this._history.discardRecording(run.recording)
      run.ownsRecording = false
      return false
    }
  }

  _appendRetryAttempt(originalEntry, run, error = null) {
    const entry = this._historyEntry(run, error ? 'error' : 'ok', error)
    try {
      const attempt = this._history.appendAttempt(originalEntry, entry)
      if (!attempt) {
        console.warn('[toas] Retry attempt dropped: original voice input is gone')
      }
      return attempt
    } catch (historyError) {
      console.error(`[toas] Could not save retry attempt: ${historyError.message}`)
      return null
    }
  }

  _historyEntry(run, status, error = null) {
    const result = run.result || {}
    const trace = result.trace ?? error?.trace ?? []
    const transcribeTrace = trace.find(item => item.role === 'primary' || item.role === 'transcribe')
    const refineTrace = trace.find(item => item.role === 'refine')
    const entry = {
      id: GLib.uuid_string_random(),
      time: run.time,
      status
    }

    if (run.ownsRecording && run.recording) {
      entry.audio = {
        file: GLib.path_get_basename(run.recording.path),
        durationMs: run.recording.durationMs ?? 0,
        sampleRate: run.recording.sampleRate ?? DEFAULT_SAMPLE_RATE
      }
    }
    if (typeof result.text === 'string' && result.text) {
      entry.text = result.text
    }

    if (transcribeTrace) {
      entry.transcribe = historyStep(transcribeTrace)
      if (!entry.transcribe.text && !refineTrace && entry.text) {
        entry.transcribe.text = entry.text
      }
    } else if (error) {
      entry.transcribe = { error: historyError(error) }
    }

    if (refineTrace) {
      entry.refine = historyStep(refineTrace)
    }
    return entry
  }

  _finishExternal(run, outcome) {
    const external = run?.external
    if (!external) {
      return
    }
    run.external = null
    try {
      external.done(outcome)
    } catch (error) {
      console.error(`[toas] External result delivery failed: ${error?.message ?? error}`)
    }
  }

  _notifyExternalState(external, state) {
    if (!external || typeof external.state !== 'function') {
      return
    }
    try {
      external.state(state)
    } catch (error) {
      console.error(`[toas] External state delivery failed: ${error?.message ?? error}`)
    }
  }

  _presentError(presentation, external = null) {
    this._state = 'idle'
    if (external) {
      this._notifyExternalState(external, 'idle')
      return
    }
    this._overlay.render('error', presentation.summary)
    this._onStateChanged?.('error', presentation.summary)
  }

  _transition(state, message = '', external = null) {
    this._state = state
    if (external) {
      this._notifyExternalState(external, state)
      return
    }
    this._overlay.render(state, message)
    this._onStateChanged?.(state, message)
  }

  _clearCaptureGate(run) {
    if (run?.gateId) {
      GLib.source_remove(run.gateId)
      run.gateId = 0
    }
  }

  _finishRun(run) {
    if (!run) {
      return
    }
    this._clearCaptureGate(run)

    // Best effort: extension disable or cancellation may race a dead process.
    try {
      run.recorder?.destroy()
    } catch {
      // Recorder teardown failure is not caller-recoverable.
    }

    if (run.ownsRecording && run.recording) {
      this._history.discardRecording(run.recording)
      run.ownsRecording = false
    }
    if (this._run === run) {
      this._run = null
    }
  }

  destroy() {
    const run = this._run
    this._onStateChanged = null
    this._cues?.cancel()
    this._abortSignal?.abort()
    this._output?.cancel()
    run?.recorder?.cancel()
    this._finishRun(run)

    this._kernel = null
    this._output = null
    this._history = null
    this._overlay = null
    this._notifier = null
    this._cues = null
    this._settings = null
    this._abortSignal = null
    this._state = 'idle'
    this._notifyExternalState(run?.external, 'idle')
    this._finishExternal(run, { status: 'cancelled' })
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

// Persisted per-stage details: text, provider/model, latency, usage, and
// ids — never raw HTTP bodies or credentials.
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
    step.error = historyError({
      category: trace.errorCategory,
      message: trace.error ?? 'Processing failed'
    })
  }
  return step
}

function historyError(error) {
  return {
    ...(error?.category ? { code: error.category } : {}),
    message: error?.message ?? String(error)
  }
}
