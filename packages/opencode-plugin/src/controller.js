// One window-half voice input state machine. UI state changes synchronously
// before asynchronous work starts so the composer button never waits on Core
// or cross-VM round trips.

import { processingError } from "../../core/error.js";
import { parseWav, resolveMinimumRecordingDuration, resolveMaxSeconds, resolveSampleRate } from "./audio.js";
import { computeInsertion, normalizeRoute, sameRoute } from "./composer.js";
import { normalizeProcessingConfig, primaryReady, snapshotProcessingConfig } from "./config.js";
import { resolveContext, resolveSessionContext } from "./context.js";
import { SETTINGS_PAGE_ID } from "./constants.js";
import { presentFailure } from "./feedback.js";
import { AttemptSignal } from "./signal.js";

export class VoiceInputController {
  constructor({
    services,
    providers,
    stores,
    secretStore,
    runner,
    onStateChange = () => {},
  }) {
    this._services = services;
    this._providers = providers;
    this._stores = stores;
    this._secretStore = secretStore;
    this._runner = runner;
    this._onStateChange = onStateChange;
    this._phase = "idle";
    this._attempt = null;
    this._starting = false;
    this._disposed = false;
    this._seq = 0;
    this._idleWaiters = [];
  }

  phase() {
    return this._phase;
  }

  isActive() {
    return this._phase !== "idle" || this._attempt !== null;
  }

  whenIdle() {
    if (this._phase === "idle" && !this._attempt && !this._starting) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._idleWaiters.push(resolve);
    });
  }

  async toggle() {
    if (this._disposed) {
      return false;
    }
    if (this._phase === "recording") {
      return this.stop();
    }
    if (this._phase === "transcribing" || this._phase === "refining") {
      this._showBusy();
      return false;
    }
    return await this.start();
  }

  async start() {
    if (this._disposed || this._starting || this._attempt || this._phase !== "idle") {
      return false;
    }
    if (!this._services.Composer.Active()) {
      this._showNoComposer();
      return false;
    }

    this._starting = true;
    let attempt = null;
    try {
      const loaded =
        typeof this._secretStore.isLoaded === "function" ? this._secretStore.isLoaded() : false;
      if (!loaded) {
        await this._secretStore.ensureLoaded();
      }
      if (this._disposed) {
        return false;
      }

      const config = snapshotProcessingConfig(
        normalizeProcessingConfig(this._stores.configStore.Get(), this._providers),
        this._providers
      );
      if (!primaryReady(config, this._providers, this._secretStore.snapshot())) {
        this._showNotConfigured();
        return false;
      }
      if (this._disposed || this._phase !== "idle" || this._attempt) {
        return false;
      }

      const sampleRate = resolveSampleRate(this._stores.audioQualityStore.Get());
      attempt = {
        id: ++this._seq,
        route: normalizeRoute(this._services.App.Route()),
        signal: new AttemptSignal(),
        handle: null,
        stopRequested: false,
        stopping: false,
        cancelled: false,
        finished: false,
        sampleRate,
        maxSeconds: resolveMaxSeconds(sampleRate),
        minimumDurationMs: resolveMinimumRecordingDuration(this._stores.minDurationStore.Get()),
      };
      this._attempt = attempt;
      this._setPhase("recording");
    } finally {
      this._starting = false;
      if (!this._attempt && this._phase === "idle") {
        this._resolveIdleWaiters();
      }
    }

    if (!attempt) {
      return false;
    }
    return await this._beginCapture(attempt);
  }

  stop() {
    const attempt = this._attempt;
    if (!attempt || attempt.finished || this._phase !== "recording") {
      return false;
    }
    attempt.stopRequested = true;
    this._setPhase("transcribing");
    if (attempt.handle && !attempt.stopping) {
      this._beginStopCapture(attempt);
    }
    return true;
  }

  cancel() {
    const attempt = this._attempt;
    if (!attempt) {
      return false;
    }
    attempt.cancelled = true;
    try {
      attempt.signal.abort();
    } catch {
      // Cancellation should still reach the UI even if a listener misbehaves.
    }
    const handle = attempt.handle;
    attempt.handle = null;
    if (handle) {
      try {
        handle.Cancel?.();
      } catch {
        // The host reaps capture handles on reload as well.
      }
    }
    attempt.finished = true;
    this._attempt = null;
    this._setPhase("idle");
    return true;
  }

  dispose() {
    this._disposed = true;
    if (this._attempt) {
      this.cancel();
    }
    this._resolveIdleWaiters();
  }

  async _beginCapture(attempt) {
    let handle = null;
    try {
      handle = await this._services.AudioCapture.StartCaptureAsync({
        sampleRate: attempt.sampleRate,
        channels: 1,
        format: "wav",
        maxSeconds: attempt.maxSeconds,
      });
    } catch (error) {
      if (this._isCurrent(attempt)) {
        this._fail(attempt, error, "recording");
      }
      return false;
    }

    if (!this._isCurrent(attempt)) {
      try {
        handle?.Cancel?.();
      } catch {
        // Ignore disposal races while the capture starts.
      }
      return false;
    }
    if (!handle) {
      this._fail(
        attempt,
        { category: "recording", message: "Microphone capture is unavailable" },
        "recording"
      );
      return false;
    }

    attempt.handle = handle;
    if (attempt.stopRequested) {
      this._beginStopCapture(attempt);
    }
    return true;
  }

  _beginStopCapture(attempt) {
    if (attempt.stopping || !this._isCurrent(attempt)) {
      return;
    }
    attempt.stopping = true;
    const handle = attempt.handle;

    const processing = (async () => {
      let bytes;
      try {
        bytes = await handle.StopAsync();
      } catch (error) {
        if (this._isCurrent(attempt)) {
          this._fail(attempt, error, "recording");
        }
        return;
      } finally {
        if (attempt.handle === handle) {
          attempt.handle = null;
        }
      }

      if (!this._isCurrent(attempt)) {
        return;
      }
      if (this._phase !== "transcribing" && this._phase !== "refining") {
        this._setPhase("transcribing");
      }

      let info;
      try {
        info = parseWav(bytes, { fallbackSampleRate: attempt.sampleRate });
      } catch (error) {
        this._fail(attempt, error, "recording");
        return;
      }

      if (info.durationMs < attempt.minimumDurationMs) {
        this._fail(attempt, processingError("no-text", "No speech was recognized"), null);
        return;
      }

      const config = snapshotProcessingConfig(
        normalizeProcessingConfig(this._stores.configStore.Get(), this._providers),
        this._providers
      );
      const secrets = this._secretStore.snapshot();
      const context = this._contextForRun(attempt.route);

      let result;
      try {
        result = await this._runner.run({
          config,
          audioBytes: bytes,
          sampleRate: attempt.sampleRate,
          context,
          secrets,
          signal: attempt.signal,
          onStage: (stage) => {
            if (stage !== "refine") {
              return;
            }
            if (!this._isCurrent(attempt) || attempt.signal.aborted) {
              return;
            }
            this._setPhase("refining");
          },
        });
      } catch (error) {
        if (!this._isCurrent(attempt)) {
          return;
        }
        if (attempt.signal.aborted || error?.category === "cancelled") {
          this._finish(attempt);
          return;
        }
        this._fail(attempt, error, null);
        return;
      }

      if (!this._isCurrent(attempt)) {
        return;
      }
      const text = typeof result?.text === "string" ? result.text.trim() : "";
      if (!text) {
        this._fail(attempt, processingError("no-text", "No speech was recognized"), null);
        return;
      }
      try {
        this._deliver(text, attempt.route);
      } finally {
        this._finish(attempt);
      }
    })();

    attempt.processingPromise = processing.catch((error) => {
      if (this._isCurrent(attempt)) {
        this._fail(attempt, error, null);
      }
    });
  }

  _contextForRun(route) {
    const sessionContext = resolveSessionContext({
      route,
      Sessions: this._services.Sessions,
      Timeline: this._services.Timeline,
    });
    return resolveContext({
      configuredText: this._stores.contextStore.Get(),
      sessionContext,
    });
  }

  _deliver(text, routeAtStart) {
    const words = typeof text === "string" ? text.trim() : "";
    if (!words) {
      return;
    }
    let active = false;
    let currentRoute = null;
    try {
      active = Boolean(this._services.Composer.Active());
      currentRoute = normalizeRoute(this._services.App.Route());
    } catch {
      active = false;
    }
    if (!active || !sameRoute(routeAtStart, currentRoute)) {
      this._copyFallback(words);
      return;
    }
    try {
      const currentText = this._services.Composer.Text();
      const selection = this._services.Composer.Selection();
      const insertion = computeInsertion({ text: currentText, selection, words });
      if (!insertion) {
        this._copyFallback(words);
        return;
      }
      this._services.Composer.InsertText(insertion.insert);
      this._services.Composer.Focus();
    } catch {
      this._copyFallback(words);
    }
  }

  _copyFallback(words) {
    this._services.System.CopyText(words);
    this._services.Toast.Success(
      this._services.I18n.T("toast.copied"),
      this._services.I18n.T("toast.copied.description")
    );
  }

  _fail(attempt, error, stage) {
    if (!this._isCurrent(attempt)) {
      return;
    }
    const presentation = presentFailure(error, stage, this._services.I18n);
    this._finish(attempt);
    if (presentation) {
      this._showFailureToast(presentation);
    }
  }

  _finish(attempt) {
    if (this._attempt !== attempt) {
      return false;
    }
    attempt.finished = true;
    if (attempt.handle) {
      try {
        attempt.handle.Cancel?.();
      } catch {
        // Ignore capture cleanup races.
      }
      attempt.handle = null;
    }
    this._attempt = null;
    this._setPhase("idle");
    return true;
  }

  _showFailureToast(presentation) {
    const spec = {
      variant: "error",
      persistent: true,
      title: presentation.title,
      description: presentation.description,
    };
    if (presentation.settingsAction) {
      spec.actions = [
        {
          label: this._services.I18n.T("toast.openSettings"),
          run: () => this._services.Layout.OpenSettings(SETTINGS_PAGE_ID),
        },
      ];
    }
    this._services.Toast.Show(spec);
  }

  _showNotConfigured() {
    this._services.Toast.Show({
      variant: "error",
      persistent: true,
      title: this._services.I18n.T("toast.failed"),
      description: this._services.I18n.T("toast.notConfigured"),
      actions: [
        {
          label: this._services.I18n.T("toast.openSettings"),
          run: () => this._services.Layout.OpenSettings(SETTINGS_PAGE_ID),
        },
      ],
    });
  }

  _showNoComposer() {
    this._services.Toast.Show({
      variant: "error",
      persistent: true,
      title: this._services.I18n.T("toast.failed"),
      description: this._services.I18n.T("toast.noComposer"),
    });
  }

  _showBusy() {
    this._services.Toast.Error(
      this._services.I18n.T("toast.failed"),
      this._services.I18n.T("toast.busy")
    );
  }

  _isCurrent(attempt) {
    return (
      !attempt.cancelled &&
      !attempt.finished &&
      this._attempt === attempt &&
      !this._disposed
    );
  }

  _setPhase(phase) {
    if (this._phase === phase) {
      return;
    }
    this._phase = phase;
    try {
      this._onStateChange(phase);
    } finally {
      if (phase === "idle" && !this._attempt && !this._starting) {
        this._resolveIdleWaiters();
      }
    }
  }

  _resolveIdleWaiters() {
    for (const resolve of this._idleWaiters.splice(0)) {
      resolve();
    }
  }
}
