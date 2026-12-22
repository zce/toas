import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import { presentFailure } from './feedback.js'

export const TOAS_BUS_NAME = 'me.zce.Toas'
export const TOAS_OBJECT_PATH = '/me/zce/Toas'
export const TOAS_INTERFACE = 'me.zce.Toas'

const DBUS_NAME = 'org.freedesktop.DBus'
const DBUS_PATH = '/org/freedesktop/DBus'
const DBUS_INTERFACE = 'org.freedesktop.DBus'

const INTERFACE_XML = `<node>
  <interface name="${TOAS_INTERFACE}">
    <method name="Start">
      <arg direction="out" type="b" name="started"/>
      <arg direction="out" type="s" name="message"/>
    </method>
    <method name="Stop"/>
    <method name="Cancel"/>
    <method name="Status">
      <arg direction="out" type="s" name="state"/>
    </method>
    <signal name="TextReady">
      <arg type="s" name="text"/>
    </signal>
    <signal name="Failed">
      <arg type="s" name="summary"/>
      <arg type="s" name="guidance"/>
    </signal>
    <signal name="Cancelled"/>
  </interface>
</node>`

// External dictation control for other desktop clients. An external run uses
// the normal recorder, history, overlay, and processing pipeline, but returns
// its result through the caller's callback instead of inserting into the
// focused window.
export class ToasControl {
  constructor({ orchestrator, canStart = () => ({ ok: true, message: '' }), emit }) {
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
      return { ok: false, message: 'Toas is already busy' }
    }

    let readiness
    try {
      readiness = this._canStart() ?? { ok: false, message: 'Toas is not ready' }
    } catch (error) {
      return { ok: false, message: error?.message ?? 'Toas is not ready' }
    }
    if (!readiness.ok) {
      return { ok: false, message: readiness.message || 'Toas is not ready' }
    }

    this._active = true
    try {
      this._orchestrator.begin({
        external: {
          done: outcome => this._finish(outcome)
        }
      })
    } catch (error) {
      this._active = false
      return { ok: false, message: error?.message ?? 'Could not start Toas' }
    }
    return { ok: true, message: '' }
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
        this._emit('failed', outcome.summary, outcome.guidance)
        return
      }
      if (outcome?.status === 'empty' || outcome?.status === 'ok') {
        const presentation = presentFailure({ category: 'no-text' })
        this._emit('failed', presentation.summary, presentation.guidance)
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
  constructor({ orchestrator, canStart = () => ({ ok: true, message: '' }) }) {
    this._control = new ToasControl({
      orchestrator,
      canStart,
      emit: (kind, ...args) => this._emit(kind, args)
    })
    this._registration = 0
    this._nameId = 0
    this._ownerWatch = 0
    this._owner = null
  }

  enable() {
    if (this._registration) {
      return
    }

    const node = Gio.DBusNodeInfo.new_for_xml(INTERFACE_XML)
    this._registration = Gio.DBus.session.register_object(
      TOAS_OBJECT_PATH,
      node.interfaces[0],
      (_connection, sender, _path, _interface, method, _params, invocation) =>
        this._handleCall(sender, method, invocation),
      null,
      null
    )
    this._nameId = Gio.bus_own_name_on_connection(
      Gio.DBus.session,
      TOAS_BUS_NAME,
      Gio.BusNameOwnerFlags.NONE,
      null,
      () => console.warn('[toas] D-Bus name lost')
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
        const result = this._control.start()
        if (result.ok) {
          this._watchOwner(sender)
        }
        invocation.return_value(new GLib.Variant('(bs)', [Boolean(result.ok), result.message ?? '']))
        return
      }
      if (method === 'Stop') {
        this._control.stop()
        invocation.return_value(null)
        return
      }
      if (method === 'Cancel') {
        this._control.cancel()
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
          new GLib.Variant('(bs)', [false, error?.message ?? 'Toas request failed'])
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
    this._ownerWatch = Gio.DBus.session.signal_subscribe(
      DBUS_NAME,
      DBUS_INTERFACE,
      'NameOwnerChanged',
      DBUS_PATH,
      owner,
      Gio.DBusSignalFlags.NONE,
      (_connection, _sender, _path, _interface, _signal, params) => this._ownerChanged(params)
    )
  }

  _unwatchOwner() {
    if (this._ownerWatch) {
      Gio.DBus.session.signal_unsubscribe(this._ownerWatch)
      this._ownerWatch = 0
    }
    this._owner = null
  }

  _ownerChanged(params) {
    const [name, , newOwner] = params.deepUnpack()
    if (!this._owner || name !== this._owner || newOwner) {
      return
    }
    this._unwatchOwner()
    this._control.cancel()
  }

  _emit(kind, args) {
    if (!this._registration) {
      return
    }
    this._unwatchOwner()
    if (kind === 'text') {
      Gio.DBus.session.emit_signal(
        null,
        TOAS_OBJECT_PATH,
        TOAS_INTERFACE,
        'TextReady',
        new GLib.Variant('(s)', [args[0] ?? ''])
      )
    } else if (kind === 'failed') {
      Gio.DBus.session.emit_signal(
        null,
        TOAS_OBJECT_PATH,
        TOAS_INTERFACE,
        'Failed',
        new GLib.Variant('(ss)', [args[0] ?? 'Voice input failed', args[1] ?? ''])
      )
    } else if (kind === 'cancelled') {
      Gio.DBus.session.emit_signal(
        null,
        TOAS_OBJECT_PATH,
        TOAS_INTERFACE,
        'Cancelled',
        new GLib.Variant('()', [])
      )
    }
  }
}
