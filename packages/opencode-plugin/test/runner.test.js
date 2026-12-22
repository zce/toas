import { describe, expect, test } from "bun:test";
import { providers } from "../../core/providers/registry.js";
import { normalizeProcessingConfig, snapshotProcessingConfig } from "../src/config.js";
import { createProcessorRunner } from "../src/runner.js";
import { AttemptSignal } from "../src/signal.js";
import { jsonBytes, makeWav } from "./helpers.js";

function createFakeTransport() {
  const calls = [];
  return {
    calls,
    async send(request, signal, timeoutMs) {
      calls.push({ request, signal, timeoutMs });
      const url = request.url;
      const body = JSON.parse(new TextDecoder().decode(request.body));
      if (url.includes("qianwenaiapi")) {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: jsonBytes({ output: { text: "raw transcript" }, request_id: "req-1" }),
        };
      }
      if (url.includes("api.openai.com")) {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: jsonBytes({
            model: body.model,
            choices: [{ message: { content: "refined text" } }],
          }),
        };
      }
      return {
        status: 500,
        headers: {},
        body: jsonBytes({ error: { message: "unexpected url" } }),
      };
    },
  };
}

describe("Core runner integration", () => {
  test("runs primary transcription with shared Core and plugin audio input", async () => {
    const transport = createFakeTransport();
    const runner = createProcessorRunner({ providers, transport });
    const config = snapshotProcessingConfig(
      normalizeProcessingConfig({}, providers),
      providers
    );
    const audioBytes = makeWav({ sampleRate: 16000, channels: 1, frames: 8000 });
    const result = await runner.run({
      config,
      audioBytes,
      sampleRate: 16000,
      context: { text: "Glossary term" },
      secrets: { "providers/qwen/key": "sk-test" },
      signal: new AttemptSignal(),
      onStage: () => {
        throw new Error("refine stage should not run");
      },
    });
    expect(result.text).toBe("raw transcript");
    expect(transport.calls.length).toBe(1);
    const call = transport.calls[0];
    expect(call.timeoutMs).toBe(30000);
    expect(call.request.url).toContain("qianwenaiapi");
    const body = JSON.parse(new TextDecoder().decode(call.request.body));
    expect(body.model).toBe("qwen-audio-3.1-asr-flash");
    expect(body.parameters.sample_rate).toBe("16000");
    const contextMessage = body.input.messages.find((m) => m.content[0].type === "input_text");
    expect(contextMessage.content[0].text).toBe("Glossary term");
    const audioMessage = body.input.messages.find((m) => m.content[0].type === "input_audio");
    expect(audioMessage.content[0].input_audio.data).toBe(
      "data:audio/wav;base64," + Buffer.from(audioBytes).toString("base64")
    );
  });

  test("reports the refine stage and uses role timeouts", async () => {
    const transport = createFakeTransport();
    const runner = createProcessorRunner({ providers, transport });
    const config = snapshotProcessingConfig(
      normalizeProcessingConfig({ refine: { enabled: true, provider: "openai" } }, providers),
      providers
    );
    const stages = [];
    const result = await runner.run({
      config,
      audioBytes: makeWav({ sampleRate: 16000, channels: 1, frames: 8000 }),
      sampleRate: 16000,
      context: { text: "Glossary term" },
      secrets: {
        "providers/qwen/key": "sk-test",
        "providers/openai/key": "sk-openai",
      },
      signal: new AttemptSignal(),
      onStage: (stage) => stages.push(stage),
    });
    expect(result.text).toBe("refined text");
    expect(stages).toEqual(["refine"]);
    expect(transport.calls.length).toBe(2);
    expect(transport.calls.map((call) => call.timeoutMs)).toEqual([30000, 15000]);
    const refineRequest = transport.calls[1].request;
    expect(refineRequest.url).toBe("https://api.openai.com/v1/chat/completions");
    const refineBody = JSON.parse(new TextDecoder().decode(refineRequest.body));
    expect(refineBody.messages[1].content).toContain("<transcript>\nraw transcript\n</transcript>");
    expect(refineBody.messages[1].content).toContain("<context>\nGlossary term\n</context>");
  });
});