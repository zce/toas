// Context is the single Core input shared by every provider that supports it.
// Today the plugin combines the user's saved Context text with the reserved
// session-context seam below; future session extraction plugs into
// resolveSessionContext without changing the Controller or Core contract.

export function resolveContext({ configuredText = "", sessionContext = null } = {}) {
  const sections = [];
  const configured = normalizeText(configuredText);
  if (configured) {
    sections.push(configured);
  }
  const session = normalizeSessionContext(sessionContext);
  if (session) {
    sections.push(session);
  }
  return { text: sections.join("\n\n") };
}

// Reserved extension point for deriving reference text from the OpenCode
// session (for example Sessions.Routed() and Timeline.Turns()). It returns
// no session context in v1 and never performs an extra LLM call.
export function resolveSessionContext(_input) {
  return null;
}

function normalizeSessionContext(value) {
  if (typeof value === "string") {
    return normalizeText(value);
  }
  if (Array.isArray(value)) {
    return value.map(normalizeText).filter(Boolean).join("\n\n");
  }
  if (value && typeof value === "object" && typeof value.text === "string") {
    return normalizeText(value.text);
  }
  return "";
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}
