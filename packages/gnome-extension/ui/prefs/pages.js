// Libadwaita Preferences pages: General, Processing, and Recording & Privacy.

import Adw from 'gi://Adw'
import Gio from 'gi://Gio'
import Gtk from 'gi://Gtk'

import {
  providerIdsFor,
  readProcessingConfig,
  readProviderSecret,
  refineProviderIdFor,
  runConnectionTest,
  selectTranscriptionProvider,
  snapshotProcessingConfig,
  snapshotProviderSecrets,
  writeProcessingConfig,
  writeProviderSecret
} from '../../host/config.js'
import { DEFAULT_END_CUE, DEFAULT_START_CUE } from '../../host/earcon-synthesis.js'
import {
  AUDIO_QUALITY_OPTIONS,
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
  buildShortcutRow,
  buildSpinRow,
  buildTextAreaRow
} from './widgets.js'

export function buildGeneralPage(settings) {
  const page = new Adw.PreferencesPage({
    name: 'general',
    title: 'General',
    icon_name: 'preferences-system-symbolic'
  })

  const shortcutGroup = new Adw.PreferencesGroup({ title: 'Shortcut' })
  shortcutGroup.add(
    buildShortcutRow(settings, {
      title: 'Push-to-talk',
      subtitle: 'Hold with modifiers, or press to toggle.'
    })
  )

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
  const indexRow = buildSpinRow(settings, {
    key: 'panel-index',
    title: 'Slot index',
    subtitle: 'Zero-based; -1 appends.',
    lower: -1,
    upper: 99,
    step: 1,
    page: 1,
    signed: true
  })
  topBarGroup.add(positionRow)
  topBarGroup.add(indexRow)

  const outputGroup = new Adw.PreferencesGroup({ title: 'Output' })
  const autoInsert = new Adw.SwitchRow({
    title: 'Insert automatically',
    subtitle: 'Turn off to copy to clipboard.'
  })
  settings.bind('auto-paste', autoInsert, 'active', Gio.SettingsBindFlags.DEFAULT)

  const restoreClipboard = new Adw.SwitchRow({
    title: 'Restore clipboard',
    subtitle: 'Restore previous text after fallback paste.'
  })
  settings.bind('restore-clipboard', restoreClipboard, 'active', Gio.SettingsBindFlags.DEFAULT)
  settings.bind('auto-paste', restoreClipboard, 'visible', Gio.SettingsBindFlags.GET)

  outputGroup.add(autoInsert)
  outputGroup.add(restoreClipboard)

  const feedbackGroup = new Adw.PreferencesGroup({ title: 'Feedback' })
  const cueValues = new Set(CUE_OPTIONS.map(option => option.value))
  const buildSoundRow = (kind, title, fallback) => {
    const key = `sound-${kind}-style`
    const stored = settings.get_string(key)
    return buildComboRow({
      title,
      options: CUE_OPTIONS,
      selectedValue: cueValues.has(stored) ? stored : fallback,
      onSelected: value => settings.set_string(key, value)
    })
  }
  const matrixHud = new Adw.SwitchRow({
    title: 'Experimental UI',
    subtitle: 'Use the dot-matrix overlay.'
  })
  settings.bind('experimental-matrix-hud', matrixHud, 'active', Gio.SettingsBindFlags.DEFAULT)

  feedbackGroup.add(buildSoundRow('start', 'Start sound', DEFAULT_START_CUE))
  feedbackGroup.add(buildSoundRow('end', 'Stop sound', DEFAULT_END_CUE))
  feedbackGroup.add(matrixHud)

  page.add(shortcutGroup)
  page.add(topBarGroup)
  page.add(outputGroup)
  page.add(feedbackGroup)
  return page
}

export function buildProcessingPage(settings, providers) {
  const page = new Adw.PreferencesPage({
    name: 'processing',
    title: 'Processing',
    icon_name: 'system-run-symbolic'
  })

  const banner = new Adw.Banner({ title: '', revealed: false, use_markup: false })
  banner.add_css_class('toas-config-banner')
  page.banner = banner

  const config = readProcessingConfig(settings, providers)
  const saveConfig = () => writeProcessingConfig(settings, config)

  // Shared core Context sits at the top of Processing and reports live
  // which active stages consume it.
  const contextGroup = new Adw.PreferencesGroup({ title: 'Context' })
  contextGroup.add(
    buildTextAreaRow({
      placeholder: 'Names, technical terms, or background that help recognition.',
      minHeight: 168,
      maxHeight: 380,
      bindSettings: { settings, key: 'context' }
    })
  )

  const transcriptionGroup = new Adw.PreferencesGroup({ title: 'Transcription' })
  const transcriptionProviderIds = providerIdsFor(providers, 'audio')
  const transcriptionOptions = transcriptionProviderIds.map(id => ({
    value: id,
    label: providers.get(id)?.manifest?.label ?? id
  }))

  let transcriptionDetailRows = []
  let transcriptionAdvancedRow = null

  let refreshMeta = () => {}

  const providerRow = buildComboRow({
    title: 'Provider',
    options: transcriptionOptions,
    selectedValue: config.transcription.provider,
    onSelected: id => {
      if (id === config.transcription.provider) {
        return
      }
      selectTranscriptionProvider(config, id, providers)
      saveConfig()
      renderTranscriptionDetails()
      refreshMeta()
    }
  })
  transcriptionGroup.add(providerRow)

  const renderTranscriptionDetails = () => {
    for (const row of transcriptionDetailRows) {
      transcriptionGroup.remove(row)
    }
    transcriptionDetailRows = []
    transcriptionAdvancedRow = null

    const providerId = config.transcription.provider
    const provider = providers.get(providerId)
    const entry = (config.transcription.providers[providerId] ??= {})
    const connection = buildConnectionTestRow({
      title: 'Connection',
      runTest: () => runConnectionTest({ settings, providers, role: 'primary' })
    })

    const notifyTranscriptionEdited = () => {
      connection.reset()
      refreshMeta()
    }

    for (const field of provider?.manifest?.selectionFields || []) {
      const value = entry[field.key] ?? provider.manifest.defaults?.audio?.[field.key] ?? ''
      const row = new Adw.EntryRow({
        title: field.label,
        text: String(value),
        use_markup: false
      })
      row.connect('changed', () => {
        entry[field.key] = row.get_text()
        saveConfig()
        notifyTranscriptionEdited()
      })
      transcriptionDetailRows.push(row)
    }

    const secretField = provider?.manifest?.fields?.find(field => field.type === 'secret')
    if (secretField) {
      const secret = buildEnvAwareEntryRow({
        title: secretField.label,
        text: readProviderSecret(settings, providerId, secretField.key),
        secret: true,
        envNames: secretField.env,
        onChanged: text => {
          writeProviderSecret(settings, providerId, secretField.key, text)
          notifyTranscriptionEdited()
        }
      })
      transcriptionDetailRows.push(secret.row)
    }

    transcriptionDetailRows.push(connection.row)

    const endpointField = provider?.manifest?.fields?.find(field => field.key === 'endpoint' && field.type === 'url')
    if (endpointField) {
      const defaultEndpoint = String(endpointField.default ?? '')
      const initialCore = snapshotProcessingConfig(settings, providers)
      const effectiveEndpoint = initialCore.providers?.[providerId]?.endpoint ?? defaultEndpoint

      const expander = new Adw.ExpanderRow({
        title: 'Advanced',
        subtitle: '',
        use_markup: false
      })
      const endpointRow = new Adw.EntryRow({
        title: endpointField.label,
        text: String(effectiveEndpoint),
        use_markup: false
      })
      endpointRow.connect('changed', () => {
        const override = normalizeEndpointOverride(endpointRow.get_text(), defaultEndpoint)
        if (override === undefined) {
          delete entry[endpointField.key]
        } else {
          entry[endpointField.key] = override
        }
        saveConfig()
        notifyTranscriptionEdited()
      })
      expander.add_row(endpointRow)
      transcriptionAdvancedRow = expander
      transcriptionDetailRows.push(expander)
    }

    for (const row of transcriptionDetailRows) {
      transcriptionGroup.add(row)
    }
  }

  // Refine is a single OpenAI-compatible pass. Detail rows collapse cleanly
  // when Refine is turned off rather than leaving a wall of dimmed fields.
  const refineGroup = new Adw.PreferencesGroup({
    title: 'Refine',
    description: 'Optional OpenAI-compatible pass after transcription.'
  })
  const refineProviderId = refineProviderIdFor(providers)
  const refineProvider = providers.get(refineProviderId)
  const refineUrlField = refineProvider?.manifest?.fields?.find(field => field.type === 'url')
  const refineSecretField = refineProvider?.manifest?.fields?.find(field => field.type === 'secret')

  const refineConnection = buildConnectionTestRow({
    title: 'Connection',
    runTest: () => runConnectionTest({ settings, providers, role: 'refine' })
  })
  const notifyRefineEdited = () => {
    refineConnection.reset()
    refreshMeta()
  }

  const refineToggle = new Adw.SwitchRow({
    title: 'Enable Refine',
    subtitle: 'Off uses raw transcription.',
    active: config.refine.enabled
  })

  const refineBaseUrl = buildEnvAwareEntryRow({
    title: refineUrlField?.label ?? 'Base URL',
    text: config.refine.baseUrl,
    secret: false,
    envNames: refineUrlField?.env ?? [],
    onChanged: text => {
      config.refine.baseUrl = text.trim()
      saveConfig()
      notifyRefineEdited()
    }
  })

  const refineKey = buildEnvAwareEntryRow({
    title: refineSecretField?.label ?? 'API key',
    text: readProviderSecret(settings, refineProviderId, refineSecretField?.key ?? 'key'),
    secret: true,
    envNames: refineSecretField?.env ?? [],
    onChanged: text => {
      writeProviderSecret(settings, refineProviderId, refineSecretField?.key ?? 'key', text)
      notifyRefineEdited()
    }
  })

  const refineModelRow = new Adw.EntryRow({
    title: 'Model',
    text: config.refine.model,
    use_markup: false
  })
  refineModelRow.connect('changed', () => {
    config.refine.model = refineModelRow.get_text()
    saveConfig()
    notifyRefineEdited()
  })

  const refineReasoningRow = buildComboRow({
    title: 'Reasoning',
    subtitle: 'Off sends reasoning_effort: none.',
    options: REFINE_REASONING_OPTIONS,
    selectedValue: config.refine.reasoningEffort,
    onSelected: value => {
      config.refine.reasoningEffort = value
      saveConfig()
      notifyRefineEdited()
    }
  })

  const refineInstructionsRow = buildTextAreaRow({
    title: 'Instructions',
    text: config.refine.instructions,
    placeholder: 'Describe how to rewrite the transcript.',
    minHeight: 180,
    maxHeight: 420,
    onChanged: text => {
      config.refine.instructions = text
      saveConfig()
    }
  })

  const refineOnErrorRow = buildComboRow({
    title: 'If refine fails',
    options: REFINE_ON_ERROR_OPTIONS,
    selectedValue: config.refine.onError,
    onSelected: value => {
      config.refine.onError = value
      saveConfig()
      refreshMeta()
    }
  })

  const refineDetailRows = [
    refineBaseUrl.row,
    refineKey.row,
    refineModelRow,
    refineReasoningRow,
    refineInstructionsRow,
    refineOnErrorRow,
    refineConnection.row
  ]

  const syncRefineVisibility = () => {
    const visible = Boolean(config.refine.enabled)
    for (const row of refineDetailRows) {
      row.visible = visible
    }
  }

  refineToggle.connect('notify::active', () => {
    if (config.refine.enabled === refineToggle.active) {
      return
    }
    config.refine.enabled = refineToggle.active
    saveConfig()
    syncRefineVisibility()
    notifyRefineEdited()
  })

  refineGroup.add(refineToggle)
  for (const row of refineDetailRows) {
    refineGroup.add(row)
  }

  const securityNote = new Gtk.Label({
    label: 'API keys are stored as plain text in GNOME settings. Leave empty to use environment variables.',
    xalign: 0,
    wrap: true
  })
  securityNote.add_css_class('caption')
  securityNote.add_css_class('dimmed')
  securityNote.add_css_class('toas-group-note')
  refineGroup.add(securityNote)

  refreshMeta = () => {
    const coreConfig = snapshotProcessingConfig(settings, providers)
    const secrets = snapshotProviderSecrets(settings, providers)
    const state = evaluateProcessingState({ config, coreConfig, secrets, providers })

    contextGroup.description = state.context.description
    contextGroup.remove_css_class('toas-context-unused')
    if (!state.context.supported) {
      contextGroup.add_css_class('toas-context-unused')
    }

    if (transcriptionAdvancedRow) {
      transcriptionAdvancedRow.subtitle = state.transcriptionAdvanced.subtitle
    }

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

  page.add(contextGroup)
  page.add(transcriptionGroup)
  page.add(refineGroup)
  return page
}

export function buildRecordingPage(settings) {
  const page = new Adw.PreferencesPage({
    name: 'recording',
    title: 'Recording & Privacy',
    icon_name: 'security-medium-symbolic'
  })

  const recordingGroup = new Adw.PreferencesGroup({ title: 'Recording' })
  recordingGroup.add(
    buildComboRow({
      title: 'Audio quality',
      subtitle: 'Higher sample rates shorten the maximum recording length.',
      options: AUDIO_QUALITY_OPTIONS,
      selectedValue: settings.get_string('audio-quality'),
      onSelected: value => settings.set_string('audio-quality', value)
    })
  )
  recordingGroup.add(
    buildSpinRow(settings, {
      key: 'minimum-recording-duration',
      title: 'Minimum duration',
      subtitle: 'Ignore shorter recordings (ms).',
      lower: 200,
      upper: 2000,
      step: 100,
      page: 100
    })
  )

  const historyGroup = new Adw.PreferencesGroup({ title: 'Local History' })
  const privateModeRow = new Adw.SwitchRow({
    title: 'Private mode',
    subtitle: 'Pause saving new history and recordings; uploads unchanged.'
  })
  settings.bind('private-mode', privateModeRow, 'active', Gio.SettingsBindFlags.DEFAULT)

  historyGroup.add(privateModeRow)
  historyGroup.add(
    buildSpinRow(settings, {
      key: 'history-limit',
      title: 'History entries',
      subtitle: 'Entries kept on this device.',
      lower: 1,
      upper: 1000,
      step: 1,
      page: 10
    })
  )
  historyGroup.add(
    buildSpinRow(settings, {
      key: 'recording-limit',
      title: 'Saved recordings',
      subtitle: 'Audio kept for retries; 0 saves none.',
      lower: 0,
      upper: 1000,
      step: 1,
      page: 10
    })
  )

  page.add(recordingGroup)
  page.add(historyGroup)
  return page
}
