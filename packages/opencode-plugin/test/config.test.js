import { describe, expect, test } from "bun:test";
import {
  DEFAULT_REFINE_INSTRUCTIONS,
  inspectProcessing,
  normalizeProcessingConfig,
  primaryReady,
  providerIdsFor,
  snapshotProcessingConfig,
  switchProcessingProvider,
} from "../src/config.js";
import { providers } from "../../core/providers/registry.js";

describe("config normalization", () => {
  test("lists providers by role", () => {
    expect(providerIdsFor(providers, "audio")).toEqual(["qwen", "doubao", "mimo"]);
    expect(providerIdsFor(providers, "text", true)).toEqual([
      "mimo",
      "openai",
      "openai-compatible",
    ]);
  });

  test("uses provider defaults and product defaults", () => {
    const config = normalizeProcessingConfig({}, providers);
    expect(config.primary.provider).toBe("qwen");
    expect(config.primary.values).toEqual({ model: "qwen-audio-3.1-asr-flash" });
    expect(config.refine.enabled).toBe(false);
    expect(config.refine.provider).toBe("mimo");
    expect(config.refine.values).toEqual({
      model: "mimo-v2.6-flash",
      thinking: "off",
    });
    expect(config.refine.instructions).toBe(DEFAULT_REFINE_INSTRUCTIONS);
    expect(config.refine.onError).toBe("fallback");
  });

  test("merges stored values and falls back for invalid providers", () => {
    const config = normalizeProcessingConfig(
      {
        providers: { openai: { endpoint: "https://example.test/v1" } },
        selectionValues: {
          primary: { qwen: { model: "remembered-model" } },
          refine: { openai: { model: "remembered-refine" } },
        },
        primary: { provider: "missing", values: { model: "ignored" } },
        refine: {
          enabled: true,
          provider: "openai",
          values: { model: "stored-refine" },
          instructions: "custom instructions",
          onError: "abort",
        },
      },
      providers
    );
    expect(config.primary.provider).toBe("qwen");
    expect(config.primary.values.model).toBe("remembered-model");
    expect(config.refine.enabled).toBe(true);
    expect(config.refine.provider).toBe("openai");
    expect(config.refine.values).toEqual({
      model: "stored-refine",
      thinking: "off",
    });
    expect(config.refine.instructions).toBe("custom instructions");
    expect(config.refine.onError).toBe("abort");
    expect(config.providers.openai.endpoint).toBe("https://example.test/v1");
  });

  test("remembers per-provider selection values when switching", () => {
    const config = normalizeProcessingConfig({}, providers);
    config.primary.values.model = "qwen-model";
    switchProcessingProvider(config, "primary", "mimo", providers);
    expect(config.primary.provider).toBe("mimo");
    expect(config.primary.values).toEqual({
      model: "mimo-v2.5-asr",
      language: "auto",
    });
    config.primary.values.model = "mimo-custom";
    switchProcessingProvider(config, "primary", "qwen", providers);
    expect(config.primary.values.model).toBe("qwen-model");
    switchProcessingProvider(config, "primary", "mimo", providers);
    expect(config.primary.values).toEqual({
      model: "mimo-custom",
      language: "auto",
    });
  });

  test("snapshot removes blank URLs without mutating stored config", () => {
    const stored = {
      providers: {
        qwen: { endpoint: "   " },
        doubao: { endpoint: "https://custom.test/asr" },
      },
    };
    const config = normalizeProcessingConfig(stored, providers);
    const snapshot = snapshotProcessingConfig(config, providers);
    expect(snapshot.providers.qwen.endpoint).toBeUndefined();
    expect(snapshot.providers.doubao.endpoint).toBe("https://custom.test/asr");
    expect(config.providers.qwen.endpoint).toBe("   ");
  });

  test("checks primary readiness against secrets and validation rules", () => {
    const snapshot = snapshotProcessingConfig(
      normalizeProcessingConfig({}, providers),
      providers
    );
    expect(primaryReady(snapshot, providers, {})).toBe(false);
    expect(primaryReady(snapshot, providers, { "providers/qwen/key": "sk-test" })).toBe(true);

    snapshot.providers.qwen = { endpoint: "http://insecure.test" };
    expect(primaryReady(snapshot, providers, { "providers/qwen/key": "sk-test" })).toBe(false);

    const mimo = snapshotProcessingConfig(
      normalizeProcessingConfig({ primary: { provider: "mimo" } }, providers),
      providers
    );
    expect(primaryReady(mimo, providers, { "providers/mimo/key": "sk-test" })).toBe(true);
    mimo.primary.values.model = "";
    expect(primaryReady(mimo, providers, { "providers/mimo/key": "sk-test" })).toBe(false);
  });

  test("inspects both roles for settings guidance", () => {
    const snapshot = snapshotProcessingConfig(
      normalizeProcessingConfig({ refine: { enabled: true, provider: "openai" } }, providers),
      providers
    );
    const inspection = inspectProcessing(snapshot, providers, {});
    expect(inspection.primary.issues.length).toBeGreaterThan(0);
    expect(inspection.refine.issues.length).toBeGreaterThan(0);
    expect(inspection.primary.capabilities.context).toBe(true);
    expect(inspection.refine.capabilities.context).toBe(true);
  });
});