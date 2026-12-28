// Fake collaborators for GNOME host tests.

export class FakeSettings {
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

export class FakeRecorder {
  constructor({ recording = null, stopError = null } = {}) {
    this.recording = recording
    this.stopError = stopError
    this.starts = 0
    this.stops = 0
    this.cancels = 0
    this.destroys = 0
  }
  async start() { this.starts++ }
  async stop() {
    this.stops++
    if (this.stopError) throw this.stopError
    return this.recording
  }
  cancel() { this.cancels++ }
  destroy() { this.destroys++ }
}

export class FakeCore {
  constructor({ text = 'hello', error = null, warning = null, trace = null, delayMs = 0, refineStage = false } = {}) {
    this.text = text
    this.error = error
    this.warning = warning
    this.trace = trace
    this.delayMs = delayMs
    this.refineStage = refineStage
    this.calls = []
    this.receivedSignals = []
  }

  async run(recording, signal, onStage = null) {
    this.calls.push({ recording, signal })
    this.receivedSignals.push(signal)
    if (this.delayMs) await new Promise(resolve => setTimeout(resolve, this.delayMs))
    if (this.refineStage) onStage?.('refine')
    if (this.error) throw this.error

    return {
      text: this.text,
      trace: this.trace ?? [{
        role: 'primary',
        provider: 'fake',
        model: 'fake-model',
        input: 'audio',
        status: 'ok',
        elapsedMs: 100,
        context: [],
        usage: null,
        requestId: null,
        responseId: 'fake-id',
        text: this.text
      }],
      warning: this.warning
    }
  }
}

export class FakePaster {
  constructor({ delayMs = 0, deliveryMode = 'insert', focusMismatch = false, error = null } = {}) {
    this.delayMs = delayMs
    this.mode = deliveryMode
    this.focusMismatch = focusMismatch
    this.error = error
    this.writes = []
    this.capturedWindows = []
    this.cancels = 0
    this.destroys = 0
    this.resolveWrite = null
    this.monitorIndex = null
  }
  getFocusedMonitorIndex() { return this.monitorIndex }
  captureFocusedWindow() { this.capturedWindows.push(`capture-${this.capturedWindows.length}`) }
  async write(text) {
    this.writes.push(text)
    if (this.delayMs) await new Promise(resolve => { this.resolveWrite = resolve })
    if (this.error) throw this.error
    if (this.focusMismatch) return { mode: 'copied', reason: 'focus-mismatch' }
    return { mode: this.mode === 'clipboard' ? 'copied' : 'inserted' }
  }
  cancel() { this.cancels++ }
  destroy() { this.destroys++ }
}

export class FakeHistory {
  constructor() {
    this.appends = []
    this.updates = []
    this.discarded = []
    this.entries = []
    this.clears = 0
  }
  get recordingsDirectory() { return '/tmp/fake-recordings' }
  append(entry) {
    this.appends.push(entry)
    this.entries.push(entry)
    return entry
  }
  update(id, fields) {
    const index = this.entries.findIndex(entry => entry.id === id)
    if (index < 0) return null
    const current = this.entries[index]
    const updated = { ...current, time: fields.time ?? current.time, status: fields.status, transcribe: fields.transcribe }
    if (typeof fields.text === 'string' && fields.text) updated.text = fields.text
    else delete updated.text
    if (fields.refine) updated.refine = fields.refine
    else delete updated.refine
    this.entries[index] = updated
    this.updates.push(updated)
    return updated
  }
  resolveAudio(entry) {
    return {
      available: Boolean(entry?.audio?.file),
      path: entry?.audio?.file ? `/tmp/state/recordings/${entry.audio.file}` : null
    }
  }
  get(id) { return this.entries.find(entry => entry.id === id) ?? null }
  discardRecording(recording) { this.discarded.push(recording) }
  clear() {
    this.clears++
    return this.appends.length
  }
}

export class FakeOverlay {
  constructor() {
    this.states = []
    this.levels = []
    this.resets = 0
    this.destroys = 0
    this.privateFlags = []
    this.monitors = []
  }
  render(state, message = '') { this.states.push({ state, message }) }
  setLevel(level) { this.levels.push(level) }
  resetLevels() { this.resets++ }
  setPrivate(enabled) { this.privateFlags.push(enabled) }
  setMonitor(index) { this.monitors.push(index) }
  destroy() { this.destroys++ }
}

export class FakeNotifier {
  constructor() { this.notifications = [] }
  notify(title, body) { this.notifications.push({ title, body }) }
}
