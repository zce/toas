// Soup HTTP transport for the GNOME Host. Owns actual I/O, cancellation,
// timeout, DNS/TLS/proxy via Soup defaults, and byte-safe reads. Never knows
// anything about Provider payloads.

import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
import Soup from 'gi://Soup?version=3.0'

// Minimal cancellation signal for processing attempts.
//
// GJS does not provide AbortController/AbortSignal, so the Host carries its
// own signal with the tiny surface the Core and HttpTransport rely on:
// `aborted`, `abort()`, addEventListener/removeEventListener('abort').
// The composition root creates one per attempt; cancelling or destroying the
// orchestrator aborts it.

export class AttemptSignal {
  constructor() {
    this._aborted = false
    this._listeners = []
  }

  get aborted() {
    return this._aborted
  }

  abort() {
    if (this._aborted) {
      return
    }
    this._aborted = true
    for (const listener of this._listeners.splice(0)) {
      listener()
    }
  }

  // A listener registered on an already-aborted signal fires immediately.
  addEventListener(_type, listener) {
    if (this._aborted) {
      listener()
      return
    }
    this._listeners.push(listener)
  }

  removeEventListener(_type, listener) {
    const index = this._listeners.indexOf(listener)
    if (index >= 0) {
      this._listeners.splice(index, 1)
    }
  }
}

// Whole-response API, matching the verified production client: promisified
// Soup covers send and complete body read, including on HTTP error statuses.
Gio._promisify(Soup.Session.prototype, 'send_and_read_async', 'send_and_read_finish')

const PRECONNECT_COOLDOWN_US = 15_000_000

export class SoupHttpTransport {
  constructor({ timeoutMs = 120000 } = {}) {
    this._soupSession = null
    this._destroyed = false
    this._timeoutMs = timeoutMs
    this._preconnectedAt = new Map()
  }

  // Lazily allocates Soup.Session on first network activity so extension
  // enable()/unlock pays zero TLS, proxy, or resolver initialization cost.
  get _session() {
    if (this._destroyed) return null
    this._soupSession ??= new Soup.Session()
    return this._soupSession
  }

  set _session(value) {
    this._soupSession = value
  }

  // Asynchronously warms DNS + TCP + TLS while the user is speaking so the
  // subsequent upload reuses a live pooled connection.
  preconnect(url) {
    if (this._destroyed || typeof url !== 'string') return
    if (!url.startsWith('https://') && !url.startsWith('http://')) return
    const session = this._session
    if (!session?.preconnect_async) return

    const origin = extractOrigin(url)
    const now = GLib.get_monotonic_time()
    const last = this._preconnectedAt.get(origin)
    if (last != null && now - last < PRECONNECT_COOLDOWN_US) return
    this._preconnectedAt.set(origin, now)

    const message = Soup.Message.new('HEAD', url)
    if (!message) return
    session.preconnect_async(message, GLib.PRIORITY_LOW, null, (sess, result) => {
      try {
        sess.preconnect_finish(result)
      } catch {
        // Preconnect is purely opportunistic; real send() handles errors.
        this._preconnectedAt.delete(origin)
      }
    })
  }

  /**
   * Sends a portable HTTP request and returns a portable response.
   *
   * @param {{method: string, url: string, headers: Object, body: Uint8Array}} request
   * @param {AbortSignal} signal
   * @param {number} timeoutMs
   * @returns {Promise<{status: number, headers: Object, body: Uint8Array}>}
   */
  async send(request, signal, timeoutMs = this._timeoutMs) {
    const message = Soup.Message.new(request.method, request.url)
    if (!message) {
      throw transportError('network', `Invalid request URL: ${request.url}`)
    }

    const requestHeaders = message.get_request_headers()
    for (const [key, value] of Object.entries(request.headers || {})) {
      requestHeaders.append(key, String(value))
    }

    if (request.body) {
      // Content-Type is a request property, not transport policy.
      const contentType = request.headers?.['Content-Type'] ?? null
      message.set_request_body_from_bytes(contentType, GLib.Bytes.new(request.body))
    }

    const cancellable = new Gio.Cancellable()
    let timedOut = false
    let timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
      timeoutId = 0
      timedOut = true
      cancellable.cancel()
      return GLib.SOURCE_REMOVE
    })

    const onAbort = () => cancellable.cancel()
    signal?.addEventListener?.('abort', onAbort)

    try {
      const bytes = await this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable)

      if (signal?.aborted) {
        throw transportError('cancelled', 'Request was cancelled')
      }
      if (timedOut) {
        throw transportError('timeout', 'Request timed out')
      }

      const headers = {}
      message.get_response_headers().foreach((name, value) => {
        headers[String(name).toLowerCase()] = String(value)
      })

      return {
        status: message.get_status(),
        headers,
        body: bytes.get_data() ?? new Uint8Array(0)
      }
    } catch (err) {
      if (signal?.aborted) {
        throw transportError('cancelled', 'Request was cancelled')
      }
      if (timedOut) {
        throw transportError('timeout', 'Request timed out')
      }
      if (err?.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.TIMED_OUT)) {
        throw transportError('timeout', 'Request timed out')
      }
      if (err.category) {
        throw err
      }
      throw transportError('network', safeTransportMessage(err))
    } finally {
      if (timeoutId) {
        GLib.source_remove(timeoutId)
      }
      signal?.removeEventListener?.('abort', onAbort)
    }
  }

  destroy() {
    this._destroyed = true
    this._soupSession?.abort()
    this._soupSession = null
    this._preconnectedAt.clear()
  }
}

function extractOrigin(url) {
  const schemeEnd = url.indexOf('://')
  if (schemeEnd < 0) return url
  const pathStart = url.indexOf('/', schemeEnd + 3)
  return pathStart < 0 ? url : url.slice(0, pathStart)
}

function transportError(category, message) {
  const err = new Error(message)
  err.category = category
  return err
}

// GIO error messages can carry provider URLs; bound them and strip stack-like
// noise. The category is what matters to callers.
function safeTransportMessage(err) {
  const message = String(err?.message ?? err)
  return message.length > 200 ? `${message.slice(0, 200)}…` : message
}
