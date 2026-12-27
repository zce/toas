// Adapts OpenCode's Http.FetchAsync service to Core's portable transport
// contract, including network/timeout/cancelled error categories.

export const DEFAULT_TIMEOUT_MS = 120000;
export const MIN_TIMEOUT_SECONDS = 0.1;
export const MAX_TIMEOUT_SECONDS = 3600;

export function timeoutSecondsFromMs(timeoutMs, fallbackMs = DEFAULT_TIMEOUT_MS) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : fallbackMs;
  const seconds = ms / 1000;
  return Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, seconds));
}

export function transportError(category, message) {
  const error = new Error(message);
  error.category = category;
  return error;
}

export function createPluginTransport({
  http,
  setTimeoutFn,
  clearTimeoutFn,
} = {}) {
  if (!http || typeof http.FetchAsync !== "function") {
    throw new Error("Http service is missing");
  }
  // Psychoscript has no JS global object; use the host's global timer
  // functions directly so the plugin works inside the OpenCode VM.
  const schedule =
    typeof setTimeoutFn === "function"
      ? setTimeoutFn
      : (callback, delay) => setTimeout(callback, delay);
  const cancel =
    typeof clearTimeoutFn === "function"
      ? clearTimeoutFn
      : (handle) => clearTimeout(handle);

  return {
    async send(request, signal, timeoutMs = DEFAULT_TIMEOUT_MS) {
      if (signal?.aborted) {
        throw transportError("cancelled", "Request was cancelled");
      }

      const seconds = timeoutSecondsFromMs(timeoutMs);
      const waitMs = Math.max(1, Math.round(seconds * 1000));
      const fetchPromise = Promise.resolve().then(() =>
        http.FetchAsync({
          url: request.url,
          method: request.method || "GET",
          headers: { ...(request.headers || {}) },
          ...(request.body != null ? { bytes: normalizeRequestBody(request.body) } : {}),
          responseType: "bytes",
          timeout: seconds,
        })
      );

      let result;
      try {
        result = await raceWithCancellation(fetchPromise, signal, waitMs, schedule, cancel);
      } catch (error) {
        if (signal?.aborted) {
          throw transportError("cancelled", "Request was cancelled");
        }
        if (error?.category) {
          throw error;
        }
        const message = safeMessage(error);
        if (looksLikeTimeout(message)) {
          throw transportError("timeout", "Request timed out");
        }
        throw transportError("network", message || "Network request failed");
      }

      if (signal?.aborted) {
        throw transportError("cancelled", "Request was cancelled");
      }
      if (!result || typeof result !== "object") {
        throw transportError("network", "Network request failed");
      }
      if (result.error || result.status === 0) {
        const message = safeMessage(result.error || "Network request failed");
        if (looksLikeTimeout(message)) {
          throw transportError("timeout", "Request timed out");
        }
        throw transportError("network", message);
      }

      return {
        status: Number(result.status) || 0,
        headers: normalizeResponseHeaders(result.headers),
        body: responseBodyBytes(result),
      };
    },
  };
}

function raceWithCancellation(promise, signal, waitMs, setTimeoutFn, clearTimeoutFn) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let onAbort = null;

    const cleanup = () => {
      if (timer != null) {
        clearTimeoutFn(timer);
        timer = null;
      }
      if (onAbort && typeof signal?.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      onAbort = null;
    };

    const settle = (callback, value) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      callback(value);
    };

    if (typeof signal?.addEventListener === "function") {
      onAbort = () => settle(reject, transportError("cancelled", "Request was cancelled"));
      signal.addEventListener("abort", onAbort);
    }
    if (!settled) {
      timer = setTimeoutFn(() => {
        settle(reject, transportError("timeout", "Request timed out"));
      }, waitMs);
    }

    promise.then(
      (value) => settle(resolve, value),
      (error) => {
        if (signal?.aborted) {
          settle(reject, transportError("cancelled", "Request was cancelled"));
          return;
        }
        const message = safeMessage(error);
        if (looksLikeTimeout(message)) {
          settle(reject, transportError("timeout", "Request timed out"));
          return;
        }
        settle(reject, transportError("network", message || "Network request failed"));
      }
    );
  });
}

function normalizeRequestBody(body) {
  if (body instanceof Uint8Array) {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof body === "string") {
    return new TextEncoder().encode(body);
  }
  throw new TypeError("Request body must be bytes");
}

function normalizeResponseHeaders(headers) {
  const result = {};
  if (!headers || typeof headers !== "object") {
    return result;
  }
  for (const [key, value] of Object.entries(headers)) {
    result[String(key).toLowerCase()] = String(value ?? "");
  }
  return result;
}

function responseBodyBytes(response) {
  if (response.bytes instanceof Uint8Array) {
    return response.bytes;
  }
  if (response.bytes instanceof ArrayBuffer) {
    return new Uint8Array(response.bytes);
  }
  if (typeof response.text === "string" && response.text.length > 0) {
    return new TextEncoder().encode(response.text);
  }
  return new Uint8Array(0);
}

function looksLikeTimeout(message) {
  return /\btime(?:d)?\s*out\b|\btimeout\b/i.test(String(message ?? ""));
}

function safeMessage(error) {
  const message = String(error?.message ?? error ?? "");
  return message.length > 200 ? message.slice(0, 200) + "…" : message;
}
