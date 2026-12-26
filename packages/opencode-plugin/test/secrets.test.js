import { describe, expect, test } from "bun:test";
import { providers } from "../../core/providers/registry.js";
import {
  SecretStore,
  decodeStorageComponent,
  encodeStorageComponent,
  parseSecretStorageKey,
  secretFieldsFor,
  secretStorageKey,
} from "../src/secrets.js";

function createFakeSecrets({ available = true, initial = {} } = {}) {
  const map = new Map(Object.entries(initial));
  const calls = [];
  return {
    calls,
    map,
    Available: () => available,
    GetAsync: async (key) => {
      calls.push(["get", key]);
      return map.has(key) ? map.get(key) : null;
    },
    SetAsync: async (key, value) => {
      calls.push(["set", key, value]);
      map.set(key, value);
      return true;
    },
    DeleteAsync: async (key) => {
      calls.push(["delete", key]);
      return map.delete(key);
    },
  };
}

describe("secret key mapping", () => {
  test("produces keychain-safe reversible keys", () => {
    const samples = [
      ["qwen", "key"],
      ["openai-compatible", "key"],
      ["provider_with_underscore", "api.key"],
      ["provider", "a/b"],
      ["provider", "_leading"],
      ["provider", "unicode-密钥"],
    ];
    const seen = new Set();
    for (const [providerId, fieldKey] of samples) {
      const storageKey = secretStorageKey(providerId, fieldKey);
      expect(storageKey).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
      expect(storageKey.startsWith("-")).toBe(false);
      expect(storageKey.includes("/")).toBe(false);
      expect(seen.has(storageKey)).toBe(false);
      seen.add(storageKey);
      const parsed = parseSecretStorageKey(storageKey);
      expect(parsed.providerId).toBe(providerId);
      expect(parsed.fieldKey).toBe(fieldKey);
      expect(decodeStorageComponent(encodeStorageComponent(fieldKey))).toBe(fieldKey);
    }
    expect(secretStorageKey("qwen", "key")).toBe("providers.qwen.key");
    expect(secretStorageKey("openai-compatible", "key")).toBe(
      "providers.openai-compatible.key"
    );
  });

  test("lists all Core secret fields", () => {
    const fields = secretFieldsFor(providers);
    expect(fields.length).toBe(4);
    expect(fields.map((field) => field.providerId).sort()).toEqual([
      "doubao",
      "mimo",
      "openai-compatible",
      "qwen",
    ]);
    for (const field of fields) {
      expect(field.coreKey).toBe("providers/" + field.providerId + "/" + field.fieldKey);
      expect(field.storageKey).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
    }
  });
});

describe("SecretStore", () => {
  test("loads secrets from encoded keys and snapshots Core keys", async () => {
    const fake = createFakeSecrets({
      initial: {
        "providers.qwen.key": "  sk-stored  ",
        "providers.openai-compatible.key": "sk-refine",
      },
    });
    const store = new SecretStore({ secrets: fake, providers });
    expect(store.isLoaded()).toBe(false);
    await store.ensureLoaded();
    expect(store.isLoaded()).toBe(true);
    const snapshot = store.snapshot();
    expect(snapshot["providers/qwen/key"]).toBe("sk-stored");
    expect(snapshot["providers/openai-compatible/key"]).toBe("sk-refine");
    expect(store.has("qwen", "key")).toBe(true);
    expect(store.has("doubao", "key")).toBe(false);
    expect(fake.calls.every(([method]) => method === "get")).toBe(true);
    expect(fake.calls.every(([, key]) => !key.includes("/"))).toBe(true);
  });

  test("sets and deletes keys without touching plaintext stores", async () => {
    const fake = createFakeSecrets();
    const store = new SecretStore({ secrets: fake, providers });
    await store.ensureLoaded();

    expect(await store.set("qwen", "key", "  sk-new  ")).toBe(true);
    expect(fake.map.get("providers.qwen.key")).toBe("sk-new");
    expect(store.snapshot()).toEqual({ "providers/qwen/key": "sk-new" });

    expect(await store.set("qwen", "key", "")).toBe(true);
    expect(fake.map.has("providers.qwen.key")).toBe(false);
    expect(store.snapshot()).toEqual({});

    const before = fake.calls.length;
    expect(await store.set("qwen", "key", "")).toBe(true);
    expect(fake.calls.length).toBe(before);
  });

  test("handles unavailable and failing keychains", async () => {
    const unavailable = createFakeSecrets({ available: false, initial: { "providers.qwen.key": "sk" } });
    const store = new SecretStore({ secrets: unavailable, providers });
    await store.ensureLoaded();
    expect(unavailable.calls.length).toBe(0);
    expect(store.snapshot()).toEqual({});
    expect(await store.set("qwen", "key", "sk")).toBe(false);

    const errors = [];
    const failing = {
      GetAsync: async () => {
        throw new Error("boom");
      },
      SetAsync: async () => false,
      DeleteAsync: async () => true,
    };
    const failingStore = new SecretStore({
      secrets: failing,
      providers,
      onError: (error, meta) => errors.push([error.message, meta.storageKey]),
    });
    await failingStore.ensureLoaded();
    expect(errors.length).toBeGreaterThan(0);
    expect(await failingStore.set("qwen", "key", "sk")).toBe(false);
    expect(failingStore.snapshot()).toEqual({});
  });
});