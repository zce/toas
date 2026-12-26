// Minimal cancellation signal matching the surface Core and the transport
// rely on: aborted, addEventListener/removeEventListener('abort').
export class AttemptSignal {
  constructor() {
    this._aborted = false;
    this._listeners = [];
  }

  get aborted() {
    return this._aborted;
  }

  abort() {
    if (this._aborted) {
      return;
    }
    this._aborted = true;
    for (const listener of this._listeners.splice(0)) {
      try {
        listener();
      } catch {
        // One failing listener must not prevent the rest from hearing the abort.
      }
    }
  }

  addEventListener(_type, listener) {
    if (this._aborted) {
      listener();
      return;
    }
    if (typeof listener === "function") {
      this._listeners.push(listener);
    }
  }

  removeEventListener(_type, listener) {
    const index = this._listeners.indexOf(listener);
    if (index >= 0) {
      this._listeners.splice(index, 1);
    }
  }
}
