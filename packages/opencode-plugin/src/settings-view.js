// Stateless Settings page tree rendering. Ownership of state, editors, and
// persistence stays in settings.js; this module renders layout, localized
// labels and placeholders, validation callouts, and controls from live state.

import { AUDIO_QUALITY_IDS } from "./audio.js";
import { providerIdsFor, refineProviderIdFor } from "./config.js";
import {
  choiceLabel,
  connectionStatusText,
  contextUsageKey,
  fieldLabel,
  hasChoices,
  invalidPaths,
  issueMessages,
  selectionFieldsFor,
} from "./settings-model.js";

const FIELD_WIDTH = 220;
const CONTEXT_FIELD_HEIGHT = Object.freeze({ minH: 200, maxH: 400 });
const INSTRUCTIONS_FIELD_HEIGHT = Object.freeze({ minH: 240, maxH: 480 });

const ROW_TITLE = Object.freeze({
  size: 13, weight: "medium", lineHeight: 16, tracking: -0.04, color: "text-chrome", wrap: true,
});
const ROW_DESCRIPTION = Object.freeze({
  size: 13, weight: "regular", lineHeight: 18, color: "text-muted", wrap: true,
});
const CALLOUT_TEXT = Object.freeze({
  size: 13, weight: "regular", lineHeight: 18, color: "text-chrome", wrap: true, grow: 1, shrink: true, minW: 0,
});
const SELECT_TRIGGER = Object.freeze({
  role: "button", h: 24, py: 4, pl: 8, pr: 4, gap: 4, radius: 4, align: "center",
  hover: "surface-hover", press: "surface-press", hoverTransition: "instant",
  shrink: true, minW: 0, maxW: FIELD_WIDTH, menuTrigger: true,
});
const SELECT_LABEL = Object.freeze({
  size: 13, weight: "medium", lineHeight: 16, color: "text-chrome", truncate: true, shrink: true, minW: 0,
});

export function createSettingsView({ ui, i18n, menu, providers }) {
  const audioProviderIds = providerIdsFor(providers, "audio");
  const refineProviderId = refineProviderIdFor(providers);
  const refineProvider = providers.get(refineProviderId);
  const refineFields = refineProvider?.manifest?.fields || [];
  const refineUrlField = refineFields.find((field) => field.type === "url") || null;
  const refineSelectionFields = selectionFieldsFor(refineProvider, "text");
  const refineModelField = refineSelectionFields.find((field) => field.key === "model") || null;
  const refineReasoningField =
    refineSelectionFields.find((field) => field.key === "reasoningEffort") || null;

  function render({ config, inspection, connection, audioQuality, secretConfigured, editors, actions }) {
    return ui.col({ key: "toas-settings", w: "full", gap: 32 }, [
      transcriptionSection({ config, inspection, connection, secretConfigured, editors, actions }),
      contextSection({ config, inspection, editors }),
      refineSection({ config, inspection, connection, secretConfigured, editors, actions }),
      recordingSection({ audioQuality, editors, actions }),
    ]);
  }

  function transcriptionSection({ config, inspection, connection, secretConfigured, editors, actions }) {
    const providerId = config.transcription.provider;
    const provider = providers.get(providerId);
    const invalid = invalidPaths(inspection.primary.issues);
    const rows = [
      selectRow(
        "toas-transcription-provider",
        i18n.T("settings.transcription.provider.title"),
        i18n.T("settings.transcription.provider.description"),
        providerId,
        audioProviderIds.map((id) => ({
          value: id,
          label: providers.get(id)?.manifest?.label ?? id,
        })),
        actions.switchProvider
      ),
    ];

    if (provider) {
      const fields = provider.manifest.fields || [];
      const selectionFields = selectionFieldsFor(provider, "audio");
      const modelField = selectionFields.find((field) => field.key === "model");
      const orderedSelection = modelField
        ? [modelField, ...selectionFields.filter((field) => field !== modelField)]
        : selectionFields;
      rows.push(
        ...fields
          .filter((field) => field.type === "secret")
          .map((field) => secretRow("transcription", providerId, field, invalid, secretConfigured, editors)),
        ...orderedSelection.map((field) =>
          transcriptionSelectionRow({ config, providerId, provider, field, invalid, editors, actions })
        ),
        ...fields
          .filter((field) => field.type !== "secret")
          .map((field) => transcriptionFieldRow({ providerId, field, invalid, editors })),
        connectionRow("primary", "toas-transcription-connection", connection, actions)
      );
    }

    const children = [
      ui.settingsList(
        { key: "toas-transcription-list", title: i18n.T("settings.transcription.title") },
        rows
      ),
    ];
    if (inspection.primary.issues.length > 0) {
      const message = issueMessages(inspection.primary.issues, { provider, providerId, i18n });
      children.push(
        callout(
          "toas-transcription-callout",
          "warning",
          i18n.T("settings.transcription.issues", { message })
        )
      );
    }
    return ui.col({ key: "toas-transcription-section", w: "full", gap: 12 }, children);
  }

  function contextSection({ config, inspection, editors }) {
    const primaryUsesContext = Boolean(inspection.primary.capabilities?.context);
    const refineEnabled = Boolean(config.refine.enabled);
    const refineUsesContext = Boolean(refineEnabled && inspection.refine.capabilities?.context);
    const status = i18n.T(
      contextUsageKey({ primaryUsesContext, refineEnabled, refineUsesContext })
    );
    return ui.col({ key: "toas-context-section", w: "full", gap: 12 }, [
      ui.settingsList(
        { key: "toas-context-list", title: i18n.T("settings.context.title") },
        [
          stackedRow(
            "toas-context",
            null,
            status,
            editorField("toas-context", i18n.T("settings.context.title"), editors.context, {
              placeholder: i18n.T("settings.context.placeholder"),
              multiline: true,
              height: CONTEXT_FIELD_HEIGHT,
            })
          ),
        ]
      ),
    ]);
  }

  function refineSection({ config, inspection, connection, secretConfigured, editors, actions }) {
    const rows = [
      row(
        "toas-refine-enabled",
        i18n.T("settings.refine.enable.title"),
        i18n.T("settings.refine.enable.description"),
        ui.switch({
          key: "toas-refine-enabled-switch",
          label: i18n.T("settings.refine.enable.title"),
          checked: config.refine.enabled,
          onChange: (event) => actions.updateRefine({ enabled: event?.checked === true }),
        })
      ),
    ];

    if (config.refine.enabled && refineProvider) {
      const invalid = invalidPaths(inspection.refine.issues);
      if (refineUrlField) {
        rows.push(
          editorRow(
            "toas-refine-base-url",
            fieldLabel(refineUrlField, i18n),
            editors.refine.baseUrl,
            {
              placeholder: "https://api.openai.com/v1",
              invalid: invalid.has("providers." + refineProviderId + "." + refineUrlField.key),
            }
          )
        );
      }
      rows.push(
        ...refineFields
          .filter((field) => field.type === "secret")
          .map((field) => secretRow("refine", refineProviderId, field, invalid, secretConfigured, editors))
      );
      if (refineModelField) {
        rows.push(
          editorRow("toas-refine-model", fieldLabel(refineModelField, i18n), editors.refine.model, {
            placeholder: i18n.T("settings.refine.model.placeholder"),
            invalid: invalid.has("values.model"),
          })
        );
      }
      rows.push(connectionRow("refine", "toas-refine-connection", connection, actions));
      rows.push(
        stackedRow(
          "toas-refine-instructions",
          i18n.T("settings.refine.instructions.title"),
          i18n.T("settings.refine.instructions.description"),
          editorField(
            "toas-refine-instructions",
            i18n.T("settings.refine.instructions.title"),
            editors.refine.instructions,
            {
              placeholder: i18n.T("settings.refine.instructions.placeholder"),
              multiline: true,
              height: INSTRUCTIONS_FIELD_HEIGHT,
            }
          )
        )
      );
      if (hasChoices(refineReasoningField)) {
        const label = fieldLabel(refineReasoningField, i18n);
        rows.push(
          selectRow(
            "toas-refine-reasoning",
            label,
            i18n.T("settings.field.reasoning.description"),
            config.refine.reasoningEffort,
            refineReasoningField.choices.map((choice) => ({
              value: String(choice.value),
              label: choiceLabel(choice, i18n),
            })),
            (value) =>
              actions.updateRefine({
                reasoningEffort: value === "none" ? "none" : "default",
              })
          )
        );
      }
      const onErrorLabel = i18n.T("settings.refine.onError.title");
      rows.push(
        selectRow(
          "toas-refine-on-error",
          onErrorLabel,
          i18n.T("settings.refine.onError.description"),
          config.refine.onError,
          [
            { value: "fallback", label: i18n.T("settings.refine.onError.fallback") },
            { value: "abort", label: i18n.T("settings.refine.onError.abort") },
          ],
          (value) => actions.updateRefine({ onError: value === "abort" ? "abort" : "fallback" })
        )
      );
    }

    const children = [
      ui.settingsList({ key: "toas-refine-list", title: i18n.T("settings.refine.title") }, rows),
    ];
    if (config.refine.enabled && inspection.refine.issues.length > 0) {
      const message = issueMessages(inspection.refine.issues, {
        provider: refineProvider,
        providerId: refineProviderId,
        i18n,
      });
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

  function recordingSection({ audioQuality, editors, actions }) {
    return ui.col({ key: "toas-recording-section", w: "full", gap: 12 }, [
      ui.settingsList(
        { key: "toas-recording-list", title: i18n.T("settings.audio.title") },
        [
          selectRow(
            "toas-audio-quality",
            i18n.T("settings.audio.quality.title"),
            i18n.T("settings.audio.quality.description"),
            audioQuality,
            AUDIO_QUALITY_IDS.map((id) => ({
              value: id,
              label: i18n.T("settings.audio.quality." + id),
            })),
            actions.setAudioQuality
          ),
          editorRow(
            "toas-min-duration",
            i18n.T("settings.audio.minDuration.title"),
            editors.minDuration,
            {
              description: i18n.T("settings.audio.minDuration.description"),
              width: 120,
            }
          ),
        ]
      ),
    ]);
  }

  function transcriptionSelectionRow({
    config,
    providerId,
    provider,
    field,
    invalid,
    editors,
    actions,
  }) {
    const id = "toas-transcription-" + field.key;
    const label = fieldLabel(field, i18n);
    const defaults = provider.manifest.defaults?.audio || {};
    if (hasChoices(field)) {
      const current = String(
        config.transcription.providers[providerId]?.[field.key] ??
          field.default ??
          defaults[field.key] ??
          ""
      );
      return selectRow(
        id,
        label,
        undefined,
        current,
        field.choices.map((choice) => ({
          value: String(choice.value),
          label: choiceLabel(choice, i18n),
        })),
        (value) => actions.updateTranscription(providerId, field.key, value)
      );
    }
    const defaultValue = field.default ?? defaults[field.key];
    return editorRow(
      id,
      label,
      editors.transcription(providerId, field.key),
      {
        placeholder: defaultValue !== undefined ? String(defaultValue) : undefined,
        invalid: invalid.has("values." + field.key),
      }
    );
  }

  function transcriptionFieldRow({ providerId, field, invalid, editors }) {
    return editorRow(
      "toas-transcription-" + field.key,
      fieldLabel(field, i18n),
      editors.transcription(providerId, field.key),
      {
        description:
          field.type === "url" && field.key === "endpoint" && field.default !== undefined
            ? i18n.T("settings.field.endpoint.description")
            : undefined,
        placeholder: field.default !== undefined ? String(field.default) : undefined,
        invalid: invalid.has("providers." + providerId + "." + field.key),
      }
    );
  }

  function secretRow(section, providerId, field, invalid, secretConfigured, editors) {
    const id = "toas-" + section + "-" + field.key;
    const fieldInvalid = invalid.has("providers." + providerId + "." + field.key);
    const description = secretConfigured(providerId, field.key)
      ? i18n.T("settings.secret.stored")
      : fieldInvalid
        ? i18n.T("settings.secret.missingRequired")
        : i18n.T("settings.secret.missing");
    return editorRow(id, fieldLabel(field, i18n), editors.secret(providerId, field.key), {
      description,
      placeholder: i18n.T("settings.secret.placeholder"),
      secure: true,
      invalid: fieldInvalid,
    });
  }

  function connectionRow(role, id, connection, actions) {
    const state = connection[role];
    const running = state.status === "running";
    return row(
      id,
      i18n.T("settings.connection.title"),
      connectionStatusText(state, i18n),
      ui.button({
        key: id + "-test",
        text: i18n.T("settings.connection.test"),
        size: "small",
        variant: "neutral",
        loading: running,
        disabled: running,
        onPress: () => actions.testConnection(role),
      })
    );
  }

  function editorField(id, label, editor, options = {}) {
    const {
      placeholder,
      secure = false,
      multiline = false,
      height = null,
      invalid = false,
      width = FIELD_WIDTH,
    } = options;
    const props = { key: id + "-field", editor, label, w: multiline ? "full" : width };
    if (placeholder !== undefined) {
      props.placeholder = placeholder;
    }
    if (secure) {
      props.secure = true;
    }
    if (multiline) {
      props.multiline = true;
      Object.assign(props, height);
    }
    if (invalid) {
      props.invalid = true;
    }
    return ui.field(props);
  }

  function editorRow(id, label, editor, options = {}) {
    return row(id, label, options.description, editorField(id, label, editor, options));
  }

  function selectRow(id, label, description, value, options, onChange) {
    return row(id, label, description, selectControl(id + "-select", label, value, options, onChange));
  }

  function row(id, title, description, control) {
    const props = { id, title };
    if (description !== undefined) {
      props.description = description;
    }
    return ui.settingsRow(props, control);
  }

  function stackedRow(id, title, description, control) {
    const copy = [];
    if (title) {
      copy.push(ui.text(title, ROW_TITLE));
    }
    if (description) {
      copy.push(ui.text(description, ROW_DESCRIPTION));
    }
    return ui.col({ key: "setting-" + id, w: "full", gap: 12, py: 20 }, [
      ...(copy.length > 0 ? [ui.col({ w: "full", gap: 4 }, copy)] : []),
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
    return ui.row(
      {
        ...SELECT_TRIGGER,
        key,
        label,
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
        ui.text(selected ? selected.label : "", SELECT_LABEL),
        ui.icon("select-chevron", { size: 16, color: "icon-weak" }),
      ]
    );
  }

  return { render };
}
