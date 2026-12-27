// OpenCode Secrets keys may only contain [A-Za-z0-9._-] and cannot include
// slashes, while Core addresses secrets as providers/<id>/<field>. Encode each
// component reversibly into a keychain-safe name and keep Core keys in memory.

import { secretKey as coreSecretKey } from "../../core/process.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function encodeStorageComponent(value) {
  const bytes = encoder.encode(String(value ?? ""));
  let encoded = "";
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    if (
      (byte >= 48 && byte <= 57) ||
      (byte >= 65 && byte <= 90) ||
      (byte >= 97 && byte <= 122) ||
      char === "-"
    ) {
      encoded += char;
    } else {
      encoded += "_" + byte.toString(16).padStart(2, "0");
    }
  }
  return encoded;
}

export function decodeStorageComponent(value) {
  const text = String(value ?? "");
  const bytes = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "_") {
      const hex = text.slice(index + 1, index + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
        throw new Error("Invalid encoded secret component");
      }
      bytes.push(parseInt(hex, 16));
      index += 2;
    } else {
      const code = text.charCodeAt(index);
      if (code > 0x7f) {
        throw new Error("Invalid unescaped character in secret component");
      }
      bytes.push(code);
    }
  }
  return decoder.decode(new Uint8Array(bytes));
}

export function secretStorageKey(providerId, fieldKey) {
  const provider = encodeStorageComponent(providerId);
  const field = encodeStorageComponent(fieldKey);
  if (!provider || !field) {
    throw new Error("Secret provider and field keys must be non-empty");
  }
  const key = "providers." + provider + "." + field;
  if (!KEY_PATTERN.test(key) || key.startsWith("-") || key.includes("..")) {
    throw new Error("Encoded secret storage key is invalid");
  }
  return key;
}

export function parseSecretStorageKey(key) {
  const match = /^providers\.([^.]+)\.([^.]+)$/.exec(String(key ?? ""));
  if (!match) {
    throw new Error("Not a Toas secret storage key");
  }
  return {
    providerId: decodeStorageComponent(match[1]),
    fieldKey: decodeStorageComponent(match[2]),
  };
}

export function secretFieldsFor(providerRegistry) {
  const fields = [];
  for (const [providerId, provider] of providerRegistry) {
    for (const field of provider.manifest?.fields || []) {
      if (field.type !== "secret") {
        continue;
      }
      fields.push({
        providerId,
        provider,
        fieldKey: field.key,
        field,
        coreKey: coreSecretKey(providerId, field.key),
        storageKey: secretStorageKey(providerId, field.key),
      });
    }
  }
  return fields;
}

export class SecretStore {
  constructor({ secrets, providers, onError = null }) {
    this._secrets = secrets;
    this._fields = secretFieldsFor(providers);
    this._cache = new Map();
    this._versions = new Map();
    this._loadPromise = null;
    this._loaded = false;
    this._onError = onError;
  }

  isLoaded() {
    return this._loaded;
  }

  _version(coreKey) {
    return this._versions.get(coreKey) ?? 0;
  }

  _bumpVersion(coreKey) {
    const next = this._version(coreKey) + 1;
    this._versions.set(coreKey, next);
    return next;
  }

  ensureLoaded() {
    if (!this._loadPromise) {
      this._loadPromise = this._load();
    }
    return this._loadPromise;
  }

  async _load() {
    try {
      if (!this._isAvailable()) {
        return;
      }
      await Promise.all(
        this._fields.map(async ({ coreKey, storageKey }) => {
          if (typeof this._secrets.GetAsync !== "function") {
            return;
          }
          const version = this._version(coreKey);
          try {
            const value = await this._secrets.GetAsync(storageKey);
            if (this._version(coreKey) !== version) {
              return;
            }
            if (typeof value === "string" && value.trim()) {
              this._cache.set(coreKey, value.trim());
            }
          } catch (error) {
            this._onError?.(error, { storageKey });
          }
        })
      );
    } finally {
      this._loaded = true;
    }
  }

  snapshot() {
    const result = {};
    for (const [key, value] of this._cache) {
      const trimmed = String(value ?? "").trim();
      if (trimmed) {
        result[key] = trimmed;
      }
    }
    return result;
  }

  value(providerId, fieldKey) {
    return this._cache.get(coreSecretKey(providerId, fieldKey)) ?? "";
  }

  has(providerId, fieldKey) {
    return Boolean(this.value(providerId, fieldKey));
  }

  fields() {
    return this._fields;
  }

  async set(providerId, fieldKey, rawValue) {
    const value = String(rawValue ?? "").trim();
    const coreKey = coreSecretKey(providerId, fieldKey);
    const storageKey = secretStorageKey(providerId, fieldKey);

    if (!this._isAvailable()) {
      return false;
    }

    const version = this._bumpVersion(coreKey);
    if (!value) {
      const hadValue = this._cache.has(coreKey);
      if (typeof this._secrets.DeleteAsync !== "function") {
        return !hadValue;
      }
      try {
        const deleted = await this._secrets.DeleteAsync(storageKey);
        if (deleted !== false) {
          if (this._version(coreKey) === version) {
            this._cache.delete(coreKey);
          }
          return true;
        }
      } catch (error) {
        this._onError?.(error, { storageKey });
        return false;
      }

      // OpenCode reports false when a key is already absent; confirm absence
      // before reporting failure so another window's deletion stays idempotent.
      if (typeof this._secrets.GetAsync !== "function") {
        return false;
      }
      try {
        const current = await this._secrets.GetAsync(storageKey);
        if (current == null || (typeof current === "string" && !current.trim())) {
          if (this._version(coreKey) === version) {
            this._cache.delete(coreKey);
          }
          return true;
        }
        return false;
      } catch (error) {
        this._onError?.(error, { storageKey });
        return false;
      }
    }

    if (typeof this._secrets.SetAsync !== "function") {
      return false;
    }
    try {
      const saved = await this._secrets.SetAsync(storageKey, value);
      if (saved === false) {
        return false;
      }
      if (this._version(coreKey) === version) {
        this._cache.set(coreKey, value);
      }
      return true;
    } catch (error) {
      this._onError?.(error, { storageKey });
      return false;
    }
  }

  delete(providerId, fieldKey) {
    return this.set(providerId, fieldKey, "");
  }

  _isAvailable() {
    if (!this._secrets) {
      return false;
    }
    if (typeof this._secrets.Available === "function") {
      try {
        return this._secrets.Available() === true;
      } catch {
        return false;
      }
    }
    return true;
  }
}
