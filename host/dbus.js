import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import { presentFailure } from './feedback.js'

export const TOAS_BUS_NAME = 'me.zce.Toas'
export const TOAS_OBJECT_PATH = '/me/zce/Toas'
export const TOAS_INTERFACE = 'me.zce.Toas'

function interfaceXml(name) {
  return `<node>
  <interface name="${name}">
    <method name="Start">
      <arg direction="out" type="b" name="started"/>
      <arg direction="out" type="s" name="code"/>
      <arg direction="out" type="s" name="message"/>
    </method>
    <method name="Stop"/>
    <method name="Cancel"/>
    <method name="Status">
      <arg direction="out" type="s" name="state"/>
    </method>
    <signal name="StateChanged">
      <arg type="s" name="state"/>
    </signal>
    <signal name="TextReady">
      <arg type="s" name="text"/>
    </signal>
    <signal name="Failed">
      <arg type="s" name="code"/>
      <arg type="s" name="summary"/>
      <arg type="s" name="guidance"/>
    </signal>
    <signal name="Cancelled"/>
  </interface>
</node>`
}

// External dictation control for other desktop clients. An external run uses
// the normal recorder, history, and processing pipeline headlessly: it skips
// the shell overlay/HUD, indicator updates, and cues, and returns its result
// through the caller's callback instead of inserting into the focused window.
export class ToasControl {
  constructor({
    orchestrator,
    canStart = () => ({ ok: true, code: '', message: '' }),
    emit
  }) {
    if (!orchestrator) {
      throw new Error('ToasControl requires an orchestrator')
    }
    if (typeof emit !== 'function') {
      throw new Error('ToasControl requires an emit callback')
    }
    this._orchestrator = orchestrator
    this._canStart = canStart
    this._emit = emit
    this._active = false
  }

  get state() {
    const state = this._orchestrator.state
    if (state === 'idle') {
      return 'idle'
    }
    if (state === 'recording') {
      return 'recording'
    }
    return 'processing'
  }

  start() {
    if (this._orchestrator.state !== 'idle') {
      return { ok: false, code: 'busy', message: 'Toas is already busy' }
    }

    let readiness
    try {
      readiness = this._canStart() ?? {
        ok: false,
        code: 'not-ready',
        message: 'Toas is not ready'
      }
    } catch (error) {
      return { ok: false, code: 'not-ready', message: error?.message ?? 'Toas is not ready' }
    }
    if (!readiness.ok) {
      return {
        ok: false,
        code: readiness.code || 'not-ready',
        message: readiness.message || 'Toas is not ready'
      }
    }

    this._active = true
    try {
      this._orchestrator.begin({
        external: {
          state: state => this._emit('state', state),
          done: outcome => this._finish(outcome)
        }
      })
    } catch (error) {
      this._active = false
      return { ok: false, code: 'start-failed', message: error?.message ?? 'Could not start Toas' }
    }
    return { ok: true, code: '', message: '' }
  }

  stop() {
    if (!this._active || this._orchestrator.state !== 'recording') {
      return
    }
    Promise.resolve(this._orchestrator.end()).catch(error => {
      console.error(`[toas] External stop failed: ${error?.message ?? error}`)
    })
  }

  cancel() {
    if (!this._active) {
      return
    }
    this._orchestrator.cancel()
  }

  _finish(outcome) {
    if (!this._active) {
      return
    }
    this._active = false
    try {
      if (outcome?.status === 'ok' && typeof outcome.text === 'string' && outcome.text.trim()) {
        this._emit('text', outcome.text)
        return
      }
      if (outcome?.status === 'error') {
        this._emit(
          'failed',
          outcome.code || 'unknown',
          outcome.summary || '',
          outcome.guidance || ''
        )
        return
      }
      if (outcome?.status === 'empty' || outcome?.status === 'ok') {
        const presentation = presentFailure({ category: 'no-text' })
        this._emit('failed', 'no-text', presentation.summary, presentation.guidance)
        return
      }
      if (outcome?.status === 'cancelled') {
        this._emit('cancelled')
      }
    } catch (error) {
      console.error(`[toas] External result delivery failed: ${error?.message ?? error}`)
    }
  }
}

// Session-bus adapter for ToasControl. The extension owns me.zce.Toas while
// enabled; absence of the name is how desktop clients detect that toas is
// active. Stop and Cancel only affect an active external run, and losing the
// client connection that started it cancels the run.
export class ToasDbusService {
  constructor({
    orchestrator,
    canStart = () => ({ ok: true, code: '', message: '' }),
    busName = TOAS_BUS_NAME,
    objectPath = TOAS_OBJECT_PATH,
    interfaceName = TOAS_INTERFACE
  }) {
    this._control = new ToasControl({
      orchestrator,
      canStart,
      emit: (kind, ...args) => this._emit(kind, args)
    })
    this._busName = busName
    this._objectPath = objectPath
    this._interfaceName = interfaceName
    this._registration = 0
    this._nameId = 0
    this._ownerWatch = 0
    this._owner = null
  }

  enable() {
    if (this._registration) {
      return
    }

    const node = Gio.DBusNodeInfo.new_for_xml(interfaceXml(this._interfaceName))
    this._registration = Gio.DBus.session.register_object_with_closures2(
      this._objectPath,
      node.interfaces[0],
      (_connection, sender, _path, _interface, method, _params, invocation) =>
        this._handleCall(sender, method, invocation),
      null,
      null
    )
    this._nameId = Gio.bus_own_name_on_connection(
      Gio.DBus.session,
      this._busName,
      Gio.BusNameOwnerFlags.NONE,
      null,
      () => {
        console.warn('[toas] D-Bus name lost')
        this._unwatchOwner()
        this._control.cancel()
      }
    )
  }

  disable() {
    if (!this._registration && !this._nameId) {
      return
    }
    this._control.cancel()
    this._unwatchOwner()
    if (this._nameId) {
      Gio.bus_unown_name(this._nameId)
      this._nameId = 0
    }
    if (this._registration) {
      Gio.DBus.session.unregister_object(this._registration)
      this._registration = 0
    }
  }

  _handleCall(sender, method, invocation) {
    try {
      if (method === 'Start') {
        const idle = this._control.state === 'idle'
        if (idle) {
          // Set the owner before begin() so the initial StateChanged(recording)
          // signal is directed to this client.
          this._watchOwner(sender)
        }
        const result = this._control.start()
        if (!result.ok && idle && this._owner === sender) {
          this._unwatchOwner()
        }
        invocation.return_value(
          new GLib.Variant('(bss)', [Boolean(result.ok), result.code ?? '', result.message ?? ''])
        )
        return
      }
      if (method === 'Stop') {
        if (this._owner === sender) {
          this._control.stop()
        }
        invocation.return_value(null)
        return
      }
      if (method === 'Cancel') {
        if (this._owner === sender) {
          this._control.cancel()
        }
        invocation.return_value(null)
        return
      }
      if (method === 'Status') {
        invocation.return_value(new GLib.Variant('(s)', [this._control.state]))
      }
    } catch (error) {
      console.error(`[toas] D-Bus method ${method} failed: ${error?.message ?? error}`)
      if (method === 'Start') {
        invocation.return_value(
          new GLib.Variant('(bss)', [
            false,
            'request-failed',
            error?.message ?? 'Toas request failed'
          ])
        )
      } else if (method === 'Status') {
        invocation.return_value(new GLib.Variant('(s)', [this._control.state]))
      } else {
        invocation.return_value(null)
      }
    }
  }

  _watchOwner(owner) {
    this._unwatchOwner()
    this._owner = owner
    this._ownerWatch = Gio.bus_watch_name_on_connection(
      Gio.DBus.session,
      owner,
      Gio.BusNameWatcherFlags.NONE,
      null,
      () => this._ownerVanished(owner)
    )
  }

  _ownerVanished(owner) {
    if (this._owner !== owner) {
      return
    }
    this._unwatchOwner()
    this._control.cancel()
  }

  _unwatchOwner() {
    if (this._ownerWatch) {
      Gio.bus_unwatch_name(this._ownerWatch)
      this._ownerWatch = 0
    }
    this._owner = null
  }

  _emit(kind, args) {
    if (!this._registration) {
      return
    }
    if (kind === 'state') {
      if (!this._owner) {
        return
      }
      Gio.DBus.session.emit_signal(
        this._owner,
        this._objectPath,
        this._interfaceName,
        'StateChanged',
        new GLib.Variant('(s)', [args[0] ?? 'idle'])
      )
      return
    }
    const owner = this._owner
    this._unwatchOwner()
    if (!owner) {
      return
    }
    if (kind === 'text') {
      Gio.DBus.session.emit_signal(
        owner,
        this._objectPath,
        this._interfaceName,
        'TextReady',
        new GLib.Variant('(s)', [args[0] ?? ''])
      )
    } else if (kind === 'failed') {
      Gio.DBus.session.emit_signal(
        owner,
        this._objectPath,
        this._interfaceName,
        'Failed',
        new GLib.Variant('(sss)', [
          args[0] ?? 'unknown',
          args[1] ?? 'Voice input failed',
          args[2] ?? ''
        ])
      )
    } else if (kind === 'cancelled') {
      Gio.DBus.session.emit_signal(
        owner,
        this._objectPath,
        this._interfaceName,
        'Cancelled',
        new GLib.Variant('()', [])
      )
    }
  }
}
