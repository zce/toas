export function makeWav({ sampleRate = 16000, channels = 1, frames = 8000, fill = 0 } = {}) {
  const dataBytes = frames * channels * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const writeAscii = (offset, value) => {
    for (let i = 0; i < value.length; i += 1) {
      bytes[offset + i] = value.charCodeAt(i);
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  if (fill) {
    bytes.fill(fill, 44);
  }
  return bytes;
}

export function jsonBytes(value) {
  return new TextEncoder().encode(JSON.stringify(value));
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function waitFor(predicate, timeoutMs = 500) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      let value = false;
      try {
        value = predicate();
      } catch {
        value = false;
      }
      if (value) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error("Timed out waiting for condition"));
        return;
      }
      setTimeout(check, 1);
    };
    check();
  });
}

export async function flushMicrotasks(count = 8) {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

export function createSignal() {
  const listeners = [];
  let version = 0;
  return {
    Connect(listener) {
      listeners.push(listener);
      return {
        Connected: true,
        Disconnect() {
          const index = listeners.indexOf(listener);
          if (index >= 0) {
            listeners.splice(index, 1);
          }
        },
      };
    },
    Fire(...args) {
      version += 1;
      for (const listener of [...listeners]) {
        listener(...args);
      }
    },
    Version() {
      return version;
    },
  };
}