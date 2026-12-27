// Stable Core/provider error categories to localized user-facing copy.
const FAILURE_KEYS = Object.freeze({
  "no-text": "failure.noText",
  configuration: "failure.configuration",
  authentication: "failure.authentication",
  "not-found": "failure.notFound",
  network: "failure.network",
  timeout: "failure.timeout",
  "rate-limited": "failure.rateLimited",
  quota: "failure.quota",
  service: "failure.service",
  "invalid-response": "failure.invalidResponse",
  recording: "failure.recording",
  unknown: "failure.unknown",
});

const SETTINGS_CATEGORIES = new Set(["configuration", "authentication", "not-found"]);

export function presentationCategory(error, stage = null) {
  if (error?.category) {
    return String(error.category);
  }
  if (stage === "recording" || error?.stage === "recording") {
    return "recording";
  }
  if (stage === "configuration" || error?.stage === "configuration") {
    return "configuration";
  }
  if (error?.message === "No speech was recognized") {
    return "no-text";
  }
  return "unknown";
}

// Returns null for cancellations (quiet by design) and falls back to the
// generic failure copy for unknown categories.
export function presentFailure(error, stage, i18n) {
  const category = presentationCategory(error, stage);
  if (category === "cancelled") {
    return null;
  }
  const base = FAILURE_KEYS[category] ?? FAILURE_KEYS.unknown;
  return {
    category,
    title: i18n.T(base + ".title"),
    description: i18n.T(base + ".guidance"),
    settingsAction: SETTINGS_CATEGORIES.has(category),
  };
}
