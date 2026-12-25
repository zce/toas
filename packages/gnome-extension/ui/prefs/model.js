// Pure Preferences view-model helpers and option tables.
// Zero GTK/Adwaita imports so every rule here is unit-testable headless.

import { inspectSelection } from '../../core/process.js'
import { CUE_STYLES } from '../../host/earcon-synthesis.js'
import { activeEnvVar, primaryReady, refineProviderIdFor } from '../../host/config.js'
import { PANEL_POSITION_VALUES } from '../panel-placement.js'

export const PANEL_POSITION_OPTIONS = [
  { value: PANEL_POSITION_VALUES[0], label: 'Left' },
  { value: PANEL_POSITION_VALUES[1], label: 'Center' },
  { value: PANEL_POSITION_VALUES[2], label: 'Right' }
]

export const CUE_OPTIONS = [
  { value: 'none', label: 'None' },
  ...CUE_STYLES.map(style => ({
    value: style,
    label: `${style[0].toUpperCase()}${style.slice(1)}`
  }))
]

export const AUDIO_QUALITY_OPTIONS = [
  { value: 'minimum', label: 'Minimum · 8 kHz · ~26 min' },
  { value: 'low', label: 'Low · 12 kHz · ~17 min' },
  { value: 'standard', label: 'Standard · 16 kHz · ~13 min' },
  { value: 'high', label: 'High · 24 kHz · ~9 min' },
  { value: 'maximum', label: 'Maximum · 48 kHz · ~4 min' }
]

export const REFINE_ON_ERROR_OPTIONS = [
  { value: 'fallback', label: 'Use transcription' },
  { value: 'abort', label: 'Fail voice input' }
]

export const REFINE_REASONING_OPTIONS = [
  { value: 'default', label: 'Provider default' },
  { value: 'none', label: 'Off' }
]

export function panelPositionSubtitle(position) {
  return position === 'center' ? 'Clock shifts by half the indicator width.' : ''
}

// Storing an empty string or the manifest's own default as an override would
// pin an old default URL in dconf across future releases.
export function normalizeEndpointOverride(text, defaultEndpoint = '') {
  const trimmed = String(text ?? '').trim()
  if (!trimmed || (defaultEndpoint && trimmed === defaultEndpoint)) {
    return undefined
  }
  return trimmed
}

export function shouldOpenProcessingFirst(settings, providers) {
  return !primaryReady(settings, providers)
}

// Evaluates the Processing page's derived presentation state from the
// resolved Core configuration and secrets: Context usage, readiness Banner,
// and Transcription Advanced endpoint status.
export function evaluateProcessingState({ config, coreConfig, secrets, providers, envLookup = activeEnvVar }) {
  const primary = inspectSelection({
    providers,
    selection: coreConfig.primary,
    providerValues: coreConfig.providers?.[coreConfig.primary.provider] || {},
    role: 'primary',
    secrets
  })
  const refine = inspectSelection({
    providers,
    selection: {
      provider: coreConfig.refine.provider,
      values: coreConfig.refine.values
    },
    providerValues: coreConfig.providers?.[coreConfig.refine.provider] || {},
    role: 'refine',
    secrets
  })

  const primaryLabel = providers.get(coreConfig.primary.provider)?.manifest?.label ?? coreConfig.primary.provider
  const context = describeContextUsage({
    primaryLabel,
    primaryUses: Boolean(primary.capabilities?.context),
    refineEnabled: Boolean(config.refine?.enabled),
    refineUses: Boolean(config.refine?.enabled && refine.capabilities?.context)
  })
  const banner = describeBanner({
    primary,
    refine,
    refineConfig: config.refine,
    refineLabel: providers.get(refineProviderIdFor(providers))?.manifest?.label ?? ''
  })
  const transcriptionAdvanced = describeTranscriptionEndpoint({
    config,
    provider: providers.get(coreConfig.primary.provider),
    envLookup
  })

  return { primary, refine, context, banner, transcriptionAdvanced }
}

function describeContextUsage({ primaryLabel, primaryUses, refineEnabled, refineUses }) {
  const supported = primaryUses || refineUses
  if (primaryUses && refineUses) {
    return {
      supported: true,
      description: `Shared reference text — used by Transcription (${primaryLabel}) and Refine.`
    }
  }
  if (primaryUses) {
    return {
      supported: true,
      description: `Shared reference text — used by Transcription (${primaryLabel}).`
    }
  }
  if (refineUses) {
    return {
      supported: true,
      description: `Shared reference text — used by Refine (not used by ${primaryLabel} transcription).`
    }
  }
  return {
    supported,
    description: refineEnabled
      ? 'Not used by current providers.'
      : `Not used by ${primaryLabel} transcription.`
  }
}

function describeBanner({ primary, refine, refineConfig, refineLabel }) {
  if (primary.issues.length > 0) {
    return {
      revealed: true,
      style: 'error',
      title: `Transcription: ${primary.issues[0]?.message ?? 'Provider settings need attention'}`
    }
  }
  if (refineConfig?.enabled && refine.issues.length > 0) {
    const raw = refine.issues[0]?.message ?? 'Refine settings need attention'
    return {
      revealed: true,
      style: refineConfig.onError === 'abort' ? 'error' : 'warning',
      title: `Refine: ${formatRefineIssue(raw, refineLabel)}`
    }
  }
  return { revealed: false, style: null, title: '' }
}

// Strip the redundant "OpenAI-compatible " prefix under the "Refine: " banner
// heading so the message reads naturally ("Refine: Base URL is required").
function formatRefineIssue(message, refineLabel) {
  let text = String(message ?? '').trim()
  if (refineLabel && text.startsWith(`${refineLabel} `)) {
    text = text.slice(refineLabel.length + 1)
  }
  if (!text) {
    return 'Settings need attention'
  }
  return `${text[0].toUpperCase()}${text.slice(1)}`
}

function describeTranscriptionEndpoint({ config, provider, envLookup }) {
  const field = provider?.manifest?.fields?.find(item => item.key === 'endpoint' && item.type === 'url')
  if (!field) {
    return { hasEndpoint: false, value: '', defaultValue: '', subtitle: '' }
  }

  const stored = String(config.transcription?.providers?.[provider.id]?.endpoint ?? '').trim()
  const defaultValue = String(field.default ?? '')
  const envMatch = envLookup?.(field.env) ?? null

  if (stored && stored !== defaultValue) {
    return {
      hasEndpoint: true,
      value: stored,
      defaultValue,
      subtitle: 'Custom endpoint'
    }
  }
  if (envMatch) {
    return {
      hasEndpoint: true,
      value: envMatch.value,
      defaultValue,
      subtitle: `Using ${envMatch.name}`
    }
  }
  return {
    hasEndpoint: true,
    value: defaultValue,
    defaultValue,
    subtitle: ''
  }
}
