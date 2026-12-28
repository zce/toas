// Product processing configuration, normalized from Store data and Provider
// manifests. Shared product rules live in Core; this host adds no GSettings or
// environment fallbacks (the plugin has no process access).

import { normalizeProcessingConfig, toCoreConfig } from "../../core/config.js";
import { resolveSelection } from "../../core/process.js";

export {
  DEFAULT_REFINE_INSTRUCTIONS,
  REFINE_PROVIDER_ID,
  normalizeProcessingConfig,
  providerIdsFor,
  refineProviderIdFor,
  selectTranscriptionProvider,
  toCoreConfig,
} from "../../core/config.js";
export { inspectProcessingSteps as inspectProcessing } from "../../core/process.js";

export function snapshotProcessingConfig(storedOrConfig, providerRegistry) {
  return toCoreConfig(normalizeProcessingConfig(storedOrConfig, providerRegistry), providerRegistry);
}

export function primaryReady(coreConfig, providerRegistry, secrets = {}) {
  try {
    resolveSelection({
      providers: providerRegistry,
      selection: coreConfig.primary,
      providerValues: coreConfig.providers?.[coreConfig.primary?.provider] || {},
      role: "primary",
      secrets,
    });
    return true;
  } catch {
    return false;
  }
}
