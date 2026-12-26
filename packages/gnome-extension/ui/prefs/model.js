// Pure Preferences view-model helpers and option tables (zero GTK imports).

import { inspectSelection } from '../../core/process.js'
import { activeEnvVar, primaryReady, refineProviderIdFor } from '../../host/config.js'
import { CUE_STYLES } from '../../host/earcon-synthesis.js'
import { PANEL_POSITION_VALUES } from '../panel-placement.js'

export const PANEL_POSITION_OPTIONS = [
  { value: PANEL_POSITION_VALUES[0], label: 'Left' },
  { value: PANEL_POSITION_VALUES[1], label: 'Center' },
  { value: PANEL_POSITION_VALUES[2], label: 'Right' }
]

export const CUE_OPTIONS = [
  { value: 'none', label: 'None' },
  ...CUE_STYLES.map(style => ({ value: style, label: `${style[0].toUpperCase()}${style.slice(1)}` }))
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

export const panelPositionSubtitle = position =>
  position === 'center' ? 'Clock shifts by half the indicator width.' : ''

export function normalizeEndpointOverride(text, defaultEndpoint = '') {
  const trimmed = String(text ?? '').trim()
  return !trimmed || (defaultEndpoint && trimmed === defaultEndpoint) ? undefined : trimmed
}

export function shouldOpenProcessingFirst(settings, providers) {
  return !primaryReady(settings, providers)
}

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
    selection: { provider: coreConfig.refine.provider, values: coreConfig.refine.values },
    providerValues: coreConfig.providers?.[coreConfig.refine.provider] || {},
    role: 'refine',
    secrets
  })

  const primaryProvider = providers.get(coreConfig.primary.provider)
  const primaryLabel = primaryProvider?.manifest?.label ?? coreConfig.primary.provider
  const primaryUses = Boolean(primary.capabilities?.context)
  const refineEnabled = Boolean(config.refine?.enabled)
  const refineUses = Boolean(refineEnabled && refine.capabilities?.context)

  return {
    primary,
    refine,
    context: {
      supported: primaryUses || refineUses,
      description: describeContext(primaryLabel, primaryUses, refineEnabled, refineUses)
    },
    banner: describeBanner(primary, refine, config.refine, providers.get(refineProviderIdFor(providers))?.manifest?.label ?? ''),
    transcriptionAdvanced: describeEndpoint(config, primaryProvider, envLookup)
  }
}

function describeContext(primaryLabel, primaryUses, refineEnabled, refineUses) {
  if (primaryUses && refineUses) return `Shared reference text — used by Transcription (${primaryLabel}) and Refine.`
  if (primaryUses) return `Shared reference text — used by Transcription (${primaryLabel}).`
  if (refineUses) return `Shared reference text — used by Refine (not used by ${primaryLabel} transcription).`
  return refineEnabled ? 'Not used by current providers.' : `Not used by ${primaryLabel} transcription.`
}

function describeBanner(primary, refine, refineConfig, refineLabel) {
  if (primary.issues.length > 0) {
    return { revealed: true, style: 'error', title: `Transcription: ${primary.issues[0]?.message ?? 'Provider settings need attention'}` }
  }
  if (refineConfig?.enabled && refine.issues.length > 0) {
    let text = String(refine.issues[0]?.message ?? 'Settings need attention').trim()
    if (refineLabel && text.startsWith(`${refineLabel} `)) text = text.slice(refineLabel.length + 1)
    const formatted = text ? `${text[0].toUpperCase()}${text.slice(1)}` : 'Settings need attention'
    return { revealed: true, style: refineConfig.onError === 'abort' ? 'error' : 'warning', title: `Refine: ${formatted}` }
  }
  return { revealed: false, style: null, title: '' }
}

function describeEndpoint(config, provider, envLookup) {
  const field = provider?.manifest?.fields?.find(item => item.key === 'endpoint' && item.type === 'url')
  if (!field) return { hasEndpoint: false, value: '', defaultValue: '', subtitle: '' }

  const stored = String(config.transcription?.providers?.[provider.id]?.endpoint ?? '').trim()
  const defaultValue = String(field.default ?? '')
  const envMatch = envLookup?.(field.env) ?? null

  if (stored && stored !== defaultValue) return { hasEndpoint: true, value: stored, defaultValue, subtitle: 'Custom endpoint' }
  if (envMatch) return { hasEndpoint: true, value: envMatch.value, defaultValue, subtitle: `Using ${envMatch.name}` }
  return { hasEndpoint: true, value: defaultValue, defaultValue, subtitle: '' }
}
