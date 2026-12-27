// Pure Settings view-model helpers: field and choice labels, capability-
// driven Context copy, connection status, validation messages, and the
// search-entry index. No UI or host imports.

import { presentFailure } from "./feedback.js";

const FIELD_LABEL_KEYS = Object.freeze({
  Model: "settings.field.model",
  Language: "settings.field.language",
  Endpoint: "settings.field.endpoint",
  "API key": "settings.field.apiKey",
  "Base URL": "settings.field.baseUrl",
  Reasoning: "settings.field.reasoning",
});

const CHOICE_LABEL_KEYS = Object.freeze({
  Off: "settings.choice.off",
  "Provider default": "settings.choice.default",
});

export function fieldLabel(field, i18n) {
  const key = FIELD_LABEL_KEYS[field?.label];
  return key ? i18n.T(key) : String(field?.label ?? "");
}

export function choiceLabel(choice, i18n) {
  const label = String(choice?.label ?? choice?.value ?? "");
  const key = CHOICE_LABEL_KEYS[label];
  return key ? i18n.T(key) : label;
}

export function contextUsageKey({ primaryUsesContext, refineEnabled, refineUsesContext }) {
  if (primaryUsesContext && refineUsesContext) return "settings.context.usage.both";
  if (primaryUsesContext) return "settings.context.usage.transcription";
  if (refineUsesContext) return "settings.context.usage.refineOnly";
  return refineEnabled ? "settings.context.usage.noneProviders" : "settings.context.usage.none";
}

export function connectionStatusText(state, i18n) {
  switch (state?.status) {
    case "running":
      return i18n.T("settings.connection.testing");
    case "ok":
      return i18n.T("settings.connection.success");
    case "error": {
      const presentation = presentFailure(state.error, null, i18n);
      return presentation
        ? presentation.title + " — " + presentation.description
        : i18n.T("failure.unknown.title");
    }
    default:
      return i18n.T("settings.connection.description");
  }
}

export function issueMessages(issues, { provider, providerId, i18n, maxItems = 3 }) {
  const messages = [];
  const seen = new Set();
  for (const issue of issues || []) {
    const message = describeIssue(issue, provider, providerId, i18n);
    if (!message || seen.has(message)) {
      continue;
    }
    seen.add(message);
    messages.push(message);
    if (messages.length >= maxItems) {
      break;
    }
  }
  return messages.join(" ");
}

export function selectionFieldsFor(provider, input) {
  return (provider?.manifest?.selectionFields || []).filter(
    (field) => field.inputs === undefined || field.inputs.includes(input)
  );
}

export function hasChoices(field) {
  return Array.isArray(field?.choices) && field.choices.length > 0;
}

export function invalidPaths(issues) {
  const paths = new Set();
  for (const issue of issues || []) {
    if (issue && typeof issue === "object" && typeof issue.path === "string") {
      paths.add(issue.path);
    }
  }
  return paths;
}

export function transcriptionProviderDisplay(config, providerId, field) {
  const stored = config.transcription.providers[providerId]?.[field.key];
  if (stored != null && !(field.type === "url" && !String(stored).trim())) {
    return String(stored);
  }
  return field.default !== undefined ? String(field.default) : "";
}

export function transcriptionSelectionDisplay(config, providerId, field, provider) {
  const entry = config.transcription.providers[providerId];
  if (entry && entry[field.key] != null) {
    return String(entry[field.key]);
  }
  const defaults = provider?.manifest?.defaults?.audio || {};
  return String(field.default ?? defaults[field.key] ?? "");
}

export function createSettingsEntries(i18n) {
  const entry = (id, titleKey, keywords) => ({ id, title: i18n.T(titleKey), keywords });
  return [
    entry("toas-transcription-provider", "settings.transcription.provider.title", "provider transcription"),
    entry("toas-transcription-key", "settings.field.apiKey", "api key secret transcription"),
    entry("toas-transcription-model", "settings.field.model", "model transcription"),
    entry("toas-transcription-language", "settings.field.language", "language transcription"),
    entry("toas-transcription-endpoint", "settings.field.endpoint", "endpoint url transcription"),
    entry("toas-transcription-connection", "settings.connection.title", "connection test transcription"),
    entry("toas-context", "settings.context.title", "context terms names background"),
    entry("toas-refine-enabled", "settings.refine.enable.title", "refine"),
    entry("toas-refine-base-url", "settings.field.baseUrl", "refine base url endpoint"),
    entry("toas-refine-key", "settings.field.apiKey", "refine api key secret"),
    entry("toas-refine-model", "settings.field.model", "refine model"),
    entry("toas-refine-connection", "settings.connection.title", "refine connection test"),
    entry("toas-refine-instructions", "settings.refine.instructions.title", "refine instructions"),
    entry("toas-refine-reasoning", "settings.field.reasoning", "refine reasoning thinking"),
    entry("toas-refine-on-error", "settings.refine.onError.title", "refine failure fallback abort"),
    entry("toas-audio-quality", "settings.audio.quality.title", "audio quality sample rate"),
    entry("toas-min-duration", "settings.audio.minDuration.title", "recording minimum duration"),
  ];
}

function describeIssue(issue, provider, providerId, i18n) {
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
    field = (provider.manifest.selectionFields || []).find((item) => item.key === key) || null;
  }
  if (code === "required") {
    if (field) {
      return i18n.T("settings.issues.required", {
        provider: providerLabel,
        field: fieldLabel(field, i18n),
      });
    }
    return i18n.T("settings.issues.incomplete", { provider: providerLabel });
  }
  if (code === "invalid" && field) {
    if (
      field.key === "endpoint" &&
      /must use https\b/i.test(String(issue.message ?? ""))
    ) {
      return i18n.T("settings.issues.endpointInvalid", { provider: providerLabel });
    }
    return i18n.T("settings.issues.invalid", {
      provider: providerLabel,
      field: fieldLabel(field, i18n),
    });
  }
  return i18n.T("settings.issues.check", { provider: providerLabel });
}
