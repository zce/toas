import { HUD_TIMING } from './hud/engine.js'

const ERROR_HIDE_MS = HUD_TIMING.errorAutoHideMs

const STATE_LABELS = {
  transcribing: 'Transcribing…',
  refining: 'Refining…',
  outputting: 'Inserting…',
  copying: 'Copying…'
}

// Drives the overlay view from voice-input states; a generation counter
// invalidates stale error auto-hide timers when states change quickly.
export class ToasOverlayPresenter {
  constructor({ view, hideDelay = ERROR_HIDE_MS } = {}) {
    this._view = view
    this._hideDelay = hideDelay
    this._timer = null
    this._generation = 0
  }

  setOnCancelRequested(handler) {
    this._view.setOnCancelRequested(handler)
  }

  setMonitor(monitorIndex) {
    this._view.setMonitor(monitorIndex)
  }

  setPrivate(enabled) {
    this._view.setPrivate(Boolean(enabled))
  }

  setHudTheme(id) {
    this._view.setHudTheme(id)
  }

  render(state, message = '') {
    this._generation++
    this._clearTimer()

    const mode = state === 'recording' ? 'recording' : state === 'error' ? 'error' : Object.hasOwn(STATE_LABELS, state) ? 'busy' : 'hidden'
    if (mode === 'hidden') {
      this._view.hide()
      return
    }

    const error = mode === 'error'
    this._view.render(state, error ? message || 'Voice input failed' : STATE_LABELS[state] ?? '')
    this._view.setMode(mode)
    this._view.show()

    if (error) {
      const generation = this._generation
      this._timer = setTimeout(() => {
        this._timer = null
        if (generation === this._generation) this._view.hide()
      }, this._hideDelay)
    }
  }

  setLevel(level) {
    this._view.setLevel(level)
  }

  resetLevels() {
    this._view.resetLevels()
  }

  destroy() {
    this._clearTimer()
    this._view.destroy()
  }

  _clearTimer() {
    if (this._timer) {
      clearTimeout(this._timer)
      this._timer = null
    }
  }
}
