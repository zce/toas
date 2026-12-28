import { describe, expect, test } from "bun:test";
import { providers } from "../../core/providers/registry.js";
import {
  DEFAULT_REFINE_INSTRUCTIONS,
  REFINE_PROVIDER_ID,
  inspectProcessing,
  normalizeProcessingConfig,
  primaryReady,
  providerIdsFor,
  refineProviderIdFor,
  selectTranscriptionProvider,
  snapshotProcessingConfig,
  toCoreConfig,
} from "../src/config.js";

describe("config normalization and projection", () => {
  test("lists providers by role from manifest support", () => {
    expect(providerIdsFor(providers, "audio")).toEqual(["qwen", "doubao", "mimo"]);
    expect(providerIdsFor(providers, "text", true)).toEqual(["openai-compatible"]);
    expect(refineProviderIdFor(providers)).toBe("openai-compatible");
    expect(REFINE_PROVIDER_ID).toBe("openai-compatible");
  });

  test("normalizes defaults and stored values without a selection shadow cache", () => {
    const defaults = normalizeProcessingConfig({}, providers);
    expect(defaults).toEqual({
      transcription: {
        provider: "qwen",
        providers: { qwen: { model: "qwen-audio-3.1-asr-flash" } },
      },
      refine: {
        enabled: false,
        baseUrl: "",
        model: "",
        reasoningEffort: "default",
        instructions: DEFAULT_REFINE_INSTRUCTIONS,
        onError: "fallback",
      },
    });
    expect(defaults).not.toHaveProperty("selectionValues");

    const instructions = "  Keep this terse.\nPreserve my formatting.  ";
    const stored = normalizeProcessingConfig(
      {
        transcription: {
          provider: "missing",
          providers: {
            qwen: { model: "custom-qwen", endpoint: "https://qwen.test/asr" },
            mimo: { language: "zh" },
          },
        },
        refine: {
          enabled: true,
          baseUrl: " https://refine.test/v1 ",
          model: "custom-refine",
          reasoningEffort: "none",
          instructions,
          onError: "abort",
        },
      },
      providers
    );
    expect(stored.transcription.provider).toBe("qwen");
    expect(stored.transcription.providers.qwen).toEqual({
      model: "custom-qwen",
      endpoint: "https://qwen.test/asr",
    });
    expect(stored.transcription.providers.mimo).toEqual({ language: "zh" });
    expect(stored.refine).toEqual({
      enabled: true,
      baseUrl: " https://refine.test/v1 ",
      model: "custom-refine",
      reasoningEffort: "none",
      instructions,
      onError: "abort",
    });
  });

  test("preserves own __proto__ provider entries without prototype pollution", () => {
    const stored = JSON.parse(
      '{"transcription":{"provider":"qwen","providers":{"qwen":{"model":"m"},"__proto__":{"polluted":true}}}}'
    );
    const normalized = normalizeProcessingConfig(stored, providers);
    expect(Object.prototype.hasOwnProperty.call(normalized.transcription.providers, "__proto__")).toBe(true);
    expect(normalized.transcription.providers.polluted).toBeUndefined();
  });

  test("falls back cleanly for malformed stored data", () => {
    expect(normalizeProcessingConfig(null, providers).transcription.provider).toBe("qwen");
    const config = normalizeProcessingConfig(
      {
        transcription: { provider: "missing", providers: [] },
        refine: { enabled: "yes", baseUrl: 4, reasoningEffort: "off", onError: "abort" },
      },
      providers
    );
    expect(config.transcription.provider).toBe("qwen");
    expect(config.transcription.providers.qwen.model).toBe("qwen-audio-3.1-asr-flash");
    expect(config.refine.enabled).toBe(true);
    expect(config.refine.baseUrl).toBe("");
    expect(config.refine.reasoningEffort).toBe("default");
    expect(config.refine.onError).toBe("abort");
  });

  test("switches transcription provider while preserving per-provider entries", () => {
    const config = normalizeProcessingConfig({}, providers);
    config.transcription.providers.qwen.model = "qwen-custom";
    config.transcription.providers.qwen.endpoint = "https://qwen.test/gen";
    selectTranscriptionProvider(config, "mimo", providers);
    expect(config.transcription.provider).toBe("mimo");
    expect(config.transcription.providers.mimo).toEqual({
      model: "mimo-v2.5-asr",
      language: "auto",
    });
    config.transcription.providers.mimo.language = "zh";
    selectTranscriptionProvider(config, "qwen", providers);
    expect(config.transcription.providers.qwen.model).toBe("qwen-custom");
    expect(config.transcription.providers.qwen.endpoint).toBe("https://qwen.test/gen");
    selectTranscriptionProvider(config, "mimo", providers);
    expect(config.transcription.providers.mimo.language).toBe("zh");
    expect(selectTranscriptionProvider(config, "missing", providers)).toBeNull();
    expect(config.transcription.provider).toBe("mimo");
  });

  test("projects persisted config onto the Core execution contract", () => {
    const config = normalizeProcessingConfig(
      {
        transcription: {
          provider: "mimo",
          providers: {
            qwen: { model: "fun-asr-flash", endpoint: "https://custom.qwen.test/asr" },
            mimo: {
              model: "mimo-v2.5-asr",
              language: "zh",
              endpoint: "https://custom.mimo.test/v1",
            },
          },
        },
        refine: {
          enabled: true,
          baseUrl: "https://ollama.com/v1",
          model: "gemma4",
          reasoningEffort: "none",
          instructions: "Tidy.",
          onError: "abort",
        },
      },
      providers
    );
    const core = toCoreConfig(config, providers);
    expect(core).toEqual({
      providers: {
        mimo: { endpoint: "https://custom.mimo.test/v1" },
        "openai-compatible": { baseUrl: "https://ollama.com/v1" },
      },
      primary: { provider: "mimo", values: { model: "mimo-v2.5-asr", language: "zh" } },
      refine: {
        enabled: true,
        provider: "openai-compatible",
        values: { model: "gemma4", reasoningEffort: "none" },
        instructions: "Tidy.",
        onError: "abort",
      },
    });
    expect(snapshotProcessingConfig(config, providers)).toEqual(core);
  });

  test("drops blank URL overrides without mutating stored config", () => {
    const stored = {
      transcription: {
        provider: "qwen",
        providers: {
          qwen: { endpoint: "   " },
          doubao: { endpoint: "https://custom.test/asr" },
        },
      },
    };
    const core = snapshotProcessingConfig(stored, providers);
    expect(core.providers.qwen).toEqual({});
    expect(core.primary.values).toEqual({ model: "qwen-audio-3.1-asr-flash" });
    expect(stored.transcription.providers.qwen.endpoint).toBe("   ");

    const custom = snapshotProcessingConfig(
      {
        transcription: {
          provider: "qwen",
          providers: { qwen: { endpoint: "https://custom.test/gen" } },
        },
      },
      providers
    );
    expect(custom.providers.qwen.endpoint).toBe("https://custom.test/gen");
  });

  test("checks readiness and inspects capabilities against secrets", () => {
    const snapshot = snapshotProcessingConfig({}, providers);
    expect(primaryReady(snapshot, providers, {})).toBe(false);
    expect(primaryReady(snapshot, providers, { "providers/qwen/key": "sk-test" })).toBe(true);

    const insecure = snapshotProcessingConfig(
      {
        transcription: {
          provider: "qwen",
          providers: { qwen: { endpoint: "http://insecure.test" } },
        },
      },
      providers
    );
    expect(primaryReady(insecure, providers, { "providers/qwen/key": "sk-test" })).toBe(false);

    const mimo = snapshotProcessingConfig(
      { transcription: { provider: "mimo", providers: { mimo: { model: "" } } } },
      providers
    );
    expect(primaryReady(mimo, providers, { "providers/mimo/key": "sk-test" })).toBe(false);
    mimo.primary.values.model = "mimo-v2.5-asr";
    expect(primaryReady(mimo, providers, { "providers/mimo/key": "sk-test" })).toBe(true);

    const refineConfig = snapshotProcessingConfig({ refine: { enabled: true } }, providers);
    const inspection = inspectProcessing(refineConfig, providers, {});
    expect(inspection.primary.issues.length).toBeGreaterThan(0);
    expect(inspection.refine.issues.length).toBeGreaterThan(0);
    expect(inspection.primary.capabilities.context).toBe(true);
    expect(inspection.primary.capabilities.contextMaxChars).toBe(2000);
    expect(inspection.refine.capabilities.context).toBe(true);

    const noContext = inspectProcessing(
      snapshotProcessingConfig({ transcription: { provider: "mimo" } }, providers),
      providers,
      { "providers/mimo/key": "sk-test" }
    );
    expect(noContext.primary.capabilities.context).toBe(false);
  });

  test("projects custom manifest providers without hardcoding provider ids", () => {
    const fakeAudio = {
      manifest: {
        fields: [
          { key: "endpoint", type: "url", label: "Endpoint", default: "https://audio.test" },
          { key: "token", type: "secret", label: "API key", required: true },
        ],
        selectionFields: [{ key: "model", type: "string", label: "Model", required: true }],
        support: { inputs: ["audio"], instructions: false },
        defaults: { audio: { model: "audio-default" } },
      },
      supports(input, { instructions = false } = {}) {
        return input === "audio" && !instructions;
      },
    };
    const registry = new Map([["custom-asr", fakeAudio]]);
    const config = normalizeProcessingConfig(
      {
        transcription: {
          provider: "custom-asr",
          providers: {
            "custom-asr": {
              model: "audio-custom",
              endpoint: "https://custom.audio",
              token: "must-not-leak",
            },
          },
        },
        refine: { enabled: true, baseUrl: "https://refine.test/v1", model: "text-model" },
      },
      registry
    );
    const core = toCoreConfig(config, registry);
    expect(core.providers["custom-asr"]).toEqual({ endpoint: "https://custom.audio" });
    expect(core.primary).toEqual({
      provider: "custom-asr",
      values: { model: "audio-custom" },
    });
    expect(core.refine.provider).toBe("openai-compatible");
    expect(core.refine.values).toEqual({ model: "text-model", reasoningEffort: "default" });
  });
});
