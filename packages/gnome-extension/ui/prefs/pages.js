// Libadwaita Preferences pages: General, Processing, and Recording & Privacy.

import Adw from 'gi://Adw'
import Gdk from 'gi://Gdk'
import Gio from 'gi://Gio'
import Gtk from 'gi://Gtk'

import {
  providerIdsFor,
  readProcessingConfig,
  readProviderSecret,
  refineProviderIdFor,
  runConnectionTest,
  selectTranscriptionProvider,
  snapshotProviderSecrets,
  toCoreConfig,
  writeProcessingConfig,
  writeProviderSecret
} from '../../host/config.js'
import { DEFAULT_END_CUE, DEFAULT_START_CUE } from '../../host/earcon-synthesis.js'
import { readRecentHistory } from '../../host/history.js'
import {
  AUDIO_QUALITY_OPTIONS,
  buildOptimizationPrompt,
  CUE_OPTIONS,
  evaluateProcessingState,
  normalizeEndpointOverride,
  PANEL_POSITION_OPTIONS,
  panelPositionSubtitle,
  REFINE_ON_ERROR_OPTIONS,
  REFINE_REASONING_OPTIONS
} from './model.js'
import {
  buildComboRow,
  buildConnectionTestRow,
  buildEnvAwareEntryRow,
  buildHeaderCopyButton,
  buildShortcutRow,
  buildSpinRow,
  buildTextAreaRow
} from './widgets.js'

const addAll = (parent, items) => items.forEach(item => parent.add(item))

export function buildGeneralPage(settings) {
  const page = new Adw.PreferencesPage({ name: 'general', title: 'General', icon_name: 'preferences-system-symbolic' })

  const shortcutGroup = new Adw.PreferencesGroup({ title: 'Shortcut' })
  shortcutGroup.add(buildShortcutRow(settings, { title: 'Push-to-talk', subtitle: 'Hold with modifiers, or press to toggle.' }))

  const topBarGroup = new Adw.PreferencesGroup({ title: 'Top Bar' })
  const currentPosition = settings.get_string('panel-position')
  const positionRow = buildComboRow({
    title: 'Top bar area',
    subtitle: panelPositionSubtitle(currentPosition),
    options: PANEL_POSITION_OPTIONS,
    selectedValue: currentPosition,
    onSelected: value => {
      settings.set_string('panel-position', value)
      positionRow.subtitle = panelPositionSubtitle(value)
    }
  })
  addAll(topBarGroup, [
    positionRow,
    buildSpinRow(settings, { key: 'panel-index', title: 'Slot index', subtitle: 'Zero-based; -1 appends.', lower: -1, upper: 99, step: 1, page: 1, signed: true })
  ])

  const outputGroup = new Adw.PreferencesGroup({ title: 'Output' })
  const autoInsert = new Adw.SwitchRow({ title: 'Insert automatically', subtitle: 'Turn off to copy to clipboard.' })
  const restoreClipboard = new Adw.SwitchRow({ title: 'Restore clipboard', subtitle: 'Restore previous text after fallback paste.' })
  settings.bind('auto-paste', autoInsert, 'active', Gio.SettingsBindFlags.DEFAULT)
  settings.bind('restore-clipboard', restoreClipboard, 'active', Gio.SettingsBindFlags.DEFAULT)
  settings.bind('auto-paste', restoreClipboard, 'visible', Gio.SettingsBindFlags.GET)
  addAll(outputGroup, [autoInsert, restoreClipboard])

  const feedbackGroup = new Adw.PreferencesGroup({ title: 'Feedback' })
  const cueValues = new Set(CUE_OPTIONS.map(option => option.value))
  const soundRow = (kind, title, fallback) => {
    const key = `sound-${kind}-style`
    const stored = settings.get_string(key)
    return buildComboRow({
      title,
      options: CUE_OPTIONS,
      selectedValue: cueValues.has(stored) ? stored : fallback,
      onSelected: value => settings.set_string(key, value)
    })
  }
  addAll(feedbackGroup, [
    soundRow('start', 'Start sound', DEFAULT_START_CUE),
    soundRow('end', 'Stop sound', DEFAULT_END_CUE)
  ])

  addAll(page, [shortcutGroup, topBarGroup, outputGroup, feedbackGroup])
  return page
}

export function buildProcessingPage(settings, providers, { onToast = null } = {}) {
  const page = new Adw.PreferencesPage({ name: 'processing', title: 'Processing', icon_name: 'system-run-symbolic' })
  const banner = new Adw.Banner({ title: '', revealed: false, use_markup: false })
  banner.add_css_class('toas-config-banner')
  page.banner = banner

  const config = readProcessingConfig(settings, providers)
  const saveConfig = () => writeProcessingConfig(settings, config)

  let lastState = null

  const copyOptimizationPrompt = target => {
    const providerId = config.transcription.provider
    const providerLabel = providers.get(providerId)?.manifest?.label ?? providerId
    const history = readRecentHistory(30)
    const prompt = buildOptimizationPrompt({
      target,
      context: settings.get_string('context'),
      instructions: config.refine.instructions,
      refineEnabled: config.refine.enabled,
      transcriptionProvider: providerId,
      transcriptionLabel: providerLabel,
      transcriptionSupportsContext: Boolean(lastState?.primary?.capabilities?.context),
      history
    })
    Gdk.Display.get_default()?.get_clipboard().set(prompt)
    const hasSamples = history.some(entry => entry?.status === 'ok')
    const label = target === 'refine' ? 'Refine Instructions' : 'Context'
    onToast?.(hasSamples ? `Copied AI prompt for ${label}` : `Copied AI prompt for ${label} (no local history yet)`)
  }

  const contextGroup = new Adw.PreferencesGroup({
    title: 'Context',
    header_suffix: buildHeaderCopyButton({
      label: 'Copy AI prompt',
      tooltip: 'Copy a prompt with recent history to optimize Context with an AI agent',
      onClicked: () => copyOptimizationPrompt('context')
    })
  })
  contextGroup.add(buildTextAreaRow({
    placeholder: 'Names, technical terms, or background that help recognition.',
    minHeight: 168,
    maxHeight: 380,
    bindSettings: { settings, key: 'context' }
  }))

  const transcriptionGroup = new Adw.PreferencesGroup({ title: 'Transcription' })
  const transcriptionOptions = providerIdsFor(providers, 'audio').map(id => ({
    value: id,
    label: providers.get(id)?.manifest?.label ?? id
  }))

  let transcriptionDetailRows = []
  let transcriptionAdvancedRow = null
  let refreshMeta = () => {}

  transcriptionGroup.add(buildComboRow({
    title: 'Provider',
    options: transcriptionOptions,
    selectedValue: config.transcription.provider,
    onSelected: id => {
      if (id === config.transcription.provider) return
      selectTranscriptionProvider(config, id, providers)
      saveConfig()
      renderTranscriptionDetails()
      refreshMeta()
    }
  }))

  const renderTranscriptionDetails = () => {
    transcriptionDetailRows.forEach(row => transcriptionGroup.remove(row))
    transcriptionDetailRows = []
    transcriptionAdvancedRow = null

    const providerId = config.transcription.provider
    const provider = providers.get(providerId)
    const entry = (config.transcription.providers[providerId] ??= {})
    const connection = buildConnectionTestRow({
      title: 'Connection',
      runTest: () => runConnectionTest({ settings, providers, role: 'primary' })
    })
    const onEdited = () => {
      connection.reset()
      refreshMeta()
    }

    for (const field of provider?.manifest?.selectionFields || []) {
      const row = new Adw.EntryRow({
        title: field.label,
        text: String(entry[field.key] ?? provider.manifest.defaults?.audio?.[field.key] ?? ''),
        use_markup: false
      })
      row.connect('changed', () => {
        entry[field.key] = row.get_text()
        saveConfig()
        onEdited()
      })
      transcriptionDetailRows.push(row)
    }

    const secretField = provider?.manifest?.fields?.find(field => field.type === 'secret')
    if (secretField) {
      transcriptionDetailRows.push(buildEnvAwareEntryRow({
        title: secretField.label,
        text: readProviderSecret(settings, providerId, secretField.key),
        secret: true,
        envNames: secretField.env,
        onChanged: text => {
          writeProviderSecret(settings, providerId, secretField.key, text)
          onEdited()
        }
      }).row)
    }

    transcriptionDetailRows.push(connection.row)

    const endpointField = provider?.manifest?.fields?.find(field => field.key === 'endpoint' && field.type === 'url')
    if (endpointField) {
      const defaultEndpoint = String(endpointField.default ?? '')
      const effectiveEndpoint = toCoreConfig(config, providers, { resolveEnv: true }).providers?.[providerId]?.endpoint ?? defaultEndpoint
      const expander = new Adw.ExpanderRow({ title: 'Advanced', subtitle: '', use_markup: false })
      const endpointRow = new Adw.EntryRow({ title: endpointField.label, text: String(effectiveEndpoint), use_markup: false })
      endpointRow.connect('changed', () => {
        const override = normalizeEndpointOverride(endpointRow.get_text(), defaultEndpoint)
        if (override === undefined) delete entry[endpointField.key]
        else entry[endpointField.key] = override
        saveConfig()
        onEdited()
      })
      expander.add_row(endpointRow)
      transcriptionAdvancedRow = expander
      transcriptionDetailRows.push(expander)
    }

    addAll(transcriptionGroup, transcriptionDetailRows)
  }

  const refineCopyButton = buildHeaderCopyButton({
    label: 'Copy AI prompt',
    tooltip: 'Copy a prompt with recent history to optimize Refine Instructions with an AI agent',
    onClicked: () => copyOptimizationPrompt('refine')
  })
  const refineGroup = new Adw.PreferencesGroup({
    title: 'Refine',
    description: 'Optional OpenAI-compatible pass after transcription.',
    header_suffix: refineCopyButton
  })
  const refineProviderId = refineProviderIdFor(providers)
  const refineFields = providers.get(refineProviderId)?.manifest?.fields || []
  const refineUrlField = refineFields.find(field => field.type === 'url')
  const refineSecretField = refineFields.find(field => field.type === 'secret')

  const refineConnection = buildConnectionTestRow({
    title: 'Connection',
    runTest: () => runConnectionTest({ settings, providers, role: 'refine' })
  })
  const onRefineEdited = () => {
    refineConnection.reset()
    refreshMeta()
  }

  const refineToggle = new Adw.SwitchRow({ title: 'Enable Refine', subtitle: 'Off uses raw transcription.', active: config.refine.enabled })
  const refineModelRow = new Adw.EntryRow({ title: 'Model', text: config.refine.model, use_markup: false })
  refineModelRow.connect('changed', () => {
    config.refine.model = refineModelRow.get_text()
    saveConfig()
    onRefineEdited()
  })

  const refineDetailRows = [
    buildEnvAwareEntryRow({
      title: refineUrlField?.label ?? 'Base URL',
      text: config.refine.baseUrl,
      envNames: refineUrlField?.env ?? [],
      onChanged: text => {
        config.refine.baseUrl = text.trim()
        saveConfig()
        onRefineEdited()
      }
    }).row,
    buildEnvAwareEntryRow({
      title: refineSecretField?.label ?? 'API key',
      text: readProviderSecret(settings, refineProviderId, refineSecretField?.key ?? 'key'),
      secret: true,
      envNames: refineSecretField?.env ?? [],
      onChanged: text => {
        writeProviderSecret(settings, refineProviderId, refineSecretField?.key ?? 'key', text)
        onRefineEdited()
      }
    }).row,
    refineModelRow,
    buildComboRow({
      title: 'Reasoning',
      subtitle: 'Off sends reasoning_effort: none.',
      options: REFINE_REASONING_OPTIONS,
      selectedValue: config.refine.reasoningEffort,
      onSelected: value => {
        config.refine.reasoningEffort = value
        saveConfig()
        onRefineEdited()
      }
    }),
    buildTextAreaRow({
      title: 'Instructions',
      text: config.refine.instructions,
      placeholder: 'Describe how to rewrite the transcript.',
      minHeight: 180,
      maxHeight: 420,
      onChanged: text => {
        config.refine.instructions = text
        saveConfig()
      }
    }),
    buildComboRow({
      title: 'If refine fails',
      options: REFINE_ON_ERROR_OPTIONS,
      selectedValue: config.refine.onError,
      onSelected: value => {
        config.refine.onError = value
        saveConfig()
        refreshMeta()
      }
    }),
    refineConnection.row
  ]

  const syncRefineVisibility = () => {
    const enabled = Boolean(config.refine.enabled)
    refineCopyButton.visible = enabled
    refineDetailRows.forEach(row => { row.visible = enabled })
  }
  refineToggle.connect('notify::active', () => {
    config.refine.enabled = refineToggle.active
    saveConfig()
    syncRefineVisibility()
    onRefineEdited()
  })

  const securityNote = new Gtk.Label({
    label: 'API keys are stored as plain text in GNOME settings. Leave empty to use environment variables.',
    xalign: 0,
    wrap: true
  })
  securityNote.add_css_class('caption')
  securityNote.add_css_class('dimmed')
  securityNote.add_css_class('toas-group-note')

  addAll(refineGroup, [refineToggle, ...refineDetailRows, securityNote])

  refreshMeta = () => {
    const coreConfig = toCoreConfig(config, providers, { resolveEnv: true })
    const secrets = snapshotProviderSecrets(settings, providers)
    const state = evaluateProcessingState({ config, coreConfig, secrets, providers })
    lastState = state

    contextGroup.description = state.context.description
    if (state.context.supported) contextGroup.remove_css_class('toas-context-unused')
    else contextGroup.add_css_class('toas-context-unused')

    if (transcriptionAdvancedRow) transcriptionAdvancedRow.subtitle = state.transcriptionAdvanced.subtitle

    banner.remove_css_class('warning')
    banner.remove_css_class('error')
    if (state.banner.revealed) {
      banner.add_css_class(state.banner.style)
      banner.title = state.banner.title
      banner.revealed = true
    } else {
      banner.title = ''
      banner.revealed = false
    }
  }

  renderTranscriptionDetails()
  syncRefineVisibility()
  refreshMeta()

  addAll(page, [contextGroup, transcriptionGroup, refineGroup])
  return page
}

export function buildRecordingPage(settings) {
  const page = new Adw.PreferencesPage({ name: 'recording', title: 'Recording & Privacy', icon_name: 'security-medium-symbolic' })

  const recordingGroup = new Adw.PreferencesGroup({ title: 'Recording' })
  addAll(recordingGroup, [
    buildComboRow({
      title: 'Audio quality',
      subtitle: 'Higher sample rates shorten the maximum recording length.',
      options: AUDIO_QUALITY_OPTIONS,
      selectedValue: settings.get_string('audio-quality'),
      onSelected: value => settings.set_string('audio-quality', value)
    }),
    buildSpinRow(settings, { key: 'minimum-recording-duration', title: 'Minimum duration', subtitle: 'Ignore shorter recordings (ms).', lower: 200, upper: 2000, step: 100, page: 100 })
  ])

  const historyGroup = new Adw.PreferencesGroup({ title: 'Local History' })
  const privateModeRow = new Adw.SwitchRow({ title: 'Private mode', subtitle: 'Pause saving new history and recordings; uploads unchanged.' })
  settings.bind('private-mode', privateModeRow, 'active', Gio.SettingsBindFlags.DEFAULT)
  addAll(historyGroup, [
    privateModeRow,
    buildSpinRow(settings, { key: 'history-limit', title: 'History entries', subtitle: 'Entries kept on this device.', lower: 1, upper: 1000, step: 1, page: 10 }),
    buildSpinRow(settings, { key: 'recording-limit', title: 'Saved recordings', subtitle: 'Audio kept for retries; 0 saves none.', lower: 0, upper: 1000, step: 1, page: 10 })
  ])

  addAll(page, [recordingGroup, historyGroup])
  return page
}
