import { describe, expect, test } from "bun:test";
import { providers } from "../../core/providers/registry.js";
import { VoiceInputController } from "../src/controller.js";
import { deferred, flushMicrotasks, makeWav, waitFor } from "./helpers.js";

function createHandle(bytes, stopDeferred = null) {
  const state = { cancelCalls: 0, stopCalls: 0 };
  return {
    state,
    Cancel() {
      state.cancelCalls += 1;
    },
    Recording() {
      return false;
    },
    async StopAsync() {
      state.stopCalls += 1;
      if (stopDeferred) {
        return await stopDeferred.promise;
      }
      return bytes;
    },
  };
}

function createHarness(options = {}) {
  let currentRoute = options.route ?? {
    kind: "session",
    sessionId: "s1",
    directory: "/workspace",
    server: "local",
  };
  const composer = {
    active: options.composerActive ?? true,
    text: options.composerText ?? "",
    selection: options.composerSelection ?? { start: 0, stop: 0 },
    insertCalls: [],
    focusCalls: 0,
    Active() {
      return this.active;
    },
    Text() {
      return this.text;
    },
    Selection() {
      return this.selection;
    },
    InsertText(text) {
      if (options.insertThrows) {
        throw new Error("composer unavailable");
      }
      this.insertCalls.push(text);
      this.text = this.text.slice(0, this.selection.start) + text + this.text.slice(this.selection.stop);
      this.selection = { start: this.selection.start + text.length, stop: this.selection.start + text.length };
    },
    Focus() {
      this.focusCalls += 1;
    },
  };
  const copied = [];
  const toasts = [];
  const errors = [];
  const successes = [];
  const infos = [];
  const openSettings = [];
  const stateChanges = [];
  const runner = options.runner ?? {
    calls: [],
    async run(args) {
      this.calls.push(args);
      return { text: options.resultText ?? "hello" };
    },
  };
  const audio =
    options.audio ??
    {
      calls: [],
      handles: [],
      async StartCaptureAsync(opts) {
        this.calls.push(opts);
        const handle = createHandle(options.recordingBytes ?? makeWav({ frames: 16000 }));
        this.handles.push(handle);
        return handle;
      },
    };
  const stores = {
    configStore: { Get: () => options.config ?? {} },
    contextStore: { Get: () => options.context ?? "" },
    audioQualityStore: { Get: () => options.audioQuality ?? "standard" },
    minDurationStore: { Get: () => options.minDuration ?? 600 },
  };
  const secretStore = {
    isLoaded: () => true,
    ensureLoaded: async () => {},
    snapshot: () => options.secrets ?? { "providers/qwen/key": "sk-test" },
  };
  const services = {
    AudioCapture: audio,
    Composer: composer,
    App: {
      Route: () => currentRoute,
    },
    System: {
      CopyText(text) {
        copied.push(text);
      },
    },
    Toast: {
      Show(spec) {
        toasts.push(spec);
        return { Dismiss() {}, Update() {} };
      },
      Success(title, description) {
        successes.push({ title, description });
      },
      Error(title, description) {
        errors.push({ title, description });
      },
      Info(title, description) {
        infos.push({ title, description });
      },
    },
    I18n: { T: (key) => key },
    Layout: {
      OpenSettings(pageId) {
        openSettings.push(pageId);
      },
    },
    Sessions: {},
    Timeline: {},
  };
  const controller = new VoiceInputController({
    services,
    providers,
    stores,
    secretStore,
    runner,
    onStateChange: (phase) => stateChanges.push(phase),
  });
  return {
    controller,
    composer,
    audio,
    runner,
    copied,
    toasts,
    errors,
    successes,
    infos,
    openSettings,
    stateChanges,
    setRoute(route) {
      currentRoute = route;
    },
  };
}

describe("VoiceInputController", () => {
  test("changes to recording immediately and to refining before Core returns", async () => {
    const startGate = deferred();
    const handle = createHandle(makeWav({ frames: 16000 }));
    let captureOptions = null;
    const audio = {
      calls: [],
      StartCaptureAsync(opts) {
        this.calls.push(opts);
        captureOptions = opts;
        return startGate.promise;
      },
    };
    const resultGate = deferred();
    const runner = {
      calls: [],
      async run(args) {
        this.calls.push(args);
        args.onStage("refine");
        return await resultGate.promise;
      },
    };
    const h = createHarness({ audio, runner, composerText: "Hello", composerSelection: { start: 5, stop: 5 } });

    const starting = h.controller.start();
    expect(h.controller.phase()).toBe("recording");
    expect(h.controller.isActive()).toBe(true);
    await flushMicrotasks();
    expect(h.audio.calls.length).toBe(1);

    startGate.resolve(handle);
    expect(await starting).toBe(true);
    expect(captureOptions.sampleRate).toBe(16000);
    expect(captureOptions.channels).toBe(1);
    expect(captureOptions.format).toBe("wav");
    expect(captureOptions.maxSeconds).toBe(600);

    expect(h.controller.stop()).toBe(true);
    expect(h.controller.phase()).toBe("transcribing");

    await waitFor(() => runner.calls.length === 1);
    expect(h.controller.phase()).toBe("refining");
    expect(h.stateChanges).toEqual(["recording", "transcribing", "refining"]);

    resultGate.resolve({ text: " world " });
    await h.controller.whenIdle();
    expect(h.controller.phase()).toBe("idle");
    expect(h.stateChanges).toEqual(["recording", "transcribing", "refining", "idle"]);
    expect(h.composer.insertCalls).toEqual([" world"]);
    expect(h.composer.focusCalls).toBe(1);
    expect(h.errors).toEqual([]);
    expect(h.toasts).toEqual([]);
  });

  test("passes snapshots and Context to the runner", async () => {
    const h = createHarness({ context: "  Alpha  ", resultText: "done" });
    await h.controller.start();
    h.controller.stop();
    await h.controller.whenIdle();
    expect(h.runner.calls.length).toBe(1);
    const args = h.runner.calls[0];
    expect(args.context).toEqual({ text: "Alpha" });
    expect(args.secrets).toEqual({ "providers/qwen/key": "sk-test" });
    expect(args.config.primary.provider).toBe("qwen");
    expect(args.config.refine.provider).toBe("openai-compatible");
    expect(args.audioBytes).toBeInstanceOf(Uint8Array);
    expect(args.signal.aborted).toBe(false);
    expect(h.composer.insertCalls).toEqual(["done"]);
  });

  test("copies instead of inserting when the route or composer changed", async () => {
    for (const mode of ["route", "composer"]) {
      const gate = deferred();
      const runner = {
        calls: [],
        async run(args) {
          this.calls.push(args);
          return await gate.promise;
        },
      };
      const h = createHarness({ runner, resultText: "result text" });
      await h.controller.start();
      h.controller.stop();
      await waitFor(() => runner.calls.length === 1);
      if (mode === "route") {
        h.setRoute({ kind: "session", sessionId: "s2", directory: "/workspace", server: "local" });
      } else {
        h.composer.active = false;
      }
      gate.resolve({ text: "result text" });
      await h.controller.whenIdle();
      expect(h.composer.insertCalls).toEqual([]);
      expect(h.copied).toEqual(["result text"]);
      expect(h.successes).toEqual([
        { title: "toast.copied", description: "toast.copied.description" },
      ]);
      expect(h.controller.phase()).toBe("idle");
    }
  });

  test("reports an unconfigured primary provider with a settings action", async () => {
    const h = createHarness({ secrets: {} });
    expect(await h.controller.start()).toBe(false);
    expect(h.controller.phase()).toBe("idle");
    expect(h.audio.calls.length).toBe(0);
    expect(h.toasts.length).toBe(1);
    expect(h.toasts[0]).toMatchObject({
      variant: "error",
      persistent: true,
      title: "toast.failed",
      description: "toast.notConfigured",
    });
    expect(h.toasts[0].actions[0].label).toBe("toast.openSettings");
    h.toasts[0].actions[0].run();
    expect(h.openSettings).toEqual(["toas"]);
  });

  test("reports no active composer instead of failing silently", async () => {
    const h = createHarness({ composerActive: false });
    expect(await h.controller.start()).toBe(false);
    expect(h.toasts[0].description).toBe("toast.noComposer");
    expect(h.audio.calls.length).toBe(0);
  });

  test("short recordings show no-speech and never call Core", async () => {
    const h = createHarness({
      recordingBytes: makeWav({ sampleRate: 16000, channels: 1, frames: 4000 }),
    });
    await h.controller.start();
    h.controller.stop();
    await h.controller.whenIdle();
    expect(h.runner.calls.length).toBe(0);
    expect(h.toasts.length).toBe(1);
    expect(h.toasts[0].title).toBe("failure.noText.title");
    expect(h.toasts[0].description).toBe("failure.noText.guidance");
    expect(h.controller.phase()).toBe("idle");
  });

  test("uses audio quality settings for capture options", async () => {
    const h = createHarness({ audioQuality: "maximum" });
    await h.controller.start();
    expect(h.audio.calls[0].sampleRate).toBe(48000);
    expect(h.audio.calls[0].maxSeconds).toBe(262);
    h.controller.cancel();
    expect(h.controller.phase()).toBe("idle");
  });

  test("cancels recording immediately and releases the capture handle", async () => {
    const h = createHarness();
    await h.controller.start();
    expect(h.controller.phase()).toBe("recording");
    expect(h.controller.cancel()).toBe(true);
    expect(h.controller.phase()).toBe("idle");
    expect(h.controller.isActive()).toBe(false);
    expect(h.audio.handles[0].state.cancelCalls).toBe(1);
    expect(h.errors).toEqual([]);
    expect(h.toasts).toEqual([]);
  });

  test("cancels processing quietly and aborts the runner signal", async () => {
    const gate = deferred();
    const runner = {
      calls: [],
      async run(args) {
        this.calls.push(args);
        return await gate.promise;
      },
    };
    const h = createHarness({ runner });
    await h.controller.start();
    h.controller.stop();
    await waitFor(() => runner.calls.length === 1);
    expect(h.controller.cancel()).toBe(true);
    expect(h.controller.phase()).toBe("idle");
    expect(runner.calls[0].signal.aborted).toBe(true);
    gate.resolve({ text: "late result" });
    await flushMicrotasks();
    expect(h.composer.insertCalls).toEqual([]);
    expect(h.copied).toEqual([]);
    expect(h.toasts).toEqual([]);
    expect(h.errors).toEqual([]);
    expect(h.controller.phase()).toBe("idle");
  });

  test("shows busy when toggled while processing", async () => {
    const gate = deferred();
    const runner = {
      calls: [],
      async run(args) {
        this.calls.push(args);
        return await gate.promise;
      },
    };
    const h = createHarness({ runner });
    await h.controller.start();
    h.controller.stop();
    await waitFor(() => runner.calls.length === 1);
    expect(await h.controller.toggle()).toBe(false);
    expect(h.errors).toEqual([{ title: "toast.failed", description: "toast.busy" }]);
    h.controller.cancel();
    gate.resolve({ text: "ignored" });
    await flushMicrotasks();
  });

  test("maps capture failures and unavailability to recording errors", async () => {
    const unavailable = createHarness({
      audio: { calls: [], async StartCaptureAsync() { return null; } },
    });
    expect(await unavailable.controller.start()).toBe(false);
    expect(unavailable.toasts[0].title).toBe("failure.recording.title");
    expect(unavailable.toasts[0].description).toBe("failure.recording.guidance");
    expect(unavailable.controller.phase()).toBe("idle");

    const throws = createHarness({
      audio: {
        calls: [],
        async StartCaptureAsync() {
          throw new Error("no microphone");
        },
      },
    });
    expect(await throws.controller.start()).toBe(false);
    expect(throws.toasts[0].title).toBe("failure.recording.title");
    expect(throws.controller.phase()).toBe("idle");
  });

  test("disposes active capture and refuses later starts", async () => {
    const h = createHarness();
    await h.controller.start();
    h.controller.dispose();
    expect(h.controller.phase()).toBe("idle");
    expect(h.audio.handles[0].state.cancelCalls).toBe(1);
    expect(await h.controller.start()).toBe(false);
  });

  test("shows an informational toast when Refine falls back to the transcript", async () => {
    const runner = {
      calls: [],
      async run(args) {
        this.calls.push(args);
        return {
          text: "raw text",
          warning: { type: "refine-failed", provider: "openai-compatible", message: "boom" },
        };
      },
    };
    const h = createHarness({ runner });
    await h.controller.start();
    h.controller.stop();
    await h.controller.whenIdle();
    expect(h.composer.insertCalls).toEqual(["raw text"]);
    expect(h.infos).toEqual([
      { title: "toast.refineFallback.title", description: "toast.refineFallback.description" },
    ]);
  });

  test("handles stop before capture resolves and falls back when insertion throws", async () => {
    const gate = deferred();
    const handle = createHandle(makeWav({ frames: 16000 }));
    const audio = {
      calls: [],
      StartCaptureAsync(opts) {
        this.calls.push(opts);
        return gate.promise;
      },
    };
    const h = createHarness({ audio, insertThrows: true, resultText: "world" });
    const starting = h.controller.start();
    expect(h.controller.phase()).toBe("recording");
    expect(h.controller.stop()).toBe(true);
    expect(h.controller.phase()).toBe("transcribing");
    gate.resolve(handle);
    expect(await starting).toBe(true);
    await h.controller.whenIdle();
    expect(handle.state.stopCalls).toBe(1);
    expect(h.composer.insertCalls).toEqual([]);
    expect(h.copied).toEqual(["world"]);
    expect(h.successes).toEqual([
      { title: "toast.copied", description: "toast.copied.description" },
    ]);
  });
});