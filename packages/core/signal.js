// Minimal cancellation signal matching the surface Core and transports rely
// on: aborted, addEventListener/removeEventListener('abort').
export class AttemptSignal {
  constructor() {
    this._aborted = false
    this._listeners = []
  }

  get aborted() {
    return this._aborted
  }

  abort() {
    if (this._aborted) return
    this._aborted = true
    for (const listener of this._listeners.splice(0)) {
      try {
        listener()
      } catch {
        // One failing listener must not prevent the rest from hearing the abort.
      }
    }
  }

  addEventListener(_type, listener) {
    if (typeof listener !== 'function') return
    if (this._aborted) {
      try {
        listener()
      } catch {
        // Late listeners follow the same isolation as abort-time listeners.
      }
      return
    }
    this._listeners.push(listener)
  }

  removeEventListener(_type, listener) {
    const index = this._listeners.indexOf(listener)
    if (index >= 0) this._listeners.splice(index, 1)
  }
}
