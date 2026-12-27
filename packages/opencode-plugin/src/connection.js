// Verifies one configured step by calling its real Core Processor once,
// mirroring the GNOME host's connection check through OpenCode's Http service.

import { createProcessor, processingError, resolveSelection } from "../../core/process.js";
import { createAudioInput, createSilentWav } from "./audio.js";
import { snapshotProcessingConfig } from "./config.js";

export const CONNECTION_TEST_TIMEOUT_MS = 10000;

export async function testConnection({ config, providers, secrets, transport, role, signal = null }) {
  if (role !== "primary" && role !== "refine") {
    throw processingError("configuration", `Unknown connection test role: ${String(role)}`);
  }
  const coreConfig = snapshotProcessingConfig(config, providers);
  if (role === "refine" && !coreConfig.refine.enabled) {
    throw processingError("configuration", "Enable Refine first.");
  }

  const selection =
    role === "primary"
      ? coreConfig.primary
      : { provider: coreConfig.refine.provider, values: coreConfig.refine.values };
  const resolved = resolveSelection({
    providers,
    selection,
    providerValues: coreConfig.providers?.[selection.provider] || {},
    role,
    secrets,
  });

  const processor = createProcessor({
    resolved,
    secrets,
    runtime: {
      transport: {
        send: (request, signal) => transport.send(request, signal, CONNECTION_TEST_TIMEOUT_MS),
      },
      clock: { now: () => Date.now() },
    },
  });

  const input =
    role === "primary"
      ? createAudioInput(createSilentWav(16000, 250), { fallbackSampleRate: 16000 }).audio
      : { kind: "text", text: "Reply with OK." };

  try {
    await processor.process({
      input,
      context: { text: "" },
      instructions: role === "refine" ? coreConfig.refine.instructions || "" : null,
      signal,
    });
  } catch (error) {
    // Silent audio legitimately produces no speech; refine must return text.
    if (role === "primary" && error?.category === "no-text") {
      return;
    }
    throw error;
  }
}
