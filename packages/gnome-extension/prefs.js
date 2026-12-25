import Adw from 'gi://Adw'
import Gdk from 'gi://Gdk'
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
import Gtk from 'gi://Gtk'
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js'

import {
  providerIdsFor,
  readProcessingConfig,
  runConnectionTest,
  snapshotProcessingConfig,
  snapshotProviderSecrets,
  switchProcessingProvider,
  writeProcessingConfig
} from './host/config.js'
import { CUE_STYLES, DEFAULT_START_CUE, DEFAULT_END_CUE } from './host/earcon-synthesis.js'
import {
  CLOCK_SIDE_VALUES,
  PANEL_POSITION_VALUES
} from './ui/panel-placement.js'
import { inspectSelection, secretKey } from './core/process.js'
import { providers as providerRegistry } from './core/providers/registry.js'

// Combo-row order for the "On refine failure" setting.
const REFINE_ON_ERROR_VALUES = ['fallback', 'abort']

// Captures a shortcut live: bare modifiers prompt for another key, Escape
// cancels, Backspace disables, and a valid combo commits after a short
// debounce so fast keypresses replace each other.
function buildShortcutControl(settings) {
  const label = new Adw.ShortcutLabel({ disabled_text: 'Disabled' })
  const button = new Gtk.Button({ valign: Gtk.Align.CENTER, child: label })
  button.add_css_class('flat')

  const showShortcut = () => {
    label.accelerator = settings.get_strv('push-to-talk')[0] || ''
    label.disabled_text = 'Disabled'
  }
  const showPrompt = text => {
    label.accelerator = ''
    label.disabled_text = text
  }

  let editing = false
  let controller = null
  let debounceId = 0

  const stopEditing = () => {
    editing = false
    if (controller) {
      button.remove_controller(controller)
      controller = null
    }
    if (debounceId) {
      GLib.source_remove(debounceId)
      debounceId = 0
    }
    showShortcut()
  }

  button.connect('clicked', () => {
    if (editing) {
      stopEditing()
      return
    }

    editing = true
    showPrompt('Press shortcut…')
    controller = new Gtk.EventControllerKey()
    button.add_controller(controller)

    controller.connect('key-pressed', (_ec, keyval, keycode, mask) => {
      if (debounceId) {
        GLib.source_remove(debounceId)
        debounceId = 0
      }

      mask &= Gtk.accelerator_get_default_mod_mask()
      if (mask === 0) {
        if (keyval === Gdk.KEY_Escape) {
          stopEditing()
          return Gdk.EVENT_STOP
        }
        if (keyval === Gdk.KEY_BackSpace) {
          settings.set_strv('push-to-talk', [])
          stopEditing()
          return Gdk.EVENT_STOP
        }
      }

      // Bare modifier presses keep waiting for a non-modifier key.
      const bareModifiers = [
        Gdk.KEY_Shift_L,
        Gdk.KEY_Shift_R,
        Gdk.KEY_Control_L,
        Gdk.KEY_Control_R,
        Gdk.KEY_Alt_L,
        Gdk.KEY_Alt_R,
        Gdk.KEY_Super_L,
        Gdk.KEY_Super_R,
        Gdk.KEY_Meta_L,
        Gdk.KEY_Meta_R
      ]
      if (bareModifiers.includes(keyval)) {
        showPrompt('Add a key…')
        return Gdk.EVENT_STOP
      }

      const accelerator = Gtk.accelerator_name_with_keycode(null, keyval, keycode, mask)
      if (!accelerator || !Gtk.accelerator_valid(keyval, mask)) {
        showPrompt('Invalid shortcut')
        return Gdk.EVENT_STOP
      }

      label.accelerator = accelerator
      label.disabled_text = ''
      debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
        debounceId = 0
        settings.set_strv('push-to-talk', [accelerator])
        stopEditing()
        return GLib.SOURCE_REMOVE
      })
      return Gdk.EVENT_STOP
    })
  })

  showShortcut()
  return button
}

export default class ToasPreferences extends ExtensionPreferences {
  fillPreferencesWindow(window) {
    const settings = this.getSettings()

    const cssProvider = loadPrefsCss(this.path)
    window.connect('close-request', () => {
      Gtk.StyleContext.remove_provider_for_display(Gdk.Display.get_default(), cssProvider)
      return false
    })
    window.search_enabled = false

    const page = new Adw.PreferencesPage({
      title: 'toas',
      icon_name: 'audio-input-microphone-symbolic'
    })
    const configurationBanner = new Adw.Banner({ title: '', revealed: false, use_markup: false })
    configurationBanner.add_css_class('toas-config-banner')
    page.banner = configurationBanner

    const { processingGroup, contextGroup } = buildProcessingGroups(settings, configurationBanner)
    page.add(buildInputGroup(settings))
    page.add(processingGroup)
    page.add(contextGroup)
    page.add(buildLocalGroup(settings))
    window.add(page)
  }
}

// Voice input group: shortcut capture and delivery toggles.
function buildInputGroup(settings) {
  const group = new Adw.PreferencesGroup({
    title: 'Voice Input',
    description: 'Set how voice input starts and delivers results.'
  })

  const shortcutRow = new Adw.ActionRow({
    title: 'Shortcut',
    subtitle: 'Hold to record; release to process your speech.'
  })
  const shortcutControl = buildShortcutControl(settings)
  shortcutRow.add_suffix(shortcutControl)
  shortcutRow.activatable_widget = shortcutControl

  const autoInsert = new Adw.SwitchRow({
    title: 'Insert automatically',
    subtitle: 'Insert into the focused app, or copy to clipboard.'
  })
  settings.bind('auto-paste', autoInsert, 'active', Gio.SettingsBindFlags.DEFAULT)

  const restoreClipboard = new Adw.SwitchRow({
    title: 'Restore clipboard',
    subtitle: 'Restore clipboard text after fallback paste.'
  })
  settings.bind('restore-clipboard', restoreClipboard, 'active', Gio.SettingsBindFlags.DEFAULT)
  // Restoring only makes sense when results are inserted automatically.
  settings.bind('auto-paste', restoreClipboard, 'visible', Gio.SettingsBindFlags.GET)

  const cueOptions = ['none', ...CUE_STYLES]
  const cueLabels = ['None', 'Tap', 'Crystal', 'Pulse', 'Halo']
  const soundRow = (kind, title, subtitle) => {
    const key = `sound-${kind}-style`
    const requested = settings.get_string(key)
    const fallback = kind === 'start' ? DEFAULT_START_CUE : DEFAULT_END_CUE
    const row = new Adw.ComboRow({
      title,
      subtitle,
      model: Gtk.StringList.new(cueLabels),
      selected: cueOptions.indexOf(cueOptions.includes(requested) ? requested : fallback)
    })
    row.connect('notify::selected', () => settings.set_string(key, cueOptions[row.selected]))
    return row
  }

  const positionRow = new Adw.ComboRow({
    title: 'Top bar position',
    subtitle: 'Place the microphone on the left, beside the clock, or on the right.',
    model: Gtk.StringList.new(['Left', 'Center', 'Right']),
    selected: Math.max(0, PANEL_POSITION_VALUES.indexOf(settings.get_string('panel-position')))
  })

  const clockSideRow = new Adw.ComboRow({
    title: 'Clock side',
    subtitle: 'Place the microphone to the left or right of the clock; the clock shifts by half its width.',
    model: Gtk.StringList.new(['Left of clock', 'Right of clock']),
    selected: Math.max(0, CLOCK_SIDE_VALUES.indexOf(settings.get_string('clock-side')))
  })
  const syncClockSideVisibility = () => {
    clockSideRow.visible = PANEL_POSITION_VALUES[positionRow.selected] === 'center'
  }
  positionRow.connect('notify::selected', () => {
    settings.set_string('panel-position', PANEL_POSITION_VALUES[positionRow.selected] ?? 'right')
    syncClockSideVisibility()
  })
  clockSideRow.connect('notify::selected', () => {
    settings.set_string('clock-side', CLOCK_SIDE_VALUES[clockSideRow.selected] ?? 'right')
  })
  syncClockSideVisibility()

  group.add(shortcutRow)
  group.add(positionRow)
  group.add(clockSideRow)
  group.add(autoInsert)
  group.add(restoreClipboard)
  group.add(soundRow('start', 'Start sound', 'Play a cue when recording starts; None skips it.'))
  group.add(soundRow('end', 'Stop sound', 'Play after a valid recording; None skips the cue.'))

  const matrixHud = new Adw.SwitchRow({
    title: 'Experimental UI',
    subtitle: 'Use the dot-matrix HUD instead of the standard overlay.'
  })
  settings.bind('experimental-matrix-hud', matrixHud, 'active', Gio.SettingsBindFlags.DEFAULT)
  group.add(matrixHud)
  return group
}

// Processing and Context are sibling groups. The Processing rows rebuild on
// every provider/selection change, and the banner mirrors the first
// configuration issue across both roles.
function buildProcessingGroups(settings, configurationBanner) {
  const processingGroup = new Adw.PreferencesGroup({
    title: 'Processing',
    description: 'Send recorded audio to your chosen provider.'
  })
  const contextGroup = new Adw.PreferencesGroup({
    title: 'Context',
    description: 'Share names, terms, and context with supported providers.'
  })
  contextGroup.add(
    textAreaRow(settings, 'context', {
      placeholder: 'Names, acronyms, or background that can aid recognition.',
      minHeight: 140,
      maxHeight: 260
    })
  )

  const processingConfig = readProcessingConfig(settings, providerRegistry)
  const saveProcessingConfig = () => writeProcessingConfig(settings, processingConfig)
  const providerLabel = id => providerRegistry.get(id)?.manifest?.label ?? id
  const primaryProviderIds = providerIdsFor(providerRegistry, 'audio')
  const refineProviderIds = providerIdsFor(providerRegistry, 'text', true)

  let processingRows = []
  const replaceProcessingRows = rows => {
    for (const row of processingRows) {
      processingGroup.remove(row)
    }
    processingRows = rows
    for (const row of processingRows) {
      processingGroup.add(row)
    }
  }

  const renderProcessing = () => {
    let refreshMeta = () => {}
    const rows = []

    const primaryProviderRow = new Adw.ComboRow({
      title: 'Provider',
      model: Gtk.StringList.new(primaryProviderIds.map(providerLabel)),
      selected: Math.max(0, primaryProviderIds.indexOf(processingConfig.primary.provider))
    })
    primaryProviderRow.connect('notify::selected', () => {
      const id = primaryProviderIds[primaryProviderRow.selected] ?? primaryProviderIds[0]
      if (!id || id === processingConfig.primary.provider) {
        return
      }
      switchProcessingProvider(processingConfig, 'primary', id, providerRegistry)
      saveProcessingConfig()
      renderProcessing()
    })
    rows.push(primaryProviderRow)

    const primaryFields = buildProviderRows({
      settings,
      providerId: processingConfig.primary.provider,
      input: 'audio',
      config: processingConfig,
      selection: processingConfig.primary,
      includeProviderFields: true,
      save: saveProcessingConfig,
      onChanged: () => refreshMeta()
    })
    rows.push(...primaryFields.selectionRows, ...primaryFields.providerRows)
    rows.push(buildConnectionRow({ settings, role: 'primary' }).row)

    const refineExpander = new Adw.ExpanderRow({
      title: 'Refine',
      subtitle: 'Refine transcription; may add processing time and cost.',
      show_enable_switch: true,
      enable_expansion: processingConfig.refine.enabled
    })
    const refineProviderRow = new Adw.ComboRow({
      title: 'Provider',
      model: Gtk.StringList.new(refineProviderIds.map(providerLabel)),
      selected: Math.max(0, refineProviderIds.indexOf(processingConfig.refine.provider))
    })
    refineProviderRow.connect('notify::selected', () => {
      const id = refineProviderIds[refineProviderRow.selected] ?? refineProviderIds[0]
      if (!id || id === processingConfig.refine.provider) {
        return
      }
      switchProcessingProvider(processingConfig, 'refine', id, providerRegistry)
      saveProcessingConfig()
      renderProcessing()
    })
    refineExpander.add_row(refineProviderRow)

    const refineFields = buildProviderRows({
      settings,
      providerId: processingConfig.refine.provider,
      input: 'text',
      config: processingConfig,
      selection: processingConfig.refine,
      // Shared providers already show their fields under the primary role.
      includeProviderFields: processingConfig.refine.provider !== processingConfig.primary.provider,
      save: saveProcessingConfig,
      onChanged: () => refreshMeta()
    })
    for (const row of [...refineFields.selectionRows, ...refineFields.providerRows]) {
      refineExpander.add_row(row)
    }

    refineExpander.add_row(
      textAreaValueRow('Instructions', {
        text: processingConfig.refine.instructions,
        placeholder: 'Describe how you want the transcription rewritten.',
        onChanged: text => {
          processingConfig.refine.instructions = text
          saveProcessingConfig()
        },
        minHeight: 120,
        maxHeight: 260
      })
    )

    const refineOnErrorRow = new Adw.ComboRow({
      title: 'On refine failure',
      subtitle: 'Use the original transcript or stop on refine failure.',
      model: Gtk.StringList.new(['Use transcription', 'Fail voice input']),
      selected: Math.max(0, REFINE_ON_ERROR_VALUES.indexOf(processingConfig.refine.onError))
    })
    refineOnErrorRow.connect('notify::selected', () => {
      processingConfig.refine.onError = REFINE_ON_ERROR_VALUES[refineOnErrorRow.selected] ?? 'fallback'
      saveProcessingConfig()
      refreshMeta()
    })
    refineExpander.add_row(refineOnErrorRow)
    refineExpander.add_row(buildConnectionRow({ settings, role: 'refine' }).row)
    refineExpander.connect('notify::enable-expansion', () => {
      if (processingConfig.refine.enabled === refineExpander.enable_expansion) {
        return
      }
      processingConfig.refine.enabled = refineExpander.enable_expansion
      saveProcessingConfig()
      renderProcessing()
    })
    rows.push(refineExpander)

    const advancedRows = [...primaryFields.advancedRows, ...(processingConfig.refine.enabled ? refineFields.advancedRows : [])]
    if (advancedRows.length > 0) {
      const advancedExpander = new Adw.ExpanderRow({ title: 'Advanced' })
      for (const row of advancedRows) {
        advancedExpander.add_row(row)
      }
      rows.push(advancedExpander)
    }

    const securityNote = new Gtk.Label({
      label: 'API keys entered here are stored as plain text in GNOME settings. Environment variables can be used instead.',
      xalign: 0,
      wrap: true
    })
    securityNote.add_css_class('caption')
    securityNote.add_css_class('dimmed')
    securityNote.add_css_class('toas-group-note')
    rows.push(securityNote)

    refreshMeta = () => {
      const resolvedConfig = snapshotProcessingConfig(settings, providerRegistry)
      const secrets = snapshotProviderSecrets(settings, providerRegistry)
      const inspect = (selection, role) =>
        inspectSelection({
          providers: providerRegistry,
          selection,
          providerValues: resolvedConfig.providers[selection.provider] || {},
          role,
          secrets
        })
      const primary = inspect(processingConfig.primary, 'primary')
      const refine = inspect(processingConfig.refine, 'refine')

      updateContextGroup(contextGroup, primary, refine, processingConfig)
      updateConfigurationBanner(configurationBanner, primary, refine, processingConfig)
    }

    replaceProcessingRows(rows)
    refreshMeta()
  }

  renderProcessing()
  return { processingGroup, contextGroup }
}

// Dims the Context group and rewrites its description when the resolved
// selections cannot use Context at all.
function updateContextGroup(contextGroup, primary, refine, processingConfig) {
  const contextSupported = Boolean(primary.capabilities?.context || (processingConfig.refine.enabled && refine.capabilities?.context))
  contextGroup.remove_css_class('toas-context-unused')
  if (!contextSupported) {
    contextGroup.add_css_class('toas-context-unused')
  }
  contextGroup.description = contextSupported
    ? 'Share names, terms, and context with supported providers.'
    : 'Not used by the selected processing providers.'
}

// First issue wins: primary errors, then refine (error style under the abort
// policy, warning under fallback).
function updateConfigurationBanner(banner, primary, refine, processingConfig) {
  let status = null
  if (primary.issues.length > 0) {
    status = {
      style: 'error',
      title: `Voice input: ${primary.issues[0]?.message ?? 'Provider settings need attention'}`
    }
  } else if (processingConfig.refine.enabled && refine.issues.length > 0) {
    status = {
      style: processingConfig.refine.onError === 'abort' ? 'error' : 'warning',
      title: `Refine: ${refine.issues[0]?.message ?? 'Provider settings need attention'}`
    }
  }

  banner.remove_css_class('warning')
  banner.remove_css_class('error')
  if (status) {
    banner.add_css_class(status.style)
    banner.title = status.title
    banner.revealed = true
  } else {
    banner.title = ''
    banner.revealed = false
  }
}

// Recording & History group: capture quality plus local retention limits.
function buildLocalGroup(settings) {
  const group = new Adw.PreferencesGroup({
    title: 'Recording &amp; History',
    description: 'Control recording quality and local retention.'
  })

  const qualityValues = ['minimum', 'low', 'standard', 'high', 'maximum']
  const qualityRow = new Adw.ComboRow({
    title: 'Audio quality',
    subtitle: 'Higher rates use more space and shorten recording time.',
    model: Gtk.StringList.new([
      'Minimum · 8 kHz · ~26 min',
      'Low · 12 kHz · ~17 min',
      'Standard · 16 kHz · ~13 min',
      'High · 24 kHz · ~9 min',
      'Maximum · 48 kHz · ~4 min'
    ]),
    selected: Math.max(0, qualityValues.indexOf(settings.get_string('audio-quality')))
  })
  qualityRow.connect('notify::selected', () => {
    settings.set_string('audio-quality', qualityValues[qualityRow.selected] ?? 'standard')
  })

  const minimumRecordingRow = new Adw.SpinRow({
    title: 'Minimum recording',
    subtitle: 'Ignore recordings shorter than this duration (ms).',
    adjustment: new Gtk.Adjustment({
      lower: 200,
      upper: 2000,
      step_increment: 100,
      page_increment: 100,
      value: settings.get_uint('minimum-recording-duration')
    }),
    digits: 0,
    numeric: true
  })
  minimumRecordingRow.connect('notify::value', () => {
    settings.set_uint('minimum-recording-duration', Math.round(minimumRecordingRow.value))
  })

  group.add(qualityRow)
  group.add(minimumRecordingRow)
  group.add(spinRow(settings, 'history-limit', 'History entries', 1, 1000,
    'Keep this many history entries on this device.'))
  group.add(spinRow(settings, 'recording-limit', 'Saved recordings', 0, 1000,
    'Keep recordings for retries; 0 saves none.'))
  return group
}

// Build only the rows for the currently selected Provider. Provider changes
// rebuild the small Processing group instead of maintaining hidden controls
// for every possible Provider.
function buildProviderRows({ settings, providerId, input, config, selection, includeProviderFields, save, onChanged }) {
  const provider = providerRegistry.get(providerId)
  const selectionRows = []
  const providerRows = []
  const advancedRows = []
  // Display the same effective endpoint used for processing, including env
  // overrides and old saved blank values that resolve to manifest defaults.
  const effectiveValues = includeProviderFields
    ? snapshotProcessingConfig(settings, providerRegistry).providers[providerId] ?? {}
    : {}

  if (includeProviderFields) {
    for (const field of provider?.manifest?.fields || []) {
      if (field.type === 'secret') {
        const control = secretRow({ settings, providerId, field })
        control.onChange(onChanged)
        providerRows.push(control.row)
        continue
      }

      // Endpoint overrides with a manifest default are advanced controls;
      // they hide in the Advanced expander to keep the main flow minimal.
      const advanced = field.type === 'url' && Object.hasOwn(field, 'default')
      const row = new Adw.EntryRow({
        title: advanced ? `${provider.manifest.label} ${field.label}` : field.label,
        text: String(effectiveValues[field.key] ?? field.default ?? ''),
        use_markup: false
      })
      row.connect('changed', () => {
        const values = (config.providers[providerId] ??= {})
        values[field.key] = row.get_text()
        save()
        onChanged()
      })
      ;(advanced ? advancedRows : providerRows).push(row)
    }
  }

  for (const field of provider?.manifest?.selectionFields || []) {
    if (field.inputs !== undefined && !field.inputs.includes(input)) {
      continue
    }
    const targetRows = field.advanced ? advancedRows : selectionRows
    targetRows.push(
      selectionFieldRow(field, selection.values[field.key] ?? field.default ?? '', value => {
        selection.values[field.key] = value
        save()
        onChanged()
      })
    )
  }

  return { selectionRows, providerRows, advancedRows }
}

function selectionFieldRow(field, value, onChanged) {
  if (Array.isArray(field.choices) && field.choices.length > 0) {
    const selected = field.choices.findIndex(choice => String(choice.value) === String(value))
    const row = new Adw.ComboRow({
      title: field.label,
      subtitle: field.subtitle ?? '',
      model: Gtk.StringList.new(field.choices.map(choice => choice.label ?? choice.value)),
      selected: Math.max(0, selected),
      use_markup: false
    })
    row.connect('notify::selected', () => {
      const choice = field.choices[row.selected]
      if (choice) {
        onChanged(String(choice.value))
      }
    })
    return row
  }

  const row = new Adw.EntryRow({ title: field.label, text: String(value), use_markup: false })
  row.connect('changed', () => onChanged(row.get_text()))
  return row
}

function textAreaValueRow(title, { text = '', placeholder = '', onChanged, minHeight = 92, maxHeight = 200 } = {}) {
  const { row, buffer } = buildTextAreaRow({ title, placeholder, minHeight, maxHeight })
  buffer.set_text(text, -1)
  buffer.connect('changed', () => onChanged(buffer.text))
  return row
}

function textAreaRow(settings, key, { defaultText = '', placeholder = '', minHeight = 92, maxHeight = 180 } = {}) {
  const { row, buffer } = buildTextAreaRow({ placeholder, minHeight, maxHeight })
  const stored = settings.get_string(key)
  buffer.set_text(stored || defaultText, -1)
  settings.bind(key, buffer, 'text', Gio.SettingsBindFlags.DEFAULT)
  return row
}

// A multiline TextView laid out directly on the row surface. An optional
// placeholder label overlays the view until the buffer has content.
function buildTextAreaRow({ title = null, placeholder = '', minHeight, maxHeight }) {
  const row = new Adw.PreferencesRow({ activatable: false, selectable: false })
  row.add_css_class('toas-multiline-row')
  if (!title) {
    row.add_css_class('toas-multiline-standalone')
  }

  const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL })
  row.set_child(box)

  if (title) {
    const caption = new Gtk.Label({ label: title, xalign: 0 })
    caption.add_css_class('toas-multiline-caption')
    box.append(caption)
  }

  const buffer = new Gtk.TextBuffer()
  const view = new Gtk.TextView({
    buffer,
    wrap_mode: Gtk.WrapMode.WORD_CHAR,
    accepts_tab: false,
    hexpand: true
  })
  const scroller = new Gtk.ScrolledWindow({
    hscrollbar_policy: Gtk.PolicyType.NEVER,
    vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
    min_content_height: minHeight,
    max_content_height: maxHeight,
    propagate_natural_height: true,
    child: view
  })

  if (placeholder) {
    const placeholderLabel = new Gtk.Label({
      label: placeholder,
      xalign: 0,
      wrap: true,
      halign: Gtk.Align.FILL,
      valign: Gtk.Align.START,
      can_target: false
    })
    placeholderLabel.add_css_class('dimmed')
    placeholderLabel.add_css_class('toas-multiline-placeholder')

    const overlay = new Gtk.Overlay({ child: scroller })
    overlay.add_overlay(placeholderLabel)
    buffer.connect('changed', () => {
      placeholderLabel.visible = buffer.text.length === 0
    })
    box.append(overlay)
  } else {
    box.append(scroller)
  }

  return { row, buffer }
}

function loadPrefsCss(path) {
  const provider = new Gtk.CssProvider()
  provider.load_from_path(`${path}/prefs.css`)
  Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
  return provider
}

function spinRow(settings, key, title, lower, upper, subtitle) {
  const row = new Adw.SpinRow({
    title,
    subtitle,
    adjustment: new Gtk.Adjustment({
      lower,
      upper,
      step_increment: 1,
      page_increment: 10,
      value: settings.get_uint(key)
    }),
    digits: 0,
    numeric: true
  })
  row.connect('notify::value', () => {
    settings.set_uint(key, Math.round(row.value))
  })
  return row
}

// Secret entry backed by the provider-secrets GSettings map. The suffix icon
// lights up when no stored value exists but an environment variable does.
function secretRow({ settings, providerId, field }) {
  const entry = new Adw.PasswordEntryRow({ title: field.label, use_markup: false })
  const envIcon = new Gtk.Image({
    icon_name: 'emblem-ok-symbolic',
    tooltip_text: 'Using an environment variable'
  })
  entry.add_suffix(envIcon)
  const changeHandlers = []
  const storageKey = secretKey(providerId, field.key)

  const readStored = () => {
    const map = settings.get_value('provider-secrets').deep_unpack()
    return map[storageKey] ?? ''
  }
  const envPresent = () => (field.env ?? []).some(name => Boolean(GLib.getenv(name)?.trim()))
  const updateEnvIndicator = () => {
    envIcon.visible = !readStored() && envPresent()
  }

  entry.text = readStored()
  updateEnvIndicator()
  entry.connect('changed', () => {
    const map = settings.get_value('provider-secrets').deep_unpack()
    const value = entry.get_text().trim()
    if (value) {
      map[storageKey] = value
    } else {
      delete map[storageKey]
    }
    settings.set_value('provider-secrets', new GLib.Variant('a{ss}', map))
    updateEnvIndicator()
    changeHandlers.forEach(handler => handler())
  })

  return { row: entry, onChange: handler => changeHandlers.push(handler) }
}

function buildConnectionRow({ settings, role }) {
  const button = new Gtk.Button({ valign: Gtk.Align.CENTER, label: 'Test' })
  const row = new Adw.ActionRow({ title: 'Connection', subtitle: 'Check whether the selected provider can connect.', use_markup: false })
  row.add_suffix(button)
  row.activatable_widget = button

  let busy = false
  button.connect('clicked', async () => {
    if (busy) {
      return
    }
    busy = true
    button.sensitive = false
    row.subtitle = 'Testing…'

    try {
      await runConnectionTest({ settings, providers: providerRegistry, role })
      row.subtitle = 'Connection works'
    } catch (error) {
      row.subtitle = error.message ?? 'Could not reach the service'
    } finally {
      busy = false
      button.sensitive = true
    }
  })

  return { row }
}
