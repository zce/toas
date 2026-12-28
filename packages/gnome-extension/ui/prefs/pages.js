// Libadwaita Preferences pages: General (local behavior & retention) and
// Processing (Transcription, Context, optional Refine, and AI prompt export).

import Adw from 'gi://Adw'
import Gdk from 'gi://Gdk'
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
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
import { HUD_THEMES, getHudTheme } from '../hud/engine.js'
import {
  AUDIO_QUALITY_OPTIONS,
  buildOptimizationPrompt,
  CONTEXT_PLACEHOLDER,
  CUE_OPTIONS,
  describeOptimizationDialog,
  evaluateProcessingState,
  INSTRUCTIONS_PLACEHOLDER,
  normalizeEndpointOverride,
  PANEL_POSITION_OPTIONS,
  panelPositionSubtitle,
  REFINE_ON_ERROR_OPTIONS,
  REFINE_REASONING_OPTIONS
} from './model.js'
import {
  buildComboRow,
  buildConnectionTestRow,
  buildEntryRow,
  buildEnvAwareEntryRow,
  buildShortcutRow,
  buildSpinRow,
  buildTextAreaRow
} from './widgets.js'

const addAll = (parent, items) => items.forEach(item => parent.add(item))

export function buildGeneralPage(settings) {
  const page = new Adw.PreferencesPage({ name: 'general', title: 'General', icon_name: 'preferences-system-symbolic' })

  const recordingGroup = new Adw.PreferencesGroup({ title: 'Recording' })
  addAll(recordingGroup, [
    buildShortcutRow(settings, { title: 'Push-to-talk', subtitle: 'Hold with modifiers, or press to toggle.' }),
    buildComboRow({
      title: 'Audio quality',
      subtitle: 'Higher sample rates shorten the maximum recording length.',
      options: AUDIO_QUALITY_OPTIONS,
      selectedValue: settings.get_string('audio-quality'),
      onSelected: value => settings.set_string('audio-quality', value)
    }),
    buildSpinRow(settings, {
      key: 'minimum-recording-duration',
      title: 'Minimum duration',
      subtitle: 'Ignore shorter recordings (ms).',
      lower: 200,
      upper: 2000,
      step: 100,
      page: 100
    })
  ])

  const outputGroup = new Adw.PreferencesGroup({ title: 'Output' })
  const autoInsert = new Adw.SwitchRow({ title: 'Insert automatically', subtitle: 'Turn off to copy to clipboard.' })
  const restoreClipboard = new Adw.SwitchRow({ title: 'Restore clipboard', subtitle: 'Restore previous text after fallback paste.' })
  settings.bind('auto-paste', autoInsert, 'active', Gio.SettingsBindFlags.DEFAULT)
  settings.bind('restore-clipboard', restoreClipboard, 'active', Gio.SettingsBindFlags.DEFAULT)
  settings.bind('auto-paste', restoreClipboard, 'visible', Gio.SettingsBindFlags.GET)
  addAll(outputGroup, [autoInsert, restoreClipboard])

  const historyGroup = new Adw.PreferencesGroup({ title: 'Local History' })
  const privateModeRow = new Adw.SwitchRow({ title: 'Private mode', subtitle: 'Pause saving new history and recordings; uploads unchanged.' })
  settings.bind('private-mode', privateModeRow, 'active', Gio.SettingsBindFlags.DEFAULT)
  addAll(historyGroup, [
    privateModeRow,
    buildSpinRow(settings, { key: 'history-limit', title: 'History entries', subtitle: 'Entries kept on this device.', lower: 1, upper: 1000, step: 1, page: 10 }),
    buildSpinRow(settings, { key: 'recording-limit', title: 'Saved recordings', subtitle: 'Audio kept for retries; 0 saves none.', lower: 0, upper: 1000, step: 1, page: 10 })
  ])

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

  const appearanceGroup = new Adw.PreferencesGroup({ title: 'Appearance' })
  const selectedTheme = getHudTheme(settings.get_string('hud-theme'))
  const hudThemeRow = buildComboRow({
    title: 'HUD theme',
    subtitle: selectedTheme.description,
    options: HUD_THEMES.map(theme => ({ value: theme.id, label: theme.label })),
    selectedValue: selectedTheme.id,
    onSelected: value => {
      settings.set_string('hud-theme', value)
      hudThemeRow.subtitle = getHudTheme(value).description
    }
  })
  addAll(appearanceGroup, [hudThemeRow])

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

  addAll(page, [recordingGroup, outputGroup, historyGroup, topBarGroup, appearanceGroup, feedbackGroup])
  return page
}

export function buildProcessingPage(settings, providers, { onToast = null } = {}) {
  const page = new Adw.PreferencesPage({ name: 'processing', title: 'Processing', icon_name: 'system-run-symbolic' })
  const banner = new Adw.Banner({ title: '', revealed: false, use_markup: false })
  banner.add_css_class('toas-config-banner')
  page.banner = banner

  const config = readProcessingConfig(settings, providers)
  let saveTimerId = 0
  let saveDirty = false
  let metaDirty = false

  const cancelSaveTimer = () => {
    if (saveTimerId) {
      GLib.source_remove(saveTimerId)
      saveTimerId = 0
    }
  }
  const flushPendingConfig = ({ clearMeta = true } = {}) => {
    cancelSaveTimer()
    if (clearMeta) metaDirty = false
    if (saveDirty) {
      saveDirty = false
      writeProcessingConfig(settings, config)
    }
  }
  const flushPendingEdits = () => {
    const hadMeta = metaDirty
    cancelSaveTimer()
    if (saveDirty) {
      saveDirty = false
      writeProcessingConfig(settings, config)
    }
    if (hadMeta) {
      metaDirty = false
      refreshMeta()
    }
  }
  const saveConfig = () => {
    cancelSaveTimer()
    saveDirty = false
    metaDirty = false
    writeProcessingConfig(settings, config)
  }
  const scheduleSaveConfig = (needsMeta = false) => {
    saveDirty = true
    if (needsMeta) metaDirty = true
    cancelSaveTimer()
    saveTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
      saveTimerId = 0
      flushPendingEdits()
      return GLib.SOURCE_REMOVE
    })
  }
  const scheduleMetaRefresh = () => {
    metaDirty = true
    cancelSaveTimer()
    saveTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
      saveTimerId = 0
      flushPendingEdits()
      return GLib.SOURCE_REMOVE
    })
  }
  // On unmap, persist pending config but preserve metaDirty so switching back
  // to Processing refreshes the banner/subtitles on map; on destroy/close,
  // persist config only without touching tearing-down widgets.
  page.connect('unmap', () => flushPendingConfig({ clearMeta: false }))
  page.connect('map', () => {
    if (metaDirty) refreshMeta()
  })
  page.connect('destroy', () => flushPendingConfig({ clearMeta: true }))

  let lastState = null

  const copyOptimizationPrompt = (target, history = readRecentHistory(30)) => {
    flushPendingEdits()
    const capabilities = lastState?.primary?.capabilities
    const prompt = buildOptimizationPrompt({
      target,
      context: settings.get_string('context'),
      instructions: config.refine.instructions,
      refineEnabled: config.refine.enabled,
      transcriptionSupportsContext: Boolean(capabilities?.context),
      transcriptionContextMaxChars: capabilities?.contextMaxChars ?? null,
      history
    })
    Gdk.Display.get_default()?.get_clipboard().set(prompt)
    const hasSamples = history.some(entry => entry?.status === 'ok')
    const label = target === 'refine' ? 'Refine Instructions' : 'Context'
    onToast?.(hasSamples ? `Copied optimization prompt for ${label}` : `Copied optimization prompt for ${label} (no local history yet)`)
  }

  const buildOptimizeDialog = () => {
    const history = readRecentHistory(30)
    const dialog = new Adw.Dialog({ title: 'Optimize with AI', content_width: 460 })
    const toolbar = new Adw.ToolbarView()
    toolbar.add_top_bar(new Adw.HeaderBar())

    const dialogPage = new Adw.PreferencesPage()
    const group = new Adw.PreferencesGroup({ description: describeOptimizationDialog(history) })

    const addPromptRow = ({ title, subtitle, target, sensitive = true }) => {
      const button = new Gtk.Button({
        valign: Gtk.Align.CENTER,
        sensitive,
        child: new Adw.ButtonContent({ icon_name: 'edit-copy-symbolic', label: 'Copy' })
      })
      button.connect('clicked', () => {
        copyOptimizationPrompt(target, history)
        dialog.close()
      })
      const row = new Adw.ActionRow({ title, subtitle, sensitive, use_markup: false })
      row.add_suffix(button)
      row.activatable_widget = button
      group.add(row)
    }

    addPromptRow({
      title: 'Context',
      subtitle: 'Spot missing terms, names, or phrasing to improve recognition.',
      target: 'context'
    })
    addPromptRow({
      title: 'Refine Instructions',
      subtitle: config.refine.enabled
        ? 'Compare raw and refined outputs to tighten rewrite rules.'
        : 'Enable Refine to optimize Refine Instructions.',
      target: 'refine',
      sensitive: Boolean(config.refine.enabled)
    })

    dialogPage.add(group)
    toolbar.set_content(dialogPage)
    dialog.set_child(toolbar)
    return dialog
  }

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
      runTest: () => {
        flushPendingEdits()
        return runConnectionTest({ settings, providers, role: 'primary' })
      }
    })
    const onEdited = () => {
      connection.reset()
      scheduleMetaRefresh()
    }

    const secretField = provider?.manifest?.fields?.find(field => field.type === 'secret')
    if (secretField) {
      transcriptionDetailRows.push(buildEnvAwareEntryRow({
        title: secretField.label,
        text: readProviderSecret(settings, providerId, secretField.key),
        secret: true,
        envNames: secretField.env,
        placeholder: 'Paste API key',
        onChanged: text => {
          writeProviderSecret(settings, providerId, secretField.key, text)
          onEdited()
        }
      }).row)
    }

    const selectionFields = provider?.manifest?.selectionFields || []
    const modelField = selectionFields.find(field => field.key === 'model')
    if (modelField) {
      const defaultModel = String(provider.manifest.defaults?.audio?.[modelField.key] ?? '')
      transcriptionDetailRows.push(buildEntryRow({
        title: modelField.label,
        text: String(entry[modelField.key] ?? defaultModel),
        placeholder: defaultModel,
        onChanged: text => {
          entry[modelField.key] = text
          scheduleSaveConfig(true)
          connection.reset()
        }
      }))
    }

    transcriptionDetailRows.push(connection.row)

    const advancedRows = []
    for (const field of selectionFields) {
      if (field.key === 'model') continue
      const defaultValue = String(provider.manifest.defaults?.audio?.[field.key] ?? '')
      advancedRows.push(buildEntryRow({
        title: field.label,
        text: String(entry[field.key] ?? defaultValue),
        placeholder: defaultValue,
        onChanged: text => {
          entry[field.key] = text
          scheduleSaveConfig(true)
          connection.reset()
        }
      }))
    }

    const endpointField = provider?.manifest?.fields?.find(field => field.key === 'endpoint' && field.type === 'url')
    if (endpointField) {
      const defaultEndpoint = String(endpointField.default ?? '')
      const effectiveEndpoint = toCoreConfig(config, providers, { resolveEnv: true }).providers?.[providerId]?.endpoint ?? defaultEndpoint
      advancedRows.push(buildEntryRow({
        title: endpointField.label,
        text: String(effectiveEndpoint),
        placeholder: defaultEndpoint,
        onChanged: text => {
          const override = normalizeEndpointOverride(text, defaultEndpoint)
          if (override === undefined) delete entry[endpointField.key]
          else entry[endpointField.key] = override
          scheduleSaveConfig(true)
          connection.reset()
        }
      }))
    }

    if (advancedRows.length > 0) {
      const expander = new Adw.ExpanderRow({ title: 'Advanced', subtitle: '', use_markup: false })
      advancedRows.forEach(row => expander.add_row(row))
      transcriptionAdvancedRow = expander
      transcriptionDetailRows.push(expander)
    }

    addAll(transcriptionGroup, transcriptionDetailRows)
  }

  const contextGroup = new Adw.PreferencesGroup({ title: 'Context' })
  contextGroup.add(buildTextAreaRow({
    placeholder: CONTEXT_PLACEHOLDER,
    minHeight: 220,
    maxHeight: 440,
    bindSettings: { settings, key: 'context' }
  }))

  const refineGroup = new Adw.PreferencesGroup({
    title: 'Refine',
    description: 'Optional OpenAI-compatible pass after transcription.'
  })
  const refineProviderId = refineProviderIdFor(providers)
  const refineFields = providers.get(refineProviderId)?.manifest?.fields || []
  const refineUrlField = refineFields.find(field => field.type === 'url')
  const refineSecretField = refineFields.find(field => field.type === 'secret')

  const refineConnection = buildConnectionTestRow({
    title: 'Connection',
    runTest: () => {
      flushPendingEdits()
      return runConnectionTest({ settings, providers, role: 'refine' })
    }
  })
  const onRefineEdited = () => {
    refineConnection.reset()
    refreshMeta()
  }

  const refineToggle = new Adw.SwitchRow({ title: 'Enable Refine', subtitle: 'Off uses raw transcription.', active: config.refine.enabled })

  const refineAdvancedRow = new Adw.ExpanderRow({ title: 'Advanced', subtitle: '', use_markup: false })
  refineAdvancedRow.add_row(buildComboRow({
    title: 'Reasoning',
    subtitle: 'Off sends reasoning_effort: none.',
    options: REFINE_REASONING_OPTIONS,
    selectedValue: config.refine.reasoningEffort,
    onSelected: value => {
      config.refine.reasoningEffort = value
      saveConfig()
      onRefineEdited()
    }
  }))
  refineAdvancedRow.add_row(buildComboRow({
    title: 'If refine fails',
    options: REFINE_ON_ERROR_OPTIONS,
    selectedValue: config.refine.onError,
    onSelected: value => {
      config.refine.onError = value
      saveConfig()
      refreshMeta()
    }
  }))

  const refineDetailRows = [
    buildEnvAwareEntryRow({
      title: refineUrlField?.label ?? 'Base URL',
      text: config.refine.baseUrl,
      envNames: refineUrlField?.env ?? [],
      placeholder: 'https://api.openai.com/v1',
      onChanged: text => {
        config.refine.baseUrl = text.trim()
        scheduleSaveConfig(true)
        refineConnection.reset()
      }
    }).row,
    buildEnvAwareEntryRow({
      title: refineSecretField?.label ?? 'API key',
      text: readProviderSecret(settings, refineProviderId, refineSecretField?.key ?? 'key'),
      secret: true,
      envNames: refineSecretField?.env ?? [],
      placeholder: 'Paste API key',
      onChanged: text => {
        writeProviderSecret(settings, refineProviderId, refineSecretField?.key ?? 'key', text)
        refineConnection.reset()
        scheduleMetaRefresh()
      }
    }).row,
    buildEntryRow({
      title: 'Model',
      text: config.refine.model,
      placeholder: 'e.g. gpt-4o-mini, gemma4',
      onChanged: text => {
        config.refine.model = text
        scheduleSaveConfig(true)
        refineConnection.reset()
      }
    }),
    refineConnection.row,
    buildTextAreaRow({
      title: 'Instructions',
      text: config.refine.instructions,
      placeholder: INSTRUCTIONS_PLACEHOLDER,
      minHeight: 260,
      maxHeight: 520,
      onChanged: text => {
        config.refine.instructions = text
        scheduleSaveConfig(false)
      }
    }),
    refineAdvancedRow
  ]

  const syncRefineVisibility = () => {
    const enabled = Boolean(config.refine.enabled)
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

  const optimizeGroup = new Adw.PreferencesGroup()
  const optimizeRow = new Adw.ActionRow({
    title: 'Optimize with AI',
    subtitle: 'Copy your settings and recent local history for an external AI assistant.',
    activatable: true,
    use_markup: false
  })
  optimizeRow.add_suffix(new Gtk.Image({ icon_name: 'go-next-symbolic' }))
  optimizeRow.connect('activated', () => buildOptimizeDialog().present(optimizeRow))
  optimizeGroup.add(optimizeRow)

  refreshMeta = () => {
    metaDirty = false
    const coreConfig = toCoreConfig(config, providers, { resolveEnv: true })
    const secrets = snapshotProviderSecrets(settings, providers)
    const state = evaluateProcessingState({ config, coreConfig, secrets, providers })
    lastState = state

    contextGroup.description = state.context.description
    if (state.context.supported) contextGroup.remove_css_class('toas-context-unused')
    else contextGroup.add_css_class('toas-context-unused')

    if (transcriptionAdvancedRow) transcriptionAdvancedRow.subtitle = state.transcriptionAdvanced.subtitle
    refineAdvancedRow.subtitle = state.refineAdvanced.subtitle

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
  page._primaryReady = Boolean(lastState?.primary?.issues?.length === 0)
  page._flushPendingConfig = flushPendingConfig

  addAll(page, [transcriptionGroup, contextGroup, refineGroup, optimizeGroup])
  return page
}
