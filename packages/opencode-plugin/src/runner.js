// Runs one voice input through the shared Core using plugin-owned runtime
// seams: OpenCode Http as transport, Date.now clock, role timeouts, and the
// plugin's cancellation signal.

import { process as runCoreProcess } from "../../core/process.js";
import { createAudioInput } from "./audio.js";
import { DEFAULT_ROLE_TIMEOUTS } from "./constants.js";

export function createProcessorRunner({
  providers,
  transport,
  clock = { now: () => Date.now() },
  timeouts = DEFAULT_ROLE_TIMEOUTS,
  runCore = runCoreProcess,
}) {
  return {
    async run({ config, audioBytes, sampleRate, context, secrets, signal, onStage = null }) {
      const { audio } = createAudioInput(audioBytes, { fallbackSampleRate: sampleRate });
      return await runCore({
        config,
        audio,
        context: context ?? { text: "" },
        secrets,
        runtime: {
          transport,
          clock,
          timeoutMsByRole: {
            primary: timeouts.primary,
            refine: timeouts.refine,
          },
        },
        signal,
        providers,
        onStage,
      });
    },
  };
}
