// Toas settings page: provider/refine configuration, API keys in the OS
// keychain, Context text, and recording defaults. All editor instances are
// created once during setup so hot reload keeps the same fields.

import {
  AUDIO_QUALITY_IDS,
  MINIMUM_RECORDING_DURATION_MAX_MS,
  MINIMUM_RECORDING_DURATION_MIN_MS,
  resolveAudioQuality,
  resolveMinimumRecordingDuration,
} from "./audio.js";
import {
  inspectProcessing,
  normalizeProcessingConfig,
  providerIdsFor,
  snapshotProcessingConfig,
  switchProcessingProvider,
} from "./config.js";
import { SETTINGS_PAGE_ID } from "./constants.js";

const FIELD_WIDTH = 220;
const SECRET_DEBOUNCE_MS = 450;

const ROW_TITLE = Object.freeze({
  size: 13,
  weight: "medium",
  lineHeight: 16,
  tracking: -0.04,
  color: "text-chrome",
  wrap: true,
});
const ROW_DESCRIPTION = Object.freeze({
  size: 13,
  weight: "regular",
  lineHeight: 18,
  color: "text-muted",
  wrap: true,
});
const CALLOUT_TEXT = Object.freeze({
  size: 13,
  weight: "regular",
  lineHeight: 18,
  color: "text-chrome",
  wrap: true,
  grow: 1,
  shrink: true,
  minW: 0,
});
const NOTE = Object.freeze({
  size: 12,
  weight: "regular",
  lineHeight: 16,
  color: "text-faint",
  wrap: true,
});

const FIELD_LABEL_KEYS = Object.freeze({
  Model: "settings.field.model",
  Language: "settings.field.language",
  Thinking: "settings.field.thinking",
  "API key": "settings.field.apiKey",
  Endpoint: "settings.field.endpoint",
  "Service base URL": "settings.field.serviceBaseUrl",
});

const CHOICE_LABEL_KEYS = Object.freeze({
  Off: "settings.choice.off",
  "Provider default": "settings.choice.default",
});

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
  onError = null,
}) {
  const { configStore, contextStore, audioQualityStore, minDurationStore } = stores;
  let disposed = false;
  let syncing = false;
  let secretErrorShown = false;
  const editors = new Map();
  const secretEntries = new Map();
  const secretChains = new Map();

  const initialConfig = normalizeProcessingConfig(configStore.Get(), providers);

  // Create every editor in a stable order before any render runs.
  for (const [providerId, provider] of providers) {
    for (const field of provider.manifest.fields || []) {
      if (field.type === "secret") {
        const editor = ctx.CreateEditor(secretStore.value(providerId, field.key));
        editors.set(secretEditorKey(providerId, field.key), editor);
      } else {
        const editor = ctx.CreateEditor(
          displayProviderFieldValue(initialConfig, providerId, field)
        );
        editors.set(providerEditorKey(providerId, field.key), editor);
      }
    }
  }
  for (const role of ["primary", "refine"]) {
    const input = role === "primary" ? "audio" : "text";
    const instructions = role === "refine";
    for (const providerId of providerIdsFor(providers, input, instructions)) {
      const provider = providers.get(providerId);
      for (const field of provider.manifest.selectionFields || []) {
        if (field.inputs !== undefined && !field.inputs.includes(input)) {
          continue;
        }
        if (Array.isArray(field.choices) && field.choices.length > 0) {
          continue;
        }
        editors.set(
          selectionEditorKey(role, providerId, field.key),
          ctx.CreateEditor(selectionDisplayValue(initialConfig, role, providerId, input, field))
        );
      }
    }
  }
  editors.set(
    "refine:instructions",
    ctx.CreateEditor(initialConfig.refine.instructions)
  );
  editors.set("context", ctx.CreateEditor(String(contextStore.Get() ?? "")));
  editors.set(
    "audio:minimum-duration",
    ctx.CreateEditor(String(resolveMinimumRecordingDuration(minDurationStore.Get())))
  );

  // Wire provider fields and secrets.
  for (const [providerId, provider] of providers) {
    for (const field of provider.manifest.fields || []) {
      if (field.type === "secret") {
        const editor = getEditor(secretEditorKey(providerId, field.key));
        const entry = {
          providerId,
          field,
          editor,
          timer: null,
          pending: undefined,
        };
        secretEntries.set(secretKeyOf(providerId, field.key), entry);
        editor.Changed.Connect((value) => {
          if (syncing || !editor.Focused()) {
            return;
          }
          queueSecretSave(entry, value);
        });
        editor.FocusChanged.Connect((focused) => {
          if (!focused) {
            flushSecretSave(entry);
          }
        });
        editor.Submitted.Connect(() => {
          flushSecretSave(entry);
        });
        continue;
      }
      const editor = getEditor(providerEditorKey(providerId, field.key));
      editor.Changed.Connect((value) => {
        if (syncing || !editor.Focused()) {
          return;
        }
        updateConfig((config) => {
          if (!config.providers[providerId]) {
            config.providers[providerId] = {};
          }
          config.providers[providerId][field.key] = value;
        });
      });
      editor.FocusChanged.Connect((focused) => {
        if (!focused) {
          syncProviderEditor(providerId, field);
        }
      });
    }
  }

  // Wire selection fields for both roles.
  for (const role of ["primary", "refine"]) {
    const input = role === "primary" ? "audio" : "text";
    const instructions = role === "refine";
    for (const providerId of providerIdsFor(providers, input, instructions)) {
      const provider = providers.get(providerId);
      for (const field of provider.manifest.selectionFields || []) {
        if (field.inputs !== undefined && !field.inputs.includes(input)) {
          continue;
        }
        if (Array.isArray(field.choices) && field.choices.length > 0) {
          continue;
        }
        const editor = getEditor(selectionEditorKey(role, providerId, field.key));
        editor.Changed.Connect((value) => {
          if (syncing || !editor.Focused()) {
            return;
          }
          updateConfig((config) => {
            config[role].values[field.key] = value;
          });
        });
        editor.FocusChanged.Connect((focused) => {
          if (!focused) {
            syncSelectionEditor(role, providerId, input, field);
          }
        });
      }
    }
  }

  const instructionsEditor = getEditor("refine:instructions");
  instructionsEditor.Changed.Connect((value) => {
    if (syncing || !instructionsEditor.Focused()) {
      return;
    }
    updateConfig((config) => {
      config.refine.instructions = value;
    });
  });
  instructionsEditor.FocusChanged.Connect((focused) => {
    if (!focused) {
      setEditorText(
        instructionsEditor,
        normalizeProcessingConfig(configStore.Get(), providers).refine.instructions
      );
    }
  });

  const contextEditor = getEditor("context");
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

  const minDurationEditor = getEditor("audio:minimum-duration");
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
  const commitMinDuration = () => {
    const normalized = resolveMinimumRecordingDuration(minDurationEditor.Text());
    minDurationStore.Set(normalized);
    setEditorText(minDurationEditor, String(normalized));
  };
  minDurationEditor.FocusChanged.Connect((focused) => {
    if (!focused) {
      commitMinDuration();
    }
  });
  minDurationEditor.Submitted.Connect(() => {
    commitMinDuration();
  });

  configStore.Changed.Connect(() => {
    syncEditors();
    changed.Fire();
  });
  contextStore.Changed.Connect(() => {
    syncEditors();
    changed.Fire();
  });
  audioQualityStore.Changed.Connect(() => {
    changed.Fire();
  });
  minDurationStore.Changed.Connect(() => {
    syncEditors();
    changed.Fire();
  });

  const loadPromise = Promise.resolve()
    .then(() => secretStore.ensureLoaded())
    .catch((error) => {
      onError?.(error);
    });
  loadPromise.then(() => {
    hydrateSecrets();
  });

  function updateConfig(mutator) {
    if (disposed) {
      return;
    }
    const current = normalizeProcessingConfig(configStore.Get(), providers);
    mutator(current);
    const next = normalizeProcessingConfig(current, providers);
    configStore.Set(next);
    syncEditors();
  }

  function getEditor(key) {
    const editor = editors.get(key);
    if (!editor) {
      throw new Error("Missing settings editor: " + key);
    }
    return editor;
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
    if (editor.Focused()) {
      return;
    }
    setEditorText(editor, text);
  }

  function syncProviderEditor(providerId, field) {
    const config = normalizeProcessingConfig(configStore.Get(), providers);
    setEditorIfIdle(
      getEditor(providerEditorKey(providerId, field.key)),
      displayProviderFieldValue(config, providerId, field)
    );
  }

  function syncSelectionEditor(role, providerId, input, field) {
    const config = normalizeProcessingConfig(configStore.Get(), providers);
    setEditorIfIdle(
      getEditor(selectionEditorKey(role, providerId, field.key)),
      selectionDisplayValue(config, role, providerId, input, field)
    );
  }

  function syncEditors() {
    if (disposed) {
      return;
    }
    const config = normalizeProcessingConfig(configStore.Get(), providers);
    for (const [providerId, provider] of providers) {
      for (const field of provider.manifest.fields || []) {
        if (field.type === "secret") {
          continue;
        }
        setEditorIfIdle(
          getEditor(providerEditorKey(providerId, field.key)),
          displayProviderFieldValue(config, providerId, field)
        );
      }
    }
    for (const role of ["primary", "refine"]) {
      const input = role === "primary" ? "audio" : "text";
      const instructions = role === "refine";
      for (const providerId of providerIdsFor(providers, input, instructions)) {
        const provider = providers.get(providerId);
        for (const field of provider.manifest.selectionFields || []) {
          if (field.inputs !== undefined && !field.inputs.includes(input)) {
            continue;
          }
          if (Array.isArray(field.choices) && field.choices.length > 0) {
            continue;
          }
          setEditorIfIdle(
            getEditor(selectionEditorKey(role, providerId, field.key)),
            selectionDisplayValue(config, role, providerId, input, field)
          );
        }
      }
    }
    setEditorIfIdle(getEditor("refine:instructions"), config.refine.instructions);
    setEditorIfIdle(getEditor("context"), String(contextStore.Get() ?? ""));
    setEditorIfIdle(
      getEditor("audio:minimum-duration"),
      String(resolveMinimumRecordingDuration(minDurationStore.Get()))
    );
  }

  function hydrateSecrets() {
    if (disposed) {
      return;
    }
    for (const entry of secretEntries.values()) {
      if (entry.editor.Focused() || entry.timer != null || entry.pending !== undefined) {
        continue;
      }
      const value = secretStore.value(entry.providerId, entry.field.key);
      if (entry.editor.Text() !== value) {
        setEditorText(entry.editor, value);
      }
    }
    changed.Fire();
  }

  function queueSecretSave(entry, value) {
    entry.pending = String(value ?? "");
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
    const chainKey = secretKeyOf(entry.providerId, entry.field.key);
    const previous = secretChains.get(chainKey) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        const ok = await secretStore.set(entry.providerId, entry.field.key, value);
        if (!ok) {
          if (!disposed && !secretErrorShown) {
            secretErrorShown = true;
            toast.Error(
              i18n.T("toast.secretFailed"),
              i18n.T("toast.secretFailed.description")
            );
          }
          return;
        }
        secretErrorShown = false;
        if (!disposed) {
          changed.Fire();
        }
      })
      .catch((error) => {
        onError?.(error);
      });
    secretChains.set(chainKey, next);
  }

  // The page holds live Editor fields. Whole-page view.Memo reuse prevents
  // the host from focusing/typing into those fields in the settings surface,
  // so render fresh nodes on each store/locale/phase change.
  function renderPage() {
    return buildPage();
  }

  function buildPage() {
    const config = normalizeProcessingConfig(configStore.Get(), providers);
    const snapshot = snapshotProcessingConfig(config, providers);
    const secrets = secretStore.snapshot();
    const inspection = inspectProcessing(snapshot, providers, secrets);
    const sections = [
      buildPrimarySection(config, inspection),
      buildRefineSection(config, inspection),
      buildContextSection(config, inspection),
      buildAudioSection(),
    ];
    return ui.col({ key: "toas-settings", w: "full", gap: 32 }, sections);
  }

  function buildPrimarySection(config, inspection) {
    const providerId = config.primary.provider;
    const provider = providers.get(providerId);
    const invalid = invalidPaths(inspection.primary.issues);
    const rows = [];
    rows.push(
      row(
        "toas-primary-provider",
        i18n.T("settings.primary.provider.title"),
        i18n.T("settings.primary.provider.description"),
        selectControl(
          "toas-primary-provider-select",
          i18n.T("settings.primary.provider.title"),
          providerId,
          providerIdsFor(providers, "audio").map((id) => ({
            value: id,
            label: providers.get(id)?.manifest?.label ?? id,
          })),
          (value) => switchProvider("primary", value)
        )
      )
    );

    if (provider) {
      for (const field of provider.manifest.selectionFields || []) {
        if (field.inputs !== undefined && !field.inputs.includes("audio")) {
          continue;
        }
        rows.push(
          buildSelectionRow("primary", providerId, "audio", config, field, invalid)
        );
      }
      for (const field of provider.manifest.fields || []) {
        rows.push(buildProviderFieldRow("primary", providerId, field, invalid));
      }
    }

    const children = [
      ui.settingsList(
        { key: "toas-primary-list", title: i18n.T("settings.primary.title") },
        rows
      ),
    ];
    if (inspection.primary.issues.length > 0) {
      const message = issueMessages(
        inspection.primary.issues,
        providerId,
        "primary",
        "audio"
      );
      children.push(
        callout(
          "toas-primary-callout",
          "warning",
          i18n.T("settings.primary.issues", { message })
        )
      );
    }
    return ui.col({ key: "toas-primary-section", w: "full", gap: 12 }, children);
  }

  function buildRefineSection(config, inspection) {
    const rows = [];
    rows.push(
      row(
        "toas-refine-enabled",
        i18n.T("settings.refine.enable.title"),
        i18n.T("settings.refine.enable.description"),
        ui.switch({
          key: "toas-refine-enabled-switch",
          label: i18n.T("settings.refine.enable.title"),
          checked: config.refine.enabled,
          onChange: (event) => {
            updateConfig((next) => {
              next.refine.enabled = event?.checked === true;
            });
          },
        })
      )
    );

    if (config.refine.enabled) {
      const providerId = config.refine.provider;
      const provider = providers.get(providerId);
      const invalid = invalidPaths(inspection.refine.issues);
      rows.push(
        row(
          "toas-refine-provider",
          i18n.T("settings.refine.provider.title"),
          i18n.T("settings.refine.provider.description"),
          selectControl(
            "toas-refine-provider-select",
            i18n.T("settings.refine.provider.title"),
            providerId,
            providerIdsFor(providers, "text", true).map((id) => ({
              value: id,
              label: providers.get(id)?.manifest?.label ?? id,
            })),
            (value) => switchProvider("refine", value)
          )
        )
      );
      if (provider) {
        for (const field of provider.manifest.selectionFields || []) {
          if (field.inputs !== undefined && !field.inputs.includes("text")) {
            continue;
          }
          rows.push(
            buildSelectionRow("refine", providerId, "text", config, field, invalid)
          );
        }
        if (providerId !== config.primary.provider) {
          for (const field of provider.manifest.fields || []) {
            rows.push(buildProviderFieldRow("refine", providerId, field, invalid));
          }
        }
      }
      rows.push(
        stackedRow(
          "toas-refine-instructions",
          i18n.T("settings.refine.instructions.title"),
          i18n.T("settings.refine.instructions.description"),
          ui.field({
            key: "toas-refine-instructions-field",
            editor: instructionsEditor,
            label: i18n.T("settings.refine.instructions.title"),
            placeholder: i18n.T("settings.refine.instructions.placeholder"),
            multiline: true,
            w: "full",
            minH: 96,
            maxH: 220,
          })
        )
      );
      rows.push(
        row(
          "toas-refine-on-error",
          i18n.T("settings.refine.onError.title"),
          i18n.T("settings.refine.onError.description"),
          selectControl(
            "toas-refine-on-error-select",
            i18n.T("settings.refine.onError.title"),
            config.refine.onError,
            [
              { value: "fallback", label: i18n.T("settings.refine.onError.fallback") },
              { value: "abort", label: i18n.T("settings.refine.onError.abort") },
            ],
            (value) => {
              updateConfig((next) => {
                next.refine.onError = value === "abort" ? "abort" : "fallback";
              });
            }
          )
        )
      );
    }

    const children = [
      ui.settingsList(
        { key: "toas-refine-list", title: i18n.T("settings.refine.title") },
        rows
      ),
    ];
    if (config.refine.enabled && inspection.refine.issues.length > 0) {
      const message = issueMessages(
        inspection.refine.issues,
        config.refine.provider,
        "refine",
        "text"
      );
      children.push(
        callout(
          "toas-refine-callout",
          config.refine.onError === "abort" ? "danger" : "warning",
          i18n.T("settings.refine.issues", { message })
        )
      );
    }
    return ui.col({ key: "toas-refine-section", w: "full", gap: 12 }, children);
  }

  function buildContextSection(config, inspection) {
    const rows = [
      stackedRow(
        "toas-context",
        i18n.T("settings.context.title"),
        i18n.T("settings.context.description"),
        ui.field({
          key: "toas-context-field",
          editor: contextEditor,
          label: i18n.T("settings.context.title"),
          placeholder: i18n.T("settings.context.placeholder"),
          multiline: true,
          w: "full",
          minH: 96,
          maxH: 220,
        })
      ),
    ];
    const contextSupported = Boolean(
      inspection.primary.capabilities?.context ||
        (config.refine.enabled && inspection.refine.capabilities?.context)
    );
    const children = [
      ui.settingsList(
        { key: "toas-context-list", title: i18n.T("settings.context.sectionTitle") },
        rows
      ),
    ];
    if (!contextSupported) {
      children.push(ui.text(i18n.T("settings.context.unused"), NOTE));
    }
    return ui.col({ key: "toas-context-section", w: "full", gap: 12 }, children);
  }

  function buildAudioSection() {
    const quality = resolveAudioQuality(audioQualityStore.Get());
    const rows = [
      row(
        "toas-audio-quality",
        i18n.T("settings.audio.quality.title"),
        i18n.T("settings.audio.quality.description"),
        selectControl(
          "toas-audio-quality-select",
          i18n.T("settings.audio.quality.title"),
          quality,
          AUDIO_QUALITY_IDS.map((id) => ({
            value: id,
            label: i18n.T("settings.audio.quality." + id),
          })),
          (value) => {
            audioQualityStore.Set(resolveAudioQuality(value));
          }
        )
      ),
      row(
        "toas-min-duration",
        i18n.T("settings.audio.minDuration.title"),
        i18n.T("settings.audio.minDuration.description"),
        ui.field({
          key: "toas-min-duration-field",
          editor: minDurationEditor,
          label: i18n.T("settings.audio.minDuration.title"),
          w: 120,
        })
      ),
    ];
    return ui.col({ key: "toas-audio-section", w: "full", gap: 12 }, [
      ui.settingsList(
        { key: "toas-audio-list", title: i18n.T("settings.audio.title") },
        rows
      ),
    ]);
  }

  function buildSelectionRow(role, providerId, input, config, field, invalidPaths) {
    const section = role === "primary" ? "primary" : "refine";
    const id = "toas-" + section + "-" + field.key;
    const label = fieldLabel(field);
    const description = fieldDescription(field);
    const choices = Array.isArray(field.choices) ? field.choices : [];
    const invalid = invalidPaths.has("values." + field.key);
    if (choices.length > 0) {
      const current = String(config[role].values[field.key] ?? field.default ?? "");
      return row(
        id,
        label,
        description,
        selectControl(
          id + "-select",
          label,
          current,
          choices.map((choice) => ({
            value: String(choice.value),
            label: choiceLabel(choice),
          })),
          (value) => {
            updateConfig((next) => {
              next[role].values[field.key] = value;
            });
          }
        )
      );
    }
    return row(
      id,
      label,
      description,
      ui.field({
        key: editorKeyToNodeKey(selectionEditorKey(role, providerId, field.key)),
        editor: getEditor(selectionEditorKey(role, providerId, field.key)),
        label,
        w: FIELD_WIDTH,
        ...(invalid ? { invalid: true } : {}),
      })
    );
  }

  function buildProviderFieldRow(section, providerId, field, invalidPaths) {
    const id = "toas-" + section + "-" + field.key;
    const label = fieldLabel(field);
    const invalid = invalidPaths.has("providers." + providerId + "." + field.key);
    if (field.type === "secret") {
      const configured = secretStore.has(providerId, field.key);
      const description = configured
        ? i18n.T("settings.secret.stored")
        : invalid
          ? i18n.T("settings.secret.missingRequired")
          : i18n.T("settings.secret.missing");
      return row(
        id,
        label,
        description,
        ui.field({
          key: editorKeyToNodeKey(secretEditorKey(providerId, field.key)),
          editor: getEditor(secretEditorKey(providerId, field.key)),
          label,
          placeholder: i18n.T("settings.secret.placeholder"),
          secure: true,
          w: FIELD_WIDTH,
          ...(invalid ? { invalid: true } : {}),
        })
      );
    }
    const description =
      field.type === "url" && field.key === "endpoint"
        ? i18n.T("settings.field.endpoint.description")
        : undefined;
    return row(
      id,
      label,
      description,
      ui.field({
        key: editorKeyToNodeKey(providerEditorKey(providerId, field.key)),
        editor: getEditor(providerEditorKey(providerId, field.key)),
        label,
        placeholder: field.default !== undefined ? String(field.default) : undefined,
        w: FIELD_WIDTH,
        ...(invalid ? { invalid: true } : {}),
      })
    );
  }

  function switchProvider(role, nextProviderId) {
    if (!nextProviderId) {
      return;
    }
    updateConfig((config) => {
      if (config[role].provider === nextProviderId) {
        return;
      }
      switchProcessingProvider(config, role, nextProviderId, providers);
    });
  }

  function fieldLabel(field) {
    const key = FIELD_LABEL_KEYS[field.label];
    return key ? i18n.T(key) : String(field.label ?? "");
  }

  function fieldDescription(field) {
    if (field.key === "thinking") {
      return i18n.T("settings.field.thinking.description");
    }
    return undefined;
  }

  function choiceLabel(choice) {
    const label = String(choice.label ?? choice.value ?? "");
    const key = CHOICE_LABEL_KEYS[label];
    return key ? i18n.T(key) : label;
  }

  function row(id, title, description, control) {
    const props = { id, title };
    if (description !== undefined) {
      props.description = description;
    }
    return ui.settingsRow(props, control);
  }

  function stackedRow(id, title, description, control) {
    const copy = [ui.text(title, ROW_TITLE)];
    if (description) {
      copy.push(ui.text(description, ROW_DESCRIPTION));
    }
    return ui.col({ key: "setting-" + id, w: "full", gap: 12, py: 20 }, [
      ui.col({ w: "full", gap: 4 }, copy),
      control,
    ]);
  }

  function callout(id, tone, message) {
    const danger = tone === "danger";
    return ui.row(
      {
        key: id,
        w: "full",
        gap: 8,
        align: "start",
        px: 12,
        py: 10,
        radius: 6,
        fill: danger ? "status-danger-bg" : "status-warning-bg",
        role: danger ? "alert" : "status",
      },
      [
        ui.icon("circle-exclamation", {
          size: 16,
          color: danger ? "status-danger" : "status-warning",
          shrink: false,
        }),
        ui.text(message, CALLOUT_TEXT),
      ]
    );
  }

  function selectControl(key, label, value, options, onChange) {
    const selected = options.find((option) => option.value === value) ?? options[0];
    const shown = selected ? selected.label : "";
    return ui.row(
      {
        key,
        role: "button",
        label,
        h: 24,
        py: 4,
        pl: 8,
        pr: 4,
        gap: 4,
        radius: 4,
        align: "center",
        hover: "surface-hover",
        press: "surface-press",
        hoverTransition: "instant",
        shrink: true,
        minW: 0,
        maxW: FIELD_WIDTH,
        menuTrigger: true,
        onPress: async () => {
          const picked = await menu.OpenAsync({
            anchorKey: key,
            label,
            align: "end",
            minWidth: 160,
            items: options.map((option) => ({
              id: option.value,
              title: option.label,
              checked: option.value === value,
            })),
          });
          if (typeof picked === "string" && picked !== value) {
            onChange(picked);
          }
        },
      },
      [
        ui.text(shown, {
          size: 13,
          weight: "medium",
          lineHeight: 16,
          color: "text-chrome",
          truncate: true,
          shrink: true,
          minW: 0,
        }),
        ui.icon("select-chevron", { size: 16, color: "icon-weak" }),
      ]
    );
  }

  function invalidPaths(issues) {
    const paths = new Set();
    for (const issue of issues || []) {
      if (issue && typeof issue === "object" && typeof issue.path === "string") {
        paths.add(issue.path);
      }
    }
    return paths;
  }

  function issueMessages(issues, providerId, role, input) {
    const provider = providers.get(providerId);
    const messages = [];
    const seen = new Set();
    for (const issue of issues || []) {
      const message = describeIssue(issue, provider, providerId, role, input);
      if (!message || seen.has(message)) {
        continue;
      }
      seen.add(message);
      messages.push(message);
      if (messages.length >= 3) {
        break;
      }
    }
    return messages.join(" ");
  }

  function describeIssue(issue, provider, providerId, role, input) {
    const providerLabel = provider?.manifest?.label ?? providerId ?? "";
    if (!issue || typeof issue !== "object") {
      return i18n.T("settings.issues.check", { provider: providerLabel });
    }
    const code = typeof issue.code === "string" ? issue.code : "";
    const path = typeof issue.path === "string" ? issue.path : "";
    let field = null;
    if (path.startsWith("providers.") && provider) {
      const key = path.split(".").pop();
      field = (provider.manifest.fields || []).find((item) => item.key === key) || null;
    } else if (path.startsWith("values.") && provider) {
      const key = path.slice("values.".length);
      const fields = provider.manifest.selectionFields || [];
      field =
        fields.find(
          (item) =>
            item.key === key &&
            (item.inputs === undefined || item.inputs.includes(input))
        ) ||
        fields.find((item) => item.key === key) ||
        null;
    }
    if (code === "required") {
      if (field) {
        return i18n.T("settings.issues.required", {
          provider: providerLabel,
          field: fieldLabel(field),
        });
      }
      return i18n.T("settings.issues.incomplete", { provider: providerLabel });
    }
    if (code === "invalid" && field) {
      if (field.key === "endpoint") {
        return i18n.T("settings.issues.endpointInvalid", { provider: providerLabel });
      }
      return i18n.T("settings.issues.invalid", {
        provider: providerLabel,
        field: fieldLabel(field),
      });
    }
    return i18n.T("settings.issues.check", { provider: providerLabel });
  }

  function dispose() {
    disposed = true;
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

  const entries = [
    { id: "toas-primary-provider", title: i18n.T("settings.primary.provider.title"), keywords: "provider primary transcription" },
    { id: "toas-primary-model", title: i18n.T("settings.field.model"), keywords: "model primary" },
    { id: "toas-primary-endpoint", title: i18n.T("settings.field.endpoint"), keywords: "endpoint url primary" },
    { id: "toas-primary-key", title: i18n.T("settings.field.apiKey"), keywords: "api key secret primary" },
    { id: "toas-refine-enabled", title: i18n.T("settings.refine.enable.title"), keywords: "refine" },
    { id: "toas-refine-provider", title: i18n.T("settings.refine.provider.title"), keywords: "refine provider" },
    { id: "toas-refine-model", title: i18n.T("settings.field.model"), keywords: "refine model" },
    { id: "toas-refine-instructions", title: i18n.T("settings.refine.instructions.title"), keywords: "refine instructions" },
    { id: "toas-refine-on-error", title: i18n.T("settings.refine.onError.title"), keywords: "refine failure fallback abort" },
    { id: "toas-context", title: i18n.T("settings.context.title"), keywords: "context terms names background" },
    { id: "toas-audio-quality", title: i18n.T("settings.audio.quality.title"), keywords: "audio quality sample rate" },
    { id: "toas-min-duration", title: i18n.T("settings.audio.minDuration.title"), keywords: "recording minimum duration" },
  ];

  return {
    spec() {
      return {
        id: SETTINGS_PAGE_ID,
        title: i18n.T("settings.title"),
        description: i18n.T("settings.description"),
        icon: "mic",
        entries,
        render: renderPage,
      };
    },
    hydrateSecrets,
    dispose,
  };

  function displayProviderFieldValue(config, providerId, field) {
    const stored = config.providers?.[providerId]?.[field.key];
    if (stored != null && !(field.type === "url" && !String(stored).trim())) {
      return String(stored);
    }
    return field.default !== undefined ? String(field.default) : "";
  }

  function selectionDisplayValue(config, role, providerId, input, field) {
    if (config[role].provider === providerId) {
      return String(config[role].values[field.key] ?? field.default ?? "");
    }
    const remembered = config.selectionValues[role]?.[providerId];
    if (remembered && remembered[field.key] != null) {
      return String(remembered[field.key]);
    }
    const defaults = providers.get(providerId)?.manifest?.defaults?.[input] || {};
    return String(field.default ?? defaults[field.key] ?? "");
  }
}

function secretKeyOf(providerId, fieldKey) {
  return providerId + ":" + fieldKey;
}

function providerEditorKey(providerId, fieldKey) {
  return "provider:" + providerId + ":" + fieldKey;
}

function secretEditorKey(providerId, fieldKey) {
  return "secret:" + providerId + ":" + fieldKey;
}

function selectionEditorKey(role, providerId, fieldKey) {
  return "selection:" + role + ":" + providerId + ":" + fieldKey;
}

function editorKeyToNodeKey(key) {
  return "editor-" + key.replace(/[^A-Za-z0-9_-]/g, "-");
}