// Pure Preferences view-model helpers, option tables, placeholders, and AI
// optimization prompt builder (zero GTK imports so every rule runs headless).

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

export const CONTEXT_PLACEHOLDER = [
  'Names, technical terms, or background sent verbatim to help recognition.',
  '',
  'Example:',
  'Working on toas (GNOME Shell extension on Fedora Wayland).',
  'Terms: PipeWire, libadwaita, GSettings, OpenAI-compatible, Qwen, MiMo.'
].join('\n')

export const INSTRUCTIONS_PLACEHOLDER = [
  'Describe how Refine should clean up or rewrite the transcript.',
  '',
  'Example:',
  'Remove filler words, fix punctuation, and keep technical terms in English.',
  'Output only the final text without commentary.'
].join('\n')

export const panelPositionSubtitle = position =>
  position === 'center' ? 'Clock shifts by half the indicator width.' : ''

export function normalizeEndpointOverride(text, defaultEndpoint = '') {
  const trimmed = String(text ?? '').trim()
  return !trimmed || (defaultEndpoint && trimmed === defaultEndpoint) ? undefined : trimmed
}

export function envPlaceholder({ fallback = '', envNames = [], activeEnv = null } = {}) {
  if (activeEnv?.name) return `Using ${activeEnv.name}`
  if (envNames?.[0]) return fallback ? `${fallback}, or set ${envNames[0]}` : `Set ${envNames[0]}`
  return fallback
}

export function shouldOpenProcessingFirst(settings, providers) {
  return !primaryReady(settings, providers)
}

export function describeOptimizationDialog(history = []) {
  const count = countUsableHistory(history)
  if (count > 0) {
    return `Nothing is sent automatically. Copies a prompt with your current settings and ${count} recent local voice ${count === 1 ? 'input' : 'inputs'} (no API keys or endpoints).`
  }
  return 'Nothing is sent automatically. Copies a prompt with your current settings (no local history yet; no API keys or endpoints).'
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
    transcriptionAdvanced: describeTranscriptionAdvanced(config, primaryProvider, envLookup),
    refineAdvanced: describeRefineAdvanced(config.refine)
  }
}

// Builds a self-contained prompt that the user can copy into any AI assistant
// (CLI or chat) to optimize their Context or Refine Instructions using recent
// retained local history. Never includes credentials, endpoints, or file paths.
export function buildOptimizationPrompt({
  target = 'context',
  context = '',
  instructions = '',
  refineEnabled = false,
  transcriptionProvider = 'qwen',
  transcriptionLabel = 'Qwen',
  transcriptionSupportsContext = true,
  history = []
} = {}) {
  const samples = formatHistorySamples(history)
  const currentContext = String(context ?? '').trim() || '(empty)'
  const currentInstructions = String(instructions ?? '').trim() || '(empty)'

  if (target === 'refine') {
    const sections = [
      'Help me optimize my **Refine Instructions** for `toas` (a push-to-talk voice input extension for GNOME).',
      [
        '## How toas runs Refine',
        '- Refine is a single text-to-text pass over an OpenAI-compatible Chat Completions endpoint after transcription.',
        '- The built-in system prompt is minimal and protocol-only; user Instructions own the rewrite behavior (cleanup, punctuation, paragraphing, tone, translation, inline directives).',
        '- Keep vocabulary lists and background facts out of Instructions — flag any missing recurring terms for **Context** instead.'
      ].join('\n'),
      `## Current Refine Instructions\n\`\`\`text\n${currentInstructions}\n\`\`\``,
      `## Current Context (sent as reference alongside Instructions)\n\`\`\`text\n${currentContext}\n\`\`\``,
      samples
        ? `## Recent voice inputs (newest first)\n${samples}`
        : '## Recent voice inputs\n(No local history entries available — review my current Instructions for clarity and ask about my preferred writing style.)',
      [
        '## What I want',
        '1. Compare the raw transcriptions and refined outputs to spot over-editing, awkward phrasing, lost technical terms, or formatting drift.',
        '2. Tighten or clarify the Instructions without adding fluff.',
        '3. Output a clean, ready-to-paste `Instructions` block, and briefly note any recurring domain terms that belong in Context instead.'
      ].join('\n')
    ]
    return sections.join('\n\n')
  }

  const rules = [
    '## How toas uses Context',
    '- Context is free-text reference knowledge (names, acronyms, technical terms, project background, preferred spellings) sent verbatim.',
    '- Do NOT put rewrite or formatting rules in Context — those belong in Refine Instructions.',
    `- Active transcription provider: ${transcriptionLabel} (${transcriptionSupportsContext ? 'uses Context' : 'does not use Context'}).`
  ]
  if (transcriptionProvider === 'qwen') {
    rules.push('- Qwen Audio-ASR accepts up to 2,000 characters (5 turns × 400 chars); keep Context concise and high-signal.')
  }
  if (refineEnabled) {
    rules.push('- Refine is enabled and also receives Context alongside Instructions.')
  }

  const sections = [
    'Help me optimize my **Context** for `toas` (a push-to-talk voice input extension for GNOME).',
    rules.join('\n'),
    `## Current Context\n\`\`\`text\n${currentContext}\n\`\`\``
  ]
  if (refineEnabled) {
    sections.push(`## Current Refine Instructions (for boundary reference only)\n\`\`\`text\n${currentInstructions}\n\`\`\``)
  }
  sections.push(
    samples
      ? `## Recent voice inputs (newest first)\n${samples}`
      : '## Recent voice inputs\n(No local history entries available — review my current Context and ask what topics, names, or terms I dictate most often.)'
  )
  sections.push(
    [
      '## What I want',
      '1. Spot recurring domain terms, proper names, bilingual phrases, or likely ASR misrecognitions in my recent voice inputs that are missing from Context.',
      '2. Remove noisy, redundant, or rule-like lines from Context.',
      '3. Output a clean, ready-to-paste `Context` block.'
    ].join('\n')
  )
  return sections.join('\n\n')
}

function countUsableHistory(entries = [], maxItems = 30) {
  let count = 0
  for (const entry of entries || []) {
    if (entry?.status !== 'ok') continue
    const raw = String(entry.transcribe?.text ?? entry.text ?? '').trim()
    const refined = String(entry.refine?.text ?? '').trim()
    if (!raw && !refined) continue
    if (++count >= maxItems) break
  }
  return count
}

function formatHistorySamples(entries = [], maxItems = 30) {
  const lines = []
  for (const entry of entries || []) {
    if (entry?.status !== 'ok') continue
    const raw = String(entry.transcribe?.text ?? entry.text ?? '').trim()
    const refined = String(entry.refine?.text ?? '').trim()
    if (!raw && !refined) continue

    const index = lines.length + 1
    if (refined && refined !== raw) {
      lines.push(`${index}. Raw: ${singleLine(raw)}\n   Refined: ${singleLine(refined)}`)
    } else {
      lines.push(`${index}. ${singleLine(raw || refined)}`)
    }
    if (lines.length >= maxItems) break
  }
  return lines.join('\n')
}

function singleLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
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

function describeTranscriptionAdvanced(config, provider, envLookup) {
  const entry = config.transcription?.providers?.[provider?.id] || {}
  const parts = []

  const hasLanguage = Boolean(provider?.manifest?.selectionFields?.some(field => field.key === 'language'))
  const language = String(entry.language ?? '').trim()
  if (hasLanguage && language && language.toLowerCase() !== 'auto') {
    parts.push(language)
  }

  const endpointField = provider?.manifest?.fields?.find(item => item.key === 'endpoint' && item.type === 'url')
  if (!endpointField) {
    return { hasEndpoint: false, value: '', defaultValue: '', subtitle: parts.join(' · ') }
  }

  const stored = String(entry.endpoint ?? '').trim()
  const defaultValue = String(endpointField.default ?? '')
  const envMatch = envLookup?.(endpointField.env) ?? null

  if (stored && stored !== defaultValue) {
    parts.push('Custom endpoint')
    return { hasEndpoint: true, value: stored, defaultValue, subtitle: parts.join(' · ') }
  }
  if (envMatch) {
    parts.push(`Using ${envMatch.name}`)
    return { hasEndpoint: true, value: envMatch.value, defaultValue, subtitle: parts.join(' · ') }
  }
  return { hasEndpoint: true, value: defaultValue, defaultValue, subtitle: parts.join(' · ') }
}

function describeRefineAdvanced(refineConfig = {}) {
  const parts = []
  if (refineConfig.reasoningEffort === 'none') parts.push('Reasoning off')
  if (refineConfig.onError === 'abort') parts.push('Fail on error')
  return { subtitle: parts.join(' · ') }
}
