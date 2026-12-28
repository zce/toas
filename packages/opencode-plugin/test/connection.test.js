import { describe, expect, test } from "bun:test";
import { providers } from "../../core/providers/registry.js";
import { normalizeProcessingConfig } from "../src/config.js";
import { CONNECTION_TEST_TIMEOUT_MS, testConnection } from "../src/connection.js";
import { AttemptSignal } from "../../core/signal.js";
import { deferred, jsonBytes } from "./helpers.js";

function createTransport(responder) {
  const calls = [];
  return {
    calls,
    async send(request, signal, timeoutMs) {
      const body = request.body ? JSON.parse(new TextDecoder().decode(request.body)) : null;
      calls.push({ request, body, signal, timeoutMs });
      return responder({ request, body });
    },
  };
}

function jsonResponse(value, status = 200) {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: jsonBytes(value),
  };
}

describe("connection test", () => {
  test("sends a decodable silent WAV to the primary processor only", async () => {
    const transport = createTransport(() =>
      jsonResponse({ output: { text: "ok" }, request_id: "req-1" })
    );
    const config = normalizeProcessingConfig({}, providers);
    await testConnection({
      config,
      providers,
      secrets: { "providers/qwen/key": "sk-test" },
      transport,
      role: "primary",
    });

    expect(transport.calls.length).toBe(1);
    const call = transport.calls[0];
    expect(call.timeoutMs).toBe(CONNECTION_TEST_TIMEOUT_MS);
    expect(call.request.url).toContain("qianwenaiapi");
    expect(call.body.model).toBe("qwen-audio-3.1-asr-flash");
    expect(call.body.parameters).toEqual({ format: "wav", sample_rate: "16000" });
    expect(call.body.input.messages.length).toBe(1);

    const content = call.body.input.messages[0].content[0];
    expect(content.type).toBe("input_audio");
    expect(content.input_audio.data.startsWith("data:audio/wav;base64,")).toBe(true);
    const wav = Buffer.from(content.input_audio.data.split(",")[1], "base64");
    expect(wav.length).toBe(8044);
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.subarray(8, 12).toString()).toBe("WAVE");
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(wav.subarray(44).every((byte) => byte === 0)).toBe(true);
  });

  test("treats no recognized speech as a reachable connection", async () => {
    const transport = createTransport(() => jsonResponse({ output: {} }));
    await testConnection({
      config: normalizeProcessingConfig({}, providers),
      providers,
      secrets: { "providers/qwen/key": "sk-test" },
      transport,
      role: "primary",
    });
    expect(transport.calls.length).toBe(1);
  });

  test("sends fixed text and Instructions to the refine processor only", async () => {
    const transport = createTransport(() =>
      jsonResponse({ choices: [{ message: { content: "OK" } }], model: "custom-model" })
    );
    const config = normalizeProcessingConfig(
      {
        refine: {
          enabled: true,
          baseUrl: "https://refine.test/v1",
          model: "custom-model",
          reasoningEffort: "none",
          instructions: "Tidy.",
        },
      },
      providers
    );
    await testConnection({
      config,
      providers,
      secrets: { "providers/openai-compatible/key": "sk-refine" },
      transport,
      role: "refine",
    });

    expect(transport.calls.length).toBe(1);
    const call = transport.calls[0];
    expect(call.timeoutMs).toBe(CONNECTION_TEST_TIMEOUT_MS);
    expect(call.request.url).toBe("https://refine.test/v1/chat/completions");
    expect(call.request.headers.Authorization).toBe("Bearer sk-refine");
    expect(call.body.model).toBe("custom-model");
    expect(call.body.reasoning_effort).toBe("none");
    expect(call.body.messages[1].content).toContain(
      "<instructions>\nTidy.\n</instructions>"
    );
    expect(call.body.messages[1].content).toContain(
      "<transcript>\nReply with OK.\n</transcript>"
    );
  });

  test("surfaces configuration issues instead of reporting fake success", async () => {
    const transport = createTransport(() => jsonResponse({}));
    await expect(
      testConnection({
        config: normalizeProcessingConfig({}, providers),
        providers,
        secrets: {},
        transport,
        role: "primary",
      })
    ).rejects.toMatchObject({ category: "configuration" });

    await expect(
      testConnection({
        config: normalizeProcessingConfig({ refine: { enabled: false } }, providers),
        providers,
        secrets: {},
        transport,
        role: "refine",
      })
    ).rejects.toMatchObject({ category: "configuration" });

    await expect(
      testConnection({
        config: normalizeProcessingConfig(
          { refine: { enabled: true, baseUrl: "https://refine.test/v1", model: "" } },
          providers
        ),
        providers,
        secrets: { "providers/openai-compatible/key": "sk-refine" },
        transport,
        role: "refine",
      })
    ).rejects.toMatchObject({ category: "configuration" });

    await expect(
      testConnection({
        config: normalizeProcessingConfig({}, providers),
        providers,
        secrets: { "providers/qwen/key": "sk-test" },
        transport,
        role: "unknown",
      })
    ).rejects.toMatchObject({ category: "configuration" });
    expect(transport.calls.length).toBe(0);
  });

  test("normalizes raw config and does not treat empty refine output as success", async () => {
    const primaryTransport = createTransport(() => jsonResponse({ output: { text: "ok" } }));
    await testConnection({
      config: {},
      providers,
      secrets: { "providers/qwen/key": "sk-test" },
      transport: primaryTransport,
      role: "primary",
    });
    expect(primaryTransport.calls.length).toBe(1);

    const refineTransport = createTransport(() =>
      jsonResponse({ choices: [{ message: { content: "" } }] })
    );
    await expect(
      testConnection({
        config: {
          refine: {
            enabled: true,
            baseUrl: "https://refine.test/v1",
            model: "custom-model",
          },
        },
        providers,
        secrets: { "providers/openai-compatible/key": "sk-refine" },
        transport: refineTransport,
        role: "refine",
      })
    ).rejects.toMatchObject({ category: "no-text" });
    expect(refineTransport.calls.length).toBe(1);
  });

  test("forwards cancellation to the in-flight transport request", async () => {
    const started = deferred();
    let observedSignal = null;
    const transport = {
      async send(request, signal) {
        observedSignal = signal;
        started.resolve();
        return await new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            const error = new Error("Request was cancelled");
            error.category = "cancelled";
            reject(error);
          });
        });
      },
    };
    const signal = new AttemptSignal();
    const pending = testConnection({
      config: {
        refine: {
          enabled: true,
          baseUrl: "https://refine.test/v1",
          model: "custom-model",
        },
      },
      providers,
      secrets: { "providers/openai-compatible/key": "sk-refine" },
      transport,
      role: "refine",
      signal,
    });
    await started.promise;
    signal.abort();
    await expect(pending).rejects.toMatchObject({ category: "cancelled" });
    expect(observedSignal.aborted).toBe(true);
  });
});
