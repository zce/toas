// Verifies one configured step by calling its real Core Processor once,
// mirroring the GNOME host's connection check through OpenCode's Http service.

import { runConnectionStep } from "../../core/process.js";
import { createAudioInput, createSilentWav } from "./audio.js";
import { snapshotProcessingConfig } from "./config.js";

export const CONNECTION_TEST_TIMEOUT_MS = 10000;

export async function testConnection({ config, providers, secrets, transport, role, signal = null }) {
  const coreConfig = snapshotProcessingConfig(config, providers);
  await runConnectionStep({
    role,
    config: coreConfig,
    providers,
    secrets,
    signal,
    runtime: {
      transport: {
        send: (request, sig) => transport.send(request, sig, CONNECTION_TEST_TIMEOUT_MS),
      },
      clock: { now: () => Date.now() },
    },
    audioInput: createAudioInput(createSilentWav(16000, 250), { fallbackSampleRate: 16000 }).audio,
  });
}
