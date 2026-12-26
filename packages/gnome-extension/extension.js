import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
import St from 'gi://St'
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'

import { EarconPlayer } from './host/earcons.js'
import { presentFailure } from './host/feedback.js'
import { extractText, HistoryStore } from './host/history.js'
import { PushToTalkBinding } from './host/input.js'
import { OnboardingManager } from './host/onboarding.js'
import { ToasOrchestrator } from './host/orchestrator.js'
import { TextPaster } from './host/output.js'
import { CoreRunner } from './host/runner.js'
import { ConfirmDialog } from './ui/dialog.js'
import { ToasIndicator } from './ui/indicator.js'
import { ShellOverlayView } from './ui/legacy-overlay.js'
import { MatrixOverlayView } from './ui/matrix-overlay.js'
import { ToasOverlayPresenter } from './ui/overlay.js'

// Composition root: builds collaborators on enable and tears everything down on disable.
export default class ToasExtension extends Extension {
  enable() {
    try {
      this._settings = this.getSettings()
      this._signalIds = []
      this._history = new HistoryStore(this._settings)
      const notifier = { notify: (title, body = '') => Main.notify(title, body) }
      this._historyClipboard = St.Clipboard.get_default()

      this._indicator = new ToasIndicator({
        onToggle: () => { if (this._guardReadyToRecord()) this._orchestrator?.toggle() },
        onClearHistory: () => this._confirmDialog?.open(global.get_current_time()),
        onOpenPreferences: () => this._openPreferences(),
        onListHistory: () => this._history.list({ limit: 30 }),
        onCopySession: entry => this._copySession(entry, notifier),
        onRetrySession: entry => this._retrySession(entry, notifier),
        onCanRetrySession: entry => this._history.resolveAudio(entry).available
      })
      this._signalIds.push(this._settings.connect('changed::private-mode', () =>
        this._indicator?.setPrivateMode(this._settings.get_boolean('private-mode'))
      ))
      this._indicator.setPrivateMode(this._settings.get_boolean('private-mode'))

      this._matrixHud = this._settings.get_boolean('experimental-matrix-hud')
      this._voiceState = 'idle'
      this._overlay = new ToasOverlayPresenter({
        view: this._matrixHud ? new MatrixOverlayView() : new ShellOverlayView()
      })
      this._coreRunner = new CoreRunner({ settings: this._settings })
      this._output = new TextPaster(this._settings)
      try {
        this._earcons = new EarconPlayer(this._settings)
      } catch (error) {
        console.warn(`[toas] Recording sounds unavailable: ${error.message}`)
        this._earcons = null
      }

      this._orchestrator = new ToasOrchestrator({
        settings: this._settings,
        history: this._history,
        core: this._coreRunner,
        output: this._output,
        overlay: this._overlay,
        notifier,
        cues: this._earcons,
        onStateChanged: (state, message) => {
          this._voiceState = state
          this._indicator?.render(state, message)
          if (state === 'idle') this._syncOverlayView()
        }
      })

      this._overlay.setOnCancelRequested?.(() => this._orchestrator?.cancel())
      this._signalIds.push(this._settings.connect('changed::experimental-matrix-hud', () =>
        this._syncOverlayView()
      ))

      this._onboarding = new OnboardingManager({
        settings: this._settings,
        notifier,
        onOpenPreferences: () => this._openPreferences(),
        hasExistingHistory: () => this._history.list({ limit: 1 }).length > 0
      })
      this._onboarding.maybeShowOnboarding(this._coreRunner.primaryReady())

      try {
        this._confirmDialog = new ConfirmDialog({
          title: 'Clear local history?',
          description: 'Delete saved text and recordings from this device. This cannot be undone.',
          confirmLabel: 'Clear',
          onConfirm: () => this._doClearHistory()
        })
      } catch (error) {
        console.error(`[toas] Could not create confirm dialog: ${error.message}`)
        this._confirmDialog = null
      }

      this._indicator.addToPanel(this.uuid, this._indicatorPlacement())
      this._signalIds.push(
        this._settings.connect('changed::panel-position', () => this._syncIndicatorPlacement()),
        this._settings.connect('changed::panel-index', () => this._syncIndicatorPlacement())
      )

      this._inputBinding = new PushToTalkBinding({
        settings: this._settings,
        canStart: () => this._guardReadyToRecord(),
        onToggle: () => this._orchestrator?.toggle(),
        onBegin: () => this._orchestrator?.begin(),
        onEnd: () => this._orchestrator?.end()
      })
      this._inputBinding.enable()
    } catch (error) {
      this._teardown()
      throw error
    }
  }

  disable() {
    this._teardown()
  }

  _teardown() {
    this._inputBinding?.destroy()
    this._inputBinding = null

    if (this._settings && this._signalIds) {
      for (const id of this._signalIds) this._settings.disconnect(id)
    }
    this._signalIds = []

    for (const key of ['_orchestrator', '_coreRunner', '_confirmDialog', '_output', '_overlay', '_earcons', '_indicator', '_history']) {
      this[key]?.destroy()
      this[key] = null
    }
    this._onboarding = this._historyClipboard = this._settings = this._voiceState = null
  }

  _indicatorPlacement() {
    return {
      position: this._settings.get_string('panel-position'),
      index: this._settings.get_int('panel-index')
    }
  }

  _syncIndicatorPlacement() {
    this._indicator?.setPanelPlacement(this._indicatorPlacement())
  }

  _syncOverlayView() {
    if (!this._overlay || (this._voiceState !== 'idle' && this._voiceState !== 'error')) return
    const matrix = this._settings.get_boolean('experimental-matrix-hud')
    if (matrix === this._matrixHud) return
    try {
      this._overlay.replaceView(matrix ? new MatrixOverlayView() : new ShellOverlayView())
      this._matrixHud = matrix
    } catch (error) {
      console.error(`[toas] Could not switch HUD: ${error.message}`)
    }
  }

  _guardReadyToRecord() {
    return !this._onboarding.guardUnconfigured(this._coreRunner?.primaryReady() ?? false)
  }

  _doClearHistory() {
    const cleared = this._orchestrator?.clearHistory()
    if (cleared == null) return
    Main.notify(cleared > 0 ? `Cleared ${cleared} item${cleared === 1 ? '' : 's'}` : 'History is already empty')
  }

  _copySession(entry, notifier) {
    const text = extractText(entry)
    if (!text) return
    this._historyClipboard?.set_text(St.ClipboardType.CLIPBOARD, text)
    notifier.notify('Copied', 'Your words are on the clipboard.')
    this._indicator?.menu.close()
  }

  async _retrySession(entry, notifier) {
    this._indicator?.menu.close()
    notifier.notify('Trying again', 'Processing the retained recording again.')
    const attempt = await this._orchestrator?.retry(entry)

    if (attempt?.status === 'ok') {
      notifier.notify('Retry succeeded', 'Open the menu to copy the new result.')
    } else if (attempt?.status === 'error') {
      const error = attempt.refine?.error ?? attempt.transcribe?.error
      const presentation = presentFailure(error ? { category: error.code, message: error.message } : null)
      notifier.notify('Retry failed', presentation ? `${presentation.summary}. ${presentation.guidance}` : 'Try again.')
    }
  }

  _openPreferences() {
    // GNOME 50's Extension.openPreferences() can leave an unhandled rejection,
    // so invoke the Shell Extensions D-Bus method directly.
    Gio.DBus.session.call(
      'org.gnome.Shell.Extensions',
      '/org/gnome/Shell/Extensions',
      'org.gnome.Shell.Extensions',
      'OpenExtensionPrefs',
      new GLib.Variant('(ssa{sv})', [this.uuid, '', {}]),
      null,
      Gio.DBusCallFlags.NONE,
      -1,
      null,
      (_connection, result) => {
        try {
          Gio.DBus.session.call_finish(result)
        } catch (error) {
          console.error(`[toas] Failed to open preferences: ${error.message}`)
        }
      }
    )
  }
}
