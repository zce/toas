// Toas settings state: Store editing, keychain secrets, Connection test state,
// and settings page spec. UI tree construction lives in settings-view.js.

import {
  MINIMUM_RECORDING_DURATION_MAX_MS,
  MINIMUM_RECORDING_DURATION_MIN_MS,
  resolveAudioQuality,
  resolveMinimumRecordingDuration,
} from "./audio.js";
import {
  inspectProcessing,
  normalizeProcessingConfig,
  providerIdsFor,
  refineProviderIdFor,
  selectTranscriptionProvider,
  toCoreConfig,
} from "./config.js";
import { testConnection } from "./connection.js";
import { SETTINGS_PAGE_ID } from "./constants.js";
import {
  createSettingsEntries,
  hasChoices,
  selectionFieldsFor,
  transcriptionProviderDisplay,
  transcriptionSelectionDisplay,
} from "./settings-model.js";
import { createSettingsView } from "./settings-view.js";
import { AttemptSignal } from "./signal.js";

const SECRET_DEBOUNCE_MS = 450;

export function createSettingsPage({
  ui,
  ctx,
  i18n,
  providers,
  stores,
  secretStore,
  changed,
  toast,
  menu,
  transport,
  onError = null,
}) {
  const { configStore, contextStore, audioQualityStore, minDurationStore } = stores;
  const view = createSettingsView({ ui, i18n, menu, providers });
  const audioProviderIds = providerIdsFor(providers, "audio");
  const refineProviderId = refineProviderIdFor(providers);

  let disposed = false;
  let syncing = false;
  let secretErrorShown = false;

  const connection = {
    primary: { status: "idle", error: null, seq: 0, signal: null },
    refine: { status: "idle", error: null, seq: 0, signal: null },
  };
  const secretEntries = new Map();
  const secretChains = new Map();
  const transcriptionEntries = [];
  const transcriptionEntryByKey = new Map();

  // 1. Secret editors for every Provider secret field, then transcription editors.
  for (const secret of secretStore.fields()) {
    secretEntries.set(keyOf(secret.providerId, secret.fieldKey), {
      providerId: secret.providerId,
      field: secret.field,
      editor: ctx.CreateEditor(secretStore.value(secret.providerId, secret.fieldKey)),
      timer: null,
      pending: undefined,
      touched: false,
    });
  }

  const initialConfig = normalizeProcessingConfig(configStore.Get(), providers);
  let lastConfigKey = configKey(initialConfig);
  for (const providerId of audioProviderIds) {
    const provider = providers.get(providerId);
    if (!provider) {
      continue;
    }
    for (const field of provider.manifest.fields || []) {
      if (field.type !== "secret") {
        addTranscriptionEntry(
          providerId,
          field,
          transcriptionProviderDisplay(initialConfig, providerId, field),
          (config) => transcriptionProviderDisplay(config, providerId, field)
        );
      }
    }
    for (const field of selectionFieldsFor(provider, "audio")) {
      if (!hasChoices(field)) {
        addTranscriptionEntry(
          providerId,
          field,
          transcriptionSelectionDisplay(initialConfig, providerId, field, provider),
          (config) => transcriptionSelectionDisplay(config, providerId, field, provider)
        );
      }
    }
  }

  function addTranscriptionEntry(providerId, field, initialValue, display) {
    const entry = { providerId, field, editor: ctx.CreateEditor(initialValue), display };
    transcriptionEntries.push(entry);
    transcriptionEntryByKey.set(keyOf(providerId, field.key), entry);
  }

  // 2. Refine editors, then Context and Recording editors.
  const refineEditors = {
    baseUrl: ctx.CreateEditor(initialConfig.refine.baseUrl),
    model: ctx.CreateEditor(initialConfig.refine.model),
    instructions: ctx.CreateEditor(initialConfig.refine.instructions),
  };
  const contextEditor = ctx.CreateEditor(String(contextStore.Get() ?? ""));
  const minDurationEditor = ctx.CreateEditor(
    String(resolveMinimumRecordingDuration(minDurationStore.Get()))
  );

  // 3. Wire editors to Stores and keychain secrets.
  for (const { providerId, field, editor, display } of transcriptionEntries) {
    editor.Changed.Connect((value) => {
      if (syncing || !editor.Focused()) {
        return;
      }
      updateConfig(
        (config) => {
          const values = (config.transcription.providers[providerId] ??= {});
          values[field.key] = value;
        },
        "primary"
      );
    });
    editor.FocusChanged.Connect((focused) => {
      if (!focused) {
        setEditorIfIdle(editor, display(currentConfig()));
      }
    });
  }

  const refineEditorEntries = [
    { key: "baseUrl", editor: refineEditors.baseUrl },
    { key: "model", editor: refineEditors.model },
    { key: "instructions", editor: refineEditors.instructions },
  ];
  for (const { key, editor } of refineEditorEntries) {
    editor.Changed.Connect((value) => {
      if (syncing || !editor.Focused()) {
        return;
      }
      updateConfig(
        (config) => {
          config.refine[key] = value;
        },
        "refine"
      );
    });
    editor.FocusChanged.Connect((focused) => {
      if (!focused) {
        setEditorIfIdle(editor, currentConfig().refine[key]);
      }
    });
  }

  for (const entry of secretEntries.values()) {
    const { editor } = entry;
    editor.Changed.Connect((value) => {
      if (syncing || !editor.Focused()) {
        return;
      }
      queueSecretSave(entry, value);
    });
    editor.FocusChanged.Connect((focused) => {
      if (!focused) {
        flushSecretSave(entry);
        if (!entry.touched) {
          setEditorText(editor, secretStore.value(entry.providerId, entry.field.key));
        }
      }
    });
    editor.Submitted.Connect(() => flushSecretSave(entry));
  }

  contextEditor.Changed.Connect((value) => {
    if (syncing || !contextEditor.Focused()) {
      return;
    }
    contextStore.Set(value);
  });
  contextEditor.FocusChanged.Connect((focused) => {
    if (!focused) {
      setEditorText(contextEditor, String(contextStore.Get() ?? ""));
    }
  });

  const commitMinDuration = () => {
    const normalized = resolveMinimumRecordingDuration(minDurationEditor.Text());
    minDurationStore.Set(normalized);
    setEditorText(minDurationEditor, String(normalized));
  };
  minDurationEditor.Changed.Connect((value) => {
    if (syncing || !minDurationEditor.Focused()) {
      return;
    }
    const trimmed = String(value ?? "").trim();
    const parsed = Number(trimmed);
    if (
      trimmed !== "" &&
      Number.isFinite(parsed) &&
      parsed >= MINIMUM_RECORDING_DURATION_MIN_MS &&
      parsed <= MINIMUM_RECORDING_DURATION_MAX_MS
    ) {
      minDurationStore.Set(Math.round(parsed));
    }
  });
  minDurationEditor.FocusChanged.Connect((focused) => {
    if (!focused) {
      commitMinDuration();
    }
  });
  minDurationEditor.Submitted.Connect(() => commitMinDuration());

  configStore.Changed.Connect(() => {
    const key = configKey(currentConfig());
    if (key !== lastConfigKey) {
      lastConfigKey = key;
      resetConnections();
    }
    syncEditors();
    changed.Fire();
  });
  contextStore.Changed.Connect(() => {
    syncEditors();
    changed.Fire();
  });
  audioQualityStore.Changed.Connect(() => changed.Fire());
  minDurationStore.Changed.Connect(() => {
    syncEditors();
    changed.Fire();
  });

  Promise.resolve()
    .then(() => secretStore.ensureLoaded())
    .catch((error) => onError?.(error))
    .then(() => hydrateSecrets());

  function currentConfig() {
    return normalizeProcessingConfig(configStore.Get(), providers);
  }

  function updateConfig(mutator, role = null) {
    if (disposed) {
      return;
    }
    const config = currentConfig();
    mutator(config);
    const next = normalizeProcessingConfig(config, providers);
    const nextKey = configKey(next);
    if (nextKey !== lastConfigKey) {
      lastConfigKey = nextKey;
      if (role) {
        resetConnection(role);
      } else {
        resetConnections();
      }
    }
    configStore.Set(next);
  }

  function setEditorText(editor, text) {
    const next = String(text ?? "");
    if (editor.Text() === next) {
      return;
    }
    const previous = syncing;
    syncing = true;
    try {
      editor.SetText(next);
    } finally {
      syncing = previous;
    }
  }

  function setEditorIfIdle(editor, text) {
    if (!editor.Focused()) {
      setEditorText(editor, text);
    }
  }

  function syncEditors() {
    if (disposed) {
      return;
    }
    const config = currentConfig();
    for (const { editor, display } of transcriptionEntries) {
      setEditorIfIdle(editor, display(config));
    }
    for (const { key, editor } of refineEditorEntries) {
      setEditorIfIdle(editor, config.refine[key]);
    }
    setEditorIfIdle(contextEditor, String(contextStore.Get() ?? ""));
    setEditorIfIdle(
      minDurationEditor,
      String(resolveMinimumRecordingDuration(minDurationStore.Get()))
    );
  }

  function hydrateSecrets() {
    if (disposed) {
      return;
    }
    for (const entry of secretEntries.values()) {
      if (
        entry.touched ||
        entry.editor.Focused() ||
        entry.timer != null ||
        entry.pending !== undefined
      ) {
        continue;
      }
      setEditorText(entry.editor, secretStore.value(entry.providerId, entry.field.key));
    }
    changed.Fire();
  }

  function queueSecretSave(entry, value) {
    entry.touched = true;
    entry.pending = String(value ?? "");
    const role = entry.providerId === refineProviderId ? "refine" : "primary";
    if (resetConnection(role)) {
      changed.Fire();
    }
    if (entry.timer != null) {
      clearTimeout(entry.timer);
    }
    entry.timer = setTimeout(() => {
      entry.timer = null;
      flushSecretSave(entry);
    }, SECRET_DEBOUNCE_MS);
  }

  function flushSecretSave(entry) {
    if (entry.timer != null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.pending === undefined) {
      return;
    }
    const value = entry.pending;
    entry.pending = undefined;
    const chainKey = keyOf(entry.providerId, entry.field.key);
    const previous = secretChains.get(chainKey) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        const ok = await secretStore.set(entry.providerId, entry.field.key, value);
        if (!ok) {
          if (!disposed && !secretErrorShown) {
            secretErrorShown = true;
            toast.Error(i18n.T("toast.secretFailed"), i18n.T("toast.secretFailed.description"));
          }
          return;
        }
        secretErrorShown = false;
        if (!disposed) {
          changed.Fire();
        }
      })
      .catch((error) => onError?.(error));
    secretChains.set(chainKey, next);
  }

  function flushPendingSecretSaves() {
    for (const entry of secretEntries.values()) {
      flushSecretSave(entry);
    }
    return Promise.all([...secretChains.values()]);
  }

  function resetConnection(role) {
    const state = connection[role];
    const wasActive = state.status !== "idle" || state.error !== null || state.signal !== null;
    state.seq += 1;
    if (state.signal) {
      try {
        state.signal.abort();
      } catch {
        // Cancellation is best-effort; stale results are still ignored by seq.
      }
      state.signal = null;
    }
    state.status = "idle";
    state.error = null;
    return wasActive;
  }

  function resetConnections() {
    resetConnection("primary");
    resetConnection("refine");
  }

  function runConnectionTest(role) {
    const state = connection[role];
    if (disposed || state.status === "running") {
      return;
    }
    const seq = ++state.seq;
    const signal = new AttemptSignal();
    state.signal = signal;
    state.status = "running";
    state.error = null;
    changed.Fire();

    (async () => {
      if (!secretStore.isLoaded?.()) {
        await secretStore.ensureLoaded();
      }
      await flushPendingSecretSaves();
      if (disposed || state.seq !== seq || signal.aborted) {
        return;
      }
      try {
        await testConnection({
          config: currentConfig(),
          providers,
          secrets: secretStore.snapshot(),
          transport,
          role,
          signal,
        });
        if (disposed || state.seq !== seq || signal.aborted) {
          return;
        }
        state.status = "ok";
        state.error = null;
        state.signal = null;
      } catch (error) {
        if (disposed || state.seq !== seq) {
          return;
        }
        state.signal = null;
        if (signal.aborted || error?.category === "cancelled") {
          state.status = "idle";
          state.error = null;
        } else {
          state.status = "error";
          state.error = error;
        }
      }
      changed.Fire();
    })().catch((error) => {
      if (!disposed && state.seq === seq) {
        state.status = "idle";
        state.error = null;
        state.signal = null;
        changed.Fire();
      }
      onError?.(error);
    });
  }

  function switchTranscriptionProvider(providerId) {
    if (!providerId) {
      return;
    }
    updateConfig(
      (config) => {
        if (config.transcription.provider !== providerId) {
          selectTranscriptionProvider(config, providerId, providers);
        }
      },
      "primary"
    );
  }

  // The page holds live Editor fields. Whole-page view.Memo reuse prevents the
  // host from focusing/typing into them, so render fresh nodes on each change.
  function renderPage() {
    const config = currentConfig();
    const inspection = inspectProcessing(
      toCoreConfig(config, providers),
      providers,
      secretStore.snapshot()
    );
    return view.render({
      config,
      inspection,
      connection,
      audioQuality: resolveAudioQuality(audioQualityStore.Get()),
      secretConfigured: (providerId, fieldKey) => secretStore.has(providerId, fieldKey),
      editors: {
        transcription: (providerId, fieldKey) =>
          transcriptionEntryByKey.get(keyOf(providerId, fieldKey)).editor,
        secret: (providerId, fieldKey) => secretEntries.get(keyOf(providerId, fieldKey)).editor,
        refine: refineEditors,
        context: contextEditor,
        minDuration: minDurationEditor,
      },
      actions: {
        switchProvider: switchTranscriptionProvider,
        updateTranscription: (providerId, fieldKey, value) => {
          updateConfig(
            (config) => {
              const values = (config.transcription.providers[providerId] ??= {});
              values[fieldKey] = value;
            },
            "primary"
          );
        },
        updateRefine: (patch) =>
          updateConfig((config) => Object.assign(config.refine, patch), "refine"),
        setAudioQuality: (value) => audioQualityStore.Set(resolveAudioQuality(value)),
        testConnection: runConnectionTest,
      },
    });
  }

  function dispose() {
    disposed = true;
    resetConnections();
    for (const entry of secretEntries.values()) {
      if (entry.timer != null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      if (entry.pending !== undefined) {
        flushSecretSave(entry);
      }
    }
  }

  return {
    spec() {
      return {
        id: SETTINGS_PAGE_ID,
        title: i18n.T("settings.title"),
        description: i18n.T("settings.description"),
        icon: "mic",
        entries: createSettingsEntries(i18n),
        render: renderPage,
      };
    },
    dispose,
  };
}

function keyOf(providerId, fieldKey) {
  return providerId + ":" + fieldKey;
}

function configKey(config) {
  return JSON.stringify({ transcription: config.transcription, refine: config.refine });
}
