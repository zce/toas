// Product processing configuration persistence and Core execution projection.

import GLib from 'gi://GLib'

import {
  DEFAULT_REFINE_INSTRUCTIONS,
  isObject,
  nonEmpty,
  normalizeProcessingConfig,
  providerIdsFor,
  refineProviderIdFor,
  selectTranscriptionProvider,
  toCoreConfig as projectCoreConfig
} from '../core/config.js'
import { createProcessor, processingError, resolveSelection, secretKey } from '../core/process.js'
import { createSilentWav } from '../core/wav.js'
import { SoupHttpTransport } from './transport.js'

export {
  DEFAULT_REFINE_INSTRUCTIONS,
  REFINE_PROVIDER_ID,
  normalizeProcessingConfig,
  providerIdsFor,
  refineProviderIdFor,
  selectTranscriptionProvider
} from '../core/config.js'

const SILENCE_WAV_BASE64_CACHE = new Map()

export function readProcessingConfig(settings, providerRegistry) {
  let stored = null
  try {
    const raw = settings.get_string('processing-config')
    if (raw) stored = JSON.parse(raw)
  } catch {
    // Broken JSON falls back cleanly to product defaults.
  }
  return normalizeProcessingConfig(stored ?? {}, providerRegistry)
}

export function writeProcessingConfig(settings, config) {
  settings.set_string('processing-config', JSON.stringify(config))
}

// Projects persisted product config onto Core's ({ providers, primary, refine }) contract.
export function toCoreConfig(config, providers, { resolveEnv = false } = {}) {
  return projectCoreConfig(config, providers, {
    envValue: resolveEnv ? field => activeEnvVar(field?.env)?.value : null
  })
}

export function snapshotProcessingConfig(settings, providers) {
  return toCoreConfig(readProcessingConfig(settings, providers), providers, { resolveEnv: true })
}

export function resolveActiveEndpoints(coreConfig, providers) {
  const urls = []
  const addFor = providerId => {
    const provider = providers.get(providerId)
    const urlField = provider?.manifest?.fields?.find(field => field.type === 'url')
    if (!urlField) return
    const url = nonEmpty(coreConfig.providers?.[providerId]?.[urlField.key]) || nonEmpty(urlField.default)
    if (url) urls.push(url)
  }
  if (coreConfig.primary?.provider) addFor(coreConfig.primary.provider)
  if (coreConfig.refine?.enabled && coreConfig.refine?.provider) addFor(coreConfig.refine.provider)
  return urls
}

export function snapshotProviderSecrets(settings, providers) {
  const secrets = {}
  const stored = readStoredSecretsMap(settings)
  for (const key in stored) {
    if (!Object.hasOwn(stored, key)) continue
    const trimmed = nonEmpty(stored[key])
    if (trimmed) secrets[key] = trimmed
  }
  for (const [providerId, provider] of providers) {
    for (const field of provider.manifest.fields || []) {
      if (field.type !== 'secret') continue
      const key = secretKey(providerId, field.key)
      if (!secrets[key]) {
        const env = activeEnvVar(field.env)
        if (env) secrets[key] = env.value
      }
    }
  }
  return secrets
}

export function readProviderSecret(settings, providerId, fieldKey) {
  return nonEmpty(readStoredSecretsMap(settings)[secretKey(providerId, fieldKey)])
}

export function writeProviderSecret(settings, providerId, fieldKey, value) {
  const stored = { ...readStoredSecretsMap(settings) }
  const key = secretKey(providerId, fieldKey)
  const trimmed = nonEmpty(value)
  if (trimmed) stored[key] = trimmed
  else delete stored[key]
  settings.set_value('provider-secrets', new GLib.Variant('a{ss}', stored))
}

export function snapshotContext(settings) {
  return { text: String(settings.get_string?.('context') ?? '').trim() }
}

export function primaryReady(settings, providers) {
  const config = snapshotProcessingConfig(settings, providers)
  try {
    resolveSelection({
      providers,
      selection: config.primary,
      providerValues: config.providers?.[config.primary.provider] || {},
      role: 'primary',
      secrets: snapshotProviderSecrets(settings, providers)
    })
    return true
  } catch {
    return false
  }
}

export function activeEnvVar(names = []) {
  for (const name of names || []) {
    const value = GLib.getenv(name)?.trim()
    if (value) return { name, value }
  }
  return null
}

// Verifies one configured step by calling its real Processor once.
export async function runConnectionTest({ settings, providers, role }) {
  if (role !== 'primary' && role !== 'refine') {
    throw processingError('configuration', `Unknown connection test role: ${String(role)}`)
  }
  const config = snapshotProcessingConfig(settings, providers)
  const secrets = snapshotProviderSecrets(settings, providers)
  if (role === 'refine' && !config.refine.enabled) {
    throw processingError('configuration', 'Enable Refine first.')
  }

  const selection = role === 'primary'
    ? config.primary
    : { provider: config.refine.provider, values: config.refine.values }
  const resolved = resolveSelection({
    providers,
    selection,
    providerValues: config.providers?.[selection.provider] || {},
    role,
    secrets
  })

  const transport = new SoupHttpTransport({ timeoutMs: 10000 })
  try {
    const processor = createProcessor({ resolved, secrets, runtime: { transport, clock: { now: () => 0 } } })
    const input = role === 'primary'
      ? { kind: 'audio', base64: silenceWavBase64(16000), mimeType: 'audio/wav', sampleRate: 16000, durationMs: 250 }
      : { kind: 'text', text: 'Reply with OK.' }
    try {
      await processor.process({ input, context: { text: '' }, instructions: role === 'refine' ? config.refine.instructions || '' : null, signal: null })
    } catch (error) {
      if (error.category !== 'no-text') throw error
    }
  } finally {
    transport.destroy()
  }
}

function readStoredSecretsMap(settings) {
  if (typeof settings?.get_value !== 'function') return {}
  try {
    const raw = settings.get_value('provider-secrets')?.deep_unpack()
    return isObject(raw) ? raw : {}
  } catch {
    return {}
  }
}

function silenceWavBase64(sampleRate) {
  let cached = SILENCE_WAV_BASE64_CACHE.get(sampleRate)
  if (cached) return cached
  cached = GLib.base64_encode(createSilentWav(sampleRate, 250))
  SILENCE_WAV_BASE64_CACHE.set(sampleRate, cached)
  return cached
}
