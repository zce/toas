import Clutter from 'gi://Clutter'
import GLib from 'gi://GLib'
import GObject from 'gi://GObject'
import Pango from 'gi://Pango'
import St from 'gi://St'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js'
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js'

import { formatDuration, formatRelativeTime, matchesHistoryQuery, previewText } from '../host/history.js'
import { resolvePanelPlacement } from './panel-placement.js'

// Top-bar indicator: primary click toggles recording, secondary click opens the history menu.
export class ToasIndicator extends PanelMenu.Button {
  static {
    GObject.registerClass(this)
  }

  constructor({ onToggle, onClearHistory, onOpenPreferences, onListHistory, onHistoryVersion = null, onCopyEntry, onRetryEntry, onCanRetryEntry }) {
    super(0.5, 'toas')
    this.name = 'toas-indicator'
    this.menu.actor.name = 'toas-menu'
    this.menu.actor.add_style_class_name('toas-history-menu')

    this._onToggle = onToggle
    this._onClearHistory = onClearHistory
    this._onOpenPreferences = onOpenPreferences
    this._onListHistory = onListHistory
    this._onHistoryVersion = onHistoryVersion
    this._onCopyEntry = onCopyEntry
    this._onRetryEntry = onRetryEntry
    this._onCanRetryEntry = onCanRetryEntry
    this._privateMode = false
    this._recording = null
    this._clearSensitive = null
    this._renderedVersion = null
    this._renderedRows = []
    this._hasErrorRows = false
    this._noMatchesItem = null
    this._menuOpen = false
    this._searchFocusId = 0

    // Route mouse buttons explicitly so primary click stays a direct toggle.
    this._clickGesture?.set_enabled(false)

    this._icon = new St.Icon({
      icon_name: 'audio-input-microphone-symbolic',
      style_class: 'system-status-icon toas-status-icon'
    })
    this.add_child(this._icon)

    this._searchRow = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false })
    this._searchRow.name = 'toas-history-search-row'
    this._searchEntry = new St.Entry({
      name: 'toas-history-search',
      style_class: 'toas-history-search',
      can_focus: true,
      hint_text: 'Search your words…',
      accessible_name: 'Search your words',
      track_hover: true,
      x_expand: true,
      primary_icon: new St.Icon({
        icon_name: 'edit-find-symbolic',
        style_class: 'toas-history-search-icon'
      })
    })
    this._searchEntry.get_clutter_text().connect('text-changed', () => this._applyHistoryFilter())
    this._searchRow.add_child(this._searchEntry)
    this.menu.addMenuItem(this._searchRow)

    this._historySection = new PopupMenu.PopupMenuSection()
    this._historySection.actor.name = 'toas-history-results'
    const scrollSection = new PopupMenu.PopupMenuSection()
    const scrollView = new St.ScrollView({
      name: 'toas-history-scroll',
      style_class: 'toas-history-menu-scroll',
      overlay_scrollbars: true,
      hscrollbar_policy: St.PolicyType.NEVER,
      vscrollbar_policy: St.PolicyType.AUTOMATIC
    })
    scrollView.add_child(this._historySection.actor)
    scrollSection.actor.add_child(scrollView)
    this.menu.addMenuItem(scrollSection)

    this._clearHistoryItem = new PopupMenu.PopupMenuItem('Clear History')
    this._clearHistoryItem.name = 'toas-clear-history'
    addMenuIcon(this._clearHistoryItem, 'edit-clear-all-symbolic')
    this._clearHistoryItem.connect('activate', () => {
      this.menu.close()
      this._onClearHistory?.()
    })
    this.menu.addMenuItem(this._clearHistoryItem)

    const settingsItem = new PopupMenu.PopupMenuItem('Settings')
    settingsItem.name = 'toas-settings'
    addMenuIcon(settingsItem, 'preferences-system-symbolic')
    settingsItem.connect('activate', () => {
      this.menu.close()
      this._onOpenPreferences?.()
    })
    this.menu.addMenuItem(settingsItem)

    this.menu.connect('open-state-changed', (_menu, open) => {
      this._menuOpen = open
      if (!open) {
        this._cancelSearchFocus()
        return
      }
      this._searchEntry.set_text('')
      this._refreshHistory()
      this._focusSearchEntry()
    })

    this.render('idle')
  }

  addToPanel(uuid, placement = {}) {
    const resolved = resolvePanelPlacement(placement.position, placement.index)
    Main.panel.addToStatusArea(uuid, this, resolved.index, resolved.box)
    const targetBox = this._panelBoxFor(resolved.box)
    if (!this.container || !targetBox) return
    const children = targetBox.get_children()
    const expectedIndex = resolved.index < 0
      ? Math.max(0, children.length - 1)
      : Math.min(resolved.index, Math.max(0, children.length - 1))
    if (this.container.get_parent() !== targetBox || children.indexOf(this.container) !== expectedIndex) {
      this._applyPanelPlacement(resolved)
    }
  }

  setPanelPlacement(placement = {}) {
    this._applyPanelPlacement(resolvePanelPlacement(placement.position, placement.index))
  }

  _panelBoxFor(box) {
    if (box === 'left') return Main.panel._leftBox
    if (box === 'center') return Main.panel._centerBox
    return Main.panel._rightBox
  }

  _applyPanelPlacement({ box, index }) {
    const container = this.container
    if (!container) return
    container.get_parent()?.remove_child(container)
    this._panelBoxFor(box)?.insert_child_at_index(container, index)
  }

  vfunc_event(event) {
    const type = event.type()
    if (type === Clutter.EventType.BUTTON_PRESS) {
      const button = event.get_button()
      if (button === Clutter.BUTTON_PRIMARY) {
        this.menu.close()
        this._onToggle?.()
        return Clutter.EVENT_STOP
      }
      if (button === Clutter.BUTTON_SECONDARY) {
        this.menu.toggle()
        return Clutter.EVENT_STOP
      }
      return Clutter.EVENT_PROPAGATE
    }
    if (type === Clutter.EventType.TOUCH_BEGIN) {
      this.menu.toggle()
      return Clutter.EVENT_STOP
    }
    return Clutter.EVENT_PROPAGATE
  }

  render(state) {
    const recording = state === 'recording'
    if (this._recording !== recording) {
      this._recording = recording
      this._icon.icon_name = recording ? 'media-record-symbolic' : 'audio-input-microphone-symbolic'
      if (recording) this.add_style_class_name('toas-recording')
      else this.remove_style_class_name('toas-recording')
      this._syncAccessibleName()
    }
    const sensitive = state === 'idle' || state === 'error'
    if (this._clearSensitive !== sensitive) {
      this._clearSensitive = sensitive
      this._clearHistoryItem.setSensitive(sensitive)
    }
  }

  setPrivateMode(enabled) {
    const next = Boolean(enabled)
    if (this._privateMode === next) return
    this._privateMode = next
    if (this._privateMode) this.add_style_class_name('toas-private')
    else this.remove_style_class_name('toas-private')
    this._syncAccessibleName()
  }

  _syncAccessibleName() {
    const label = this._recording
      ? (this._privateMode ? 'Recording private voice input' : 'Recording voice input')
      : (this._privateMode ? 'Voice input, private mode on' : 'Voice input')
    this._icon.set_accessible_name?.(label)
  }

  _refreshHistory() {
    const nowMs = Date.now()
    const version = this._onHistoryVersion ? this._onHistoryVersion() : null

    // Reuse existing row actors when history did not mutate and no error rows
    // need live audio-file revalidation: only update relative-time labels.
    if (version !== null && version === this._renderedVersion && !this._hasErrorRows) {
      for (let i = 0; i < this._renderedRows.length; i++) {
        const row = this._renderedRows[i]
        row.metaLabel.text = `${formatRelativeTime(row.time, nowMs)} · ${row.durationText}`
      }
      return
    }

    this._historySection.removeAll()
    this._renderedRows = []
    this._noMatchesItem = null
    this._hasErrorRows = false
    this._renderedVersion = version

    const entries = this._onListHistory?.() ?? []
    if (entries.length === 0) {
      const empty = new PopupMenu.PopupMenuItem('Nothing here yet. Say something.', { reactive: false })
      empty.name = 'toas-history-empty'
      this._historySection.addMenuItem(empty)
      return
    }

    for (const entry of entries) {
      const item = new PopupMenu.PopupBaseMenuItem({ reactive: false })
      item.name = 'toas-history-row'
      const textColumn = new St.BoxLayout({ orientation: Clutter.Orientation.VERTICAL, x_expand: true })
      const preview = new St.Label({ text: previewText(entry), style_class: 'toas-history-preview', x_expand: true })
      preview.get_clutter_text().set_ellipsize(Pango.EllipsizeMode.END)
      preview.get_clutter_text().set_single_line_mode(true)
      textColumn.add_child(preview)

      const durationText = formatDuration(entry.audio?.durationMs)
      const metaLabel = new St.Label({
        text: `${formatRelativeTime(entry.time, nowMs)} · ${durationText}`,
        style_class: 'toas-history-meta'
      })
      textColumn.add_child(metaLabel)
      item.add_child(textColumn)

      if (entry.status === 'error') {
        this._hasErrorRows = true
        if (this._onCanRetryEntry?.(entry)) {
          item.add_child(historyActionButton('view-refresh-symbolic', 'Try again', () => this._onRetryEntry?.(entry)))
        }
      }
      item.add_child(historyActionButton('edit-copy-symbolic', 'Copy text', () => this._onCopyEntry?.(entry)))
      this._historySection.addMenuItem(item)
      this._renderedRows.push({ entry, item, time: entry.time, durationText, metaLabel })
    }

    const noMatches = new PopupMenu.PopupMenuItem('No matching results.', { reactive: false })
    noMatches.name = 'toas-history-no-matches'
    noMatches.visible = false
    this._historySection.addMenuItem(noMatches)
    this._noMatchesItem = noMatches
    this._applyHistoryFilter()
  }

  _applyHistoryFilter() {
    const query = this._searchEntry?.get_text() ?? ''
    let visibleCount = 0
    for (const row of this._renderedRows) {
      const visible = matchesHistoryQuery(row.entry, query)
      row.item.visible = visible
      if (visible) visibleCount++
    }
    if (this._noMatchesItem) {
      this._noMatchesItem.visible = this._renderedRows.length > 0 && visibleCount === 0
    }
  }

  _focusSearchEntry() {
    this._cancelSearchFocus()
    this._searchFocusId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
      this._searchFocusId = 0
      if (this._menuOpen && this._searchEntry) {
        this._keepMenuBelowInputPanel()
        global.stage.set_key_focus(this._searchEntry)
      }
      return GLib.SOURCE_REMOVE
    })
  }

  // PopupMenu.open() raises the menu to the top of uiGroup, which puts it above
  // GNOME's input panel (IBus candidate popup and on-screen keyboard). Keep the
  // menu below that group so IME candidates stay visible while typing.
  _keepMenuBelowInputPanel() {
    const actor = this.menu?.actor
    const parent = actor?.get_parent()
    const inputPanelGroup = global.compositor?.get_input_panel_group?.()
    if (!parent || !inputPanelGroup || inputPanelGroup.get_parent() !== parent) return
    parent.set_child_below_sibling(actor, inputPanelGroup)
  }

  _cancelSearchFocus() {
    if (!this._searchFocusId) return
    GLib.source_remove(this._searchFocusId)
    this._searchFocusId = 0
  }

  destroy() {
    this._cancelSearchFocus()
    this._renderedRows = []
    this._noMatchesItem = null
    this._searchEntry = null
    this._searchRow = null
    this._menuOpen = false
    this._onToggle = this._onClearHistory = this._onOpenPreferences = this._onListHistory = this._onHistoryVersion = null
    this._onCopyEntry = this._onRetryEntry = this._onCanRetryEntry = null
    super.destroy()
  }
}

function addMenuIcon(item, iconName) {
  item.insert_child_at_index(
    new St.Icon({ icon_name: iconName, style_class: 'toas-menu-icon', y_align: Clutter.ActorAlign.CENTER }),
    0
  )
}

function historyActionButton(iconName, accessibleName, onClicked) {
  const button = new St.Button({
    name: 'toas-history-action',
    style_class: 'icon-button toas-history-action',
    accessible_name: accessibleName,
    can_focus: true,
    child: new St.Icon({ icon_name: iconName, style_class: 'toas-history-action-icon' })
  })
  button.connect('clicked', onClicked)
  return button
}
