// Reusable native GTK4/libadwaita Preferences row builders.

import Adw from 'gi://Adw'
import Gdk from 'gi://Gdk'
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
import Gtk from 'gi://Gtk'
import Pango from 'gi://Pango'

import { activeEnvVar } from '../../host/config.js'
import { envPlaceholder } from './model.js'

const DEFAULT_ENTRY_PLACEHOLDER_YALIGN = 0.79

const BARE_MODIFIERS = new Set([
  Gdk.KEY_Shift_L, Gdk.KEY_Shift_R, Gdk.KEY_Control_L, Gdk.KEY_Control_R,
  Gdk.KEY_Alt_L, Gdk.KEY_Alt_R, Gdk.KEY_Super_L, Gdk.KEY_Super_R,
  Gdk.KEY_Meta_L, Gdk.KEY_Meta_R
])

function findPlaceholderLabel(delegate) {
  for (let child = delegate.get_first_child(); child; child = child.get_next_sibling()) {
    if (child.get_css_name?.() === 'placeholder') return child
  }
  return null
}

// GtkText allocates its internal placeholder label vertically centered without
// inheriting AdwEntryRow's lower text baseline, so it collides with the
// floated title unless yalign is aligned to GtkText's allocated baseline.
function alignPlaceholder(delegate) {
  const label = findPlaceholderLabel(delegate)
  if (!label || !('yalign' in label)) return false

  const textBaseline = delegate.get_allocated_baseline()
  const height = delegate.get_height()
  const layout = label.get_layout?.()
  if (textBaseline <= 0 || height <= 0 || !layout) {
    label.yalign = DEFAULT_ENTRY_PLACEHOLDER_YALIGN
    return false
  }

  const [, logical] = layout.get_pixel_extents()
  const labelBaseline = layout.get_baseline() / Pango.SCALE
  const slack = height - logical.height
  if (slack <= 0) return false

  const target = Math.max(0, Math.min(1, (textBaseline - labelBaseline + 0.5) / slack))
  if (Math.abs(label.yalign - target) > 0.001) {
    label.yalign = target
  }
  return true
}

// Displays placeholder text on the underlying Gtk.Text only while focused so
// it never overlaps Adw.EntryRow's unfocused floating title.
function attachFocusPlaceholder(row, getPlaceholder) {
  row.add_css_class('toas-entry-row')
  const delegate = row.get_delegate?.()
  if (!delegate || !('placeholder_text' in delegate)) return () => {}

  let tickId = 0
  const cancelAlign = () => {
    if (!tickId) return
    delegate.remove_tick_callback(tickId)
    tickId = 0
  }
  const scheduleAlign = () => {
    if (alignPlaceholder(delegate) || tickId) return
    tickId = delegate.add_tick_callback(() => {
      if (!delegate.placeholder_text || alignPlaceholder(delegate)) {
        tickId = 0
        return GLib.SOURCE_REMOVE
      }
      return GLib.SOURCE_CONTINUE
    })
  }

  const sync = () => {
    const next = delegate.has_focus ? String(getPlaceholder() ?? '') : ''
    delegate.placeholder_text = next
    if (next) scheduleAlign()
    else cancelAlign()
  }
  delegate.connect('notify::has-focus', sync)
  delegate.connect('map', () => {
    if (delegate.placeholder_text) scheduleAlign()
  })
  sync()
  return sync
}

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

  let controller = null
  let debounceId = 0

  const stopEditing = () => {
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
    if (controller) {
      stopEditing()
      return
    }
    showPrompt('Press shortcut…')
    controller = new Gtk.EventControllerKey()
    button.add_controller(controller)

    controller.connect('key-pressed', (_ec, keyval, keycode, mask) => {
      if (debounceId) {
        GLib.source_remove(debounceId)
        debounceId = 0
      }

      mask &= Gtk.accelerator_get_default_mod_mask()
      if (mask === 0 && keyval === Gdk.KEY_Escape) {
        stopEditing()
        return Gdk.EVENT_STOP
      }
      if (mask === 0 && keyval === Gdk.KEY_BackSpace) {
        settings.set_strv('push-to-talk', [])
        stopEditing()
        return Gdk.EVENT_STOP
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
  const row = new Adw.ComboRow({
    title,
    subtitle,
    model: Gtk.StringList.new(options.map(option => option.label)),
    selected: Math.max(0, options.findIndex(option => option.value === selectedValue)),
    use_markup: false
  })
  row.connect('notify::selected', () => {
    const option = options[row.selected]
    if (option) onSelected(option.value)
  })
  return row
}

export function buildSpinRow(settings, { key, title, subtitle = '', lower, upper, step = 1, page = 10, signed = false }) {
  const row = new Adw.SpinRow({
    title,
    subtitle,
    adjustment: new Gtk.Adjustment({
      lower,
      upper,
      step_increment: step,
      page_increment: page,
      value: signed ? settings.get_int(key) : settings.get_uint(key)
    }),
    digits: 0,
    numeric: true,
    use_markup: false
  })
  row.connect('notify::value', () => {
    const value = Math.round(row.value)
    if (signed) settings.set_int(key, value)
    else settings.set_uint(key, value)
  })
  return row
}

export function buildEntryRow({ title, text = '', placeholder = '', onChanged }) {
  const row = new Adw.EntryRow({ title, text: String(text ?? ''), use_markup: false })
  if (placeholder) attachFocusPlaceholder(row, () => placeholder)
  row.connect('changed', () => onChanged(row.get_text()))
  return row
}

export function buildEnvAwareEntryRow({ title, text = '', secret = false, envNames = [], placeholder = '', onChanged }) {
  const row = secret
    ? new Adw.PasswordEntryRow({ title, use_markup: false })
    : new Adw.EntryRow({ title, use_markup: false })

  const envIcon = new Gtk.Image({ icon_name: 'emblem-ok-symbolic' })
  row.add_suffix(envIcon)

  const resolvedEnv = activeEnvVar(envNames)
  let activeEnv = null
  const syncPlaceholder = attachFocusPlaceholder(row, () => envPlaceholder({
    fallback: placeholder,
    envNames,
    activeEnv
  }))

  const syncEnv = () => {
    activeEnv = !row.get_text().trim() ? resolvedEnv : null
    envIcon.visible = Boolean(activeEnv)
    envIcon.tooltip_text = activeEnv ? `Using ${activeEnv.name}` : ''
    syncPlaceholder()
  }

  row.text = String(text ?? '')
  syncEnv()
  row.connect('changed', () => {
    syncEnv()
    onChanged(row.get_text())
  })
  return { row }
}

export function buildTextAreaRow({
  title = null,
  text = '',
  placeholder = '',
  minHeight = 220,
  maxHeight = 440,
  onChanged = null,
  bindSettings = null
}) {
  const row = new Adw.PreferencesRow({ activatable: false, selectable: false })
  row.add_css_class('toas-multiline-row')
  if (!title) row.add_css_class('toas-multiline-standalone')

  const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL })
  row.set_child(box)

  if (title) {
    const caption = new Gtk.Label({ label: title, xalign: 0 })
    caption.add_css_class('toas-multiline-caption')
    box.append(caption)
  }

  const buffer = new Gtk.TextBuffer()
  const scroller = new Gtk.ScrolledWindow({
    hscrollbar_policy: Gtk.PolicyType.NEVER,
    vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
    min_content_height: minHeight,
    max_content_height: maxHeight,
    propagate_natural_height: true,
    child: new Gtk.TextView({ buffer, wrap_mode: Gtk.WrapMode.WORD_CHAR, accepts_tab: false, hexpand: true })
  })

  let syncPlaceholder = null
  if (placeholder) {
    const label = new Gtk.Label({
      label: placeholder,
      xalign: 0,
      wrap: true,
      halign: Gtk.Align.FILL,
      valign: Gtk.Align.START,
      can_target: false
    })
    label.add_css_class('dimmed')
    label.add_css_class('toas-multiline-placeholder')
    const overlay = new Gtk.Overlay({ child: scroller })
    overlay.add_overlay(label)
    syncPlaceholder = () => { label.visible = buffer.get_char_count() === 0 }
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
    if (onChanged) buffer.connect('changed', () => onChanged(buffer.text))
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

  button.connect('clicked', async () => {
    if (busy) return
    const runId = ++generation
    busy = true
    button.sensitive = false
    row.subtitle = 'Testing…'
    try {
      await runTest()
      if (runId === generation) row.subtitle = 'Connected'
    } catch (error) {
      if (runId === generation) row.subtitle = error?.message ?? 'Could not reach the service'
    } finally {
      busy = false
      button.sensitive = true
    }
  })

  return {
    row,
    reset: () => {
      generation++
      if (!busy) row.subtitle = ''
    }
  }
}
