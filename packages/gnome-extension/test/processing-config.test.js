// Processing configuration persistence: defaults, normalization,
// transcription provider switching, secrets, and Core projection.

import {
  DEFAULT_REFINE_INSTRUCTIONS,
  normalizeProcessingConfig,
  readProcessingConfig,
  readProviderSecret,
  REFINE_PROVIDER_ID,
  selectTranscriptionProvider,
  snapshotProcessingConfig,
  snapshotProviderSecrets,
  writeProcessingConfig,
  writeProviderSecret
} from '../host/config.js'
import { providers } from '../core/providers/registry.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

class FakeSettings {
  constructor(text = '{}', secrets = {}) {
    this.text = text
    this.secrets = { ...secrets }
  }
  get_string(key) {
    if (key !== 'processing-config') {
      throw new Error(`unexpected key ${key}`)
    }
    return this.text
  }
  set_string(key, value) {
    if (key !== 'processing-config') {
      throw new Error(`unexpected key ${key}`)
    }
    this.text = value
  }
  get_value(key) {
    if (key !== 'provider-secrets') {
      throw new Error(`unexpected key ${key}`)
    }
    const snapshot = { ...this.secrets }
    return { deep_unpack: () => snapshot }
  }
  set_value(key, variant) {
    if (key !== 'provider-secrets') {
      throw new Error(`unexpected key ${key}`)
    }
    this.secrets = { ...variant.deep_unpack() }
  }
}

test('empty persistence gets clean defaults for Transcription and Refine', () => {
  const config = normalizeProcessingConfig({}, providers)
  expectEqual(config.transcription.provider, 'qwen')
  expectEqual(config.transcription.providers.qwen.model, 'qwen-audio-3.1-asr-flash')
  expectEqual(config.refine.enabled, false)
  expectEqual(config.refine.baseUrl, '')
  expectEqual(config.refine.model, '')
  expectEqual(config.refine.reasoningEffort, 'default')
  expectEqual(config.refine.onError, 'fallback')
  expectEqual(config.refine.instructions, DEFAULT_REFINE_INSTRUCTIONS)
  expectTruthy(DEFAULT_REFINE_INSTRUCTIONS.includes('within otherwise meaningful speech'))
  expectTruthy(DEFAULT_REFINE_INSTRUCTIONS.includes('Preserve standalone interjections or acknowledgements'))
  expectTruthy(DEFAULT_REFINE_INSTRUCTIONS.includes('Use paragraph breaks when the speaker clearly moves to a new thought or topic'))
  expectTruthy(DEFAULT_REFINE_INSTRUCTIONS.includes('keep short, continuous speech in a single paragraph'))
})

test('empty saved endpoints resolve through manifest defaults instead of hiding them', () => {
  const fake = {
    manifest: {
      fields: [{ key: 'endpoint', type: 'url', default: 'https://default.example/v1', env: [] }],
      defaults: { audio: { model: 'audio-model' }, text: { model: 'text-model' } }
    },
    supports: () => true
  }
  const registry = new Map([['fake', fake]])
  const configFor = endpoint => new FakeSettings(JSON.stringify({
    transcription: {
      provider: 'fake',
      providers: { fake: { model: 'audio-model', endpoint } }
    },
    refine: { enabled: false }
  }))
  const blank = snapshotProcessingConfig(configFor(''), registry)
  expectEqual(blank.providers.fake.endpoint, undefined)
  expectEqual(fake.manifest.fields[0].default, 'https://default.example/v1')
  const custom = snapshotProcessingConfig(configFor('https://custom.example/v1'), registry)
  expectEqual(custom.providers.fake.endpoint, 'https://custom.example/v1')
})

test('stored Refine instructions remain verbatim user-owned data', () => {
  const instructions = '  Keep this terse.\nPreserve my formatting.  '
  const config = normalizeProcessingConfig({ refine: { instructions } }, providers)
  expectEqual(config.refine.instructions, instructions)
})

test('transcription and refine config round trips and projects cleanly onto Core', () => {
  const settings = new FakeSettings()
  const expected = normalizeProcessingConfig(
    {
      transcription: {
        provider: 'mimo',
        providers: {
          qwen: { model: 'fun-asr-flash-2026-06-15', endpoint: 'https://custom.qwen.test/gen' },
          mimo: { model: 'mimo-v2.5-asr', language: 'zh' }
        }
      },
      refine: {
        enabled: true,
        baseUrl: 'https://ollama.com/v1',
        model: 'gemma4',
        reasoningEffort: 'none',
        instructions: 'Tidy.',
        onError: 'abort'
      }
    },
    providers
  )
  writeProcessingConfig(settings, expected)
  expectEqual(readProcessingConfig(settings, providers), expected)

  const core = snapshotProcessingConfig(settings, providers)
  expectEqual(core.primary, { provider: 'mimo', values: { model: 'mimo-v2.5-asr', language: 'zh' } })
  expectEqual(core.providers[REFINE_PROVIDER_ID].baseUrl, 'https://ollama.com/v1')
  expectEqual(core.refine, {
    enabled: true,
    provider: REFINE_PROVIDER_ID,
    values: { model: 'gemma4', reasoningEffort: 'none' },
    instructions: 'Tidy.',
    onError: 'abort'
  })
})

test('switching transcription providers preserves per-provider settings without a shadow cache', () => {
  const settings = new FakeSettings()
  const config = normalizeProcessingConfig({}, providers)
  config.transcription.providers.qwen.model = 'fun-asr-flash-2026-06-15'
  config.transcription.providers.qwen.endpoint = 'https://custom.qwen.test/gen'

  selectTranscriptionProvider(config, 'mimo', providers)
  expectEqual(config.transcription.provider, 'mimo')
  expectEqual(config.transcription.providers.mimo.model, 'mimo-v2.5-asr')
  expectEqual(config.transcription.providers.mimo.language, 'auto')
  config.transcription.providers.mimo.language = 'zh'

  selectTranscriptionProvider(config, 'qwen', providers)
  expectEqual(config.transcription.providers.qwen.model, 'fun-asr-flash-2026-06-15')
  expectEqual(config.transcription.providers.qwen.endpoint, 'https://custom.qwen.test/gen')

  writeProcessingConfig(settings, config)
  const restored = readProcessingConfig(settings, providers)
  selectTranscriptionProvider(restored, 'mimo', providers)
  expectEqual(restored.transcription.providers.mimo.language, 'zh')
})

test('provider secrets read, write, trim, and clear cleanly', () => {
  const settings = new FakeSettings()
  writeProviderSecret(settings, 'qwen', 'key', '  qwen-secret  ')
  writeProviderSecret(settings, REFINE_PROVIDER_ID, 'key', 'refine-secret')

  expectEqual(readProviderSecret(settings, 'qwen', 'key'), 'qwen-secret')
  expectEqual(snapshotProviderSecrets(settings, providers)['providers/openai-compatible/key'], 'refine-secret')

  writeProviderSecret(settings, REFINE_PROVIDER_ID, 'key', '   ')
  expectEqual(readProviderSecret(settings, REFINE_PROVIDER_ID, 'key'), '')
})

test('malformed or unrecognized JSON falls back cleanly to defaults', () => {
  const broken = readProcessingConfig(new FakeSettings('{broken'), providers)
  expectEqual(broken.transcription.provider, 'qwen')
  expectEqual(broken.refine.reasoningEffort, 'default')
  expectTruthy(broken.refine.instructions.length > 0)
})

await run()
