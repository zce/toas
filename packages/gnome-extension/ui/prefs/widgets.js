// Reusable native GTK4/libadwaita Preferences row builders.

import Adw from 'gi://Adw'
import Gdk from 'gi://Gdk'
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
import Gtk from 'gi://Gtk'

import { activeEnvVar } from '../../host/config.js'

const BARE_MODIFIERS = new Set([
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
])

// Captures a shortcut live: bare modifiers prompt for another key, Escape
// cancels, Backspace disables, and a valid combo commits after a short
// debounce so fast keypresses replace each other.
export function buildShortcutRow(settings, { title, subtitle }) {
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

      if (BARE_MODIFIERS.has(keyval)) {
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

  const row = new Adw.ActionRow({ title, subtitle, use_markup: false })
  row.add_suffix(button)
  row.activatable_widget = button
  return row
}

export function buildComboRow({ title, subtitle = '', options, selectedValue, onSelected }) {
  const index = Math.max(0, options.findIndex(option => option.value === selectedValue))
  const row = new Adw.ComboRow({
    title,
    subtitle,
    model: Gtk.StringList.new(options.map(option => option.label)),
    selected: index,
    use_markup: false
  })
  row.connect('notify::selected', () => {
    const option = options[row.selected]
    if (option) {
      onSelected(option.value)
    }
  })
  return row
}

export function buildSpinRow(settings, { key, title, subtitle = '', lower, upper, step = 1, page = 10, signed = false }) {
  const initial = signed ? settings.get_int(key) : settings.get_uint(key)
  const row = new Adw.SpinRow({
    title,
    subtitle,
    adjustment: new Gtk.Adjustment({
      lower,
      upper,
      step_increment: step,
      page_increment: page,
      value: initial
    }),
    digits: 0,
    numeric: true,
    use_markup: false
  })
  row.connect('notify::value', () => {
    const value = Math.round(row.value)
    if (signed) {
      settings.set_int(key, value)
    } else {
      settings.set_uint(key, value)
    }
  })
  return row
}

// Entry or PasswordEntry row with an optional environment-variable indicator
// suffix that lights up when the stored value is empty and an env var applies.
export function buildEnvAwareEntryRow({ title, text = '', secret = false, envNames = [], onChanged }) {
  const row = secret
    ? new Adw.PasswordEntryRow({ title, use_markup: false })
    : new Adw.EntryRow({ title, use_markup: false })

  const envIcon = new Gtk.Image({ icon_name: 'emblem-ok-symbolic' })
  row.add_suffix(envIcon)

  const updateEnvIndicator = () => {
    const match = !row.get_text().trim() ? activeEnvVar(envNames) : null
    envIcon.visible = Boolean(match)
    envIcon.tooltip_text = match ? `Using ${match.name}` : ''
  }

  row.text = String(text ?? '')
  updateEnvIndicator()
  row.connect('changed', () => {
    updateEnvIndicator()
    onChanged(row.get_text())
  })

  return { row, refreshEnv: updateEnvIndicator }
}

// A multiline TextView laid out directly on the row surface, with an optional
// caption and placeholder overlay.
export function buildTextAreaRow({ title = null, text = '', placeholder = '', minHeight = 96, maxHeight = 220, onChanged = null, bindSettings = null }) {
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

  let syncPlaceholder = null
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
    syncPlaceholder = () => {
      placeholderLabel.visible = buffer.text.length === 0
    }
    buffer.connect('changed', syncPlaceholder)
    box.append(overlay)
  } else {
    box.append(scroller)
  }

  if (bindSettings) {
    buffer.set_text(bindSettings.settings.get_string(bindSettings.key) || '', -1)
    bindSettings.settings.bind(bindSettings.key, buffer, 'text', Gio.SettingsBindFlags.DEFAULT)
  } else {
    buffer.set_text(text, -1)
    if (onChanged) {
      buffer.connect('changed', () => onChanged(buffer.text))
    }
  }
  syncPlaceholder?.()

  return row
}

export function buildConnectionTestRow({ title = 'Connection', runTest }) {
  const button = new Gtk.Button({ valign: Gtk.Align.CENTER, label: 'Test' })
  const row = new Adw.ActionRow({ title, subtitle: '', use_markup: false })
  row.add_suffix(button)
  row.activatable_widget = button

  let busy = false
  let generation = 0

  const reset = () => {
    generation++
    if (!busy) {
      row.subtitle = ''
    }
  }

  button.connect('clicked', async () => {
    if (busy) {
      return
    }
    const runId = ++generation
    busy = true
    button.sensitive = false
    row.subtitle = 'Testing…'

    try {
      await runTest()
      if (runId === generation) {
        row.subtitle = 'Connected'
      }
    } catch (error) {
      if (runId === generation) {
        row.subtitle = error?.message ?? 'Could not reach the service'
      }
    } finally {
      busy = false
      button.sensitive = true
    }
  })

  return { row, reset }
}
