import Clutter from 'gi://Clutter'
import Cogl from 'gi://Cogl'
import GLib from 'gi://GLib'
import Pango from 'gi://Pango'
import St from 'gi://St'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'

import {
  DEFAULT_HUD_THEME,
  HUD_EXIT_WIDTH,
  HUD_FPS,
  HUD_HEIGHT,
  HUD_PROCESS_WIDTH,
  HUD_RECORD_WIDTH,
  HUD_TIMING,
  HoverIntent,
  HudRenderer,
  HudSignal,
  getHudTheme,
  processingPatternForState
} from './engine.js'
import { HudRgbaRasterizer } from './rasterizer.js'
import { calculateOverlayPosition, selectMonitor } from '../placement.js'

const BOTTOM_MARGIN = 112
const GLOW_OPACITY = 255
const GLOW_ENTER_MS = 300
const GLOW_FADE_MS = 180
const OVERLAY_FADE_MS = 240
const ANIMATED_INTERVAL_MS = Math.round(1000 / HUD_FPS)

export class HudOverlayView {
  constructor(hudTheme = DEFAULT_HUD_THEME) {
    this._signal = new HudSignal()
    this._renderer = new HudRenderer(hudTheme)
    this._rasterizer = new HudRgbaRasterizer()
    this._hover = 0
    this._pointer = 0.5
    this._press = 0
    this._pressTarget = 0
    this._hoverIntent = new HoverIntent()
    this._timer = 0
    this._timerInterval = 0
    this._cancelRequested = false
    this._exitStarted = 0
    this._exitDuration = HUD_TIMING.completeMs
    this._exitProgress = 0
    this._mode = 'hidden'
    this._errorMessage = ''
    this._monitorIndex = null
    this._monitor = null
    this._layoutDirty = true
    this._compositingHeld = false
    this._hiding = false
    this._privateMode = false
    this._destroyed = false
    this._themeClass = null
    this._actorsRealized = false
    this._animationsEnabled = true
    this._stSettings = null
    this._animChangedId = 0
    this._monitorsChangedId = 0

    this._overlay = null
    this._glow = null
    this._contentBox = null
    this._canvas = null
    this._error = null
    this._imageContent = null
    this._coglContext = null
    this._useImageContent = false
    this._lastPaintedWidth = 0
    this._glowBaseX = 0
    this._glowBaseY = 0
    this._paintOptions = {
      pointer: 0.5,
      press: 0,
      cancel: false,
      private: false
    }
  }

  // Realizes Clutter/St actors and chrome registration lazily on first use so
  // extension enable() and idle sessions carry zero scene-graph or layout cost.
  _ensureActors() {
    if (this._actorsRealized || this._destroyed) return
    this._actorsRealized = true

    this._stSettings = St.Settings.get()
    this._animationsEnabled = Boolean(this._stSettings.enable_animations)
    this._animChangedId = this._stSettings.connect('notify::enable-animations', () => {
      this._animationsEnabled = Boolean(this._stSettings.enable_animations)
      this._stopAnimation()
      if (this._overlay?.visible && this._isHudMode()) {
        this._startAnimation()
        this._requestPaint()
      }
    })

    this._glow = new St.Widget({
      style_class: 'toas-hud-glow',
      visible: false,
      reactive: false,
      can_focus: false,
      opacity: 0
    })

    this._canvas = this._createCanvas()

    this._error = new St.Label({
      style_class: 'toas-hud-error-label',
      text: this._errorMessage,
      visible: this._mode === 'error',
      y_align: Clutter.ActorAlign.CENTER
    })
    this._error.get_clutter_text().set_ellipsize(Pango.EllipsizeMode.END)
    this._error.get_clutter_text().set_single_line_mode(true)

    this._contentBox = new St.BoxLayout()
    this._contentBox.add_child(this._canvas)
    this._contentBox.add_child(this._error)

    this._overlay = new St.Button({
      name: 'toas-hud-overlay',
      style_class: 'toas-hud-overlay',
      height: HUD_HEIGHT,
      child: this._contentBox,
      visible: false,
      reactive: true,
      track_hover: true,
      can_focus: true,
      accessible_name: 'Cancel voice input'
    })
    Main.layoutManager.addTopChrome(this._glow)
    Main.layoutManager.addTopChrome(this._overlay)
    this._syncThemeSurface()
    this._syncPrivateSurface()
    this._applyModeToActors(this._mode, 'hidden')

    this._overlay.connect('clicked', () => {
      if (!this._hiding && this._isHudMode()) {
        // A stationary click only arms the cancel glyph; the second click
        // (or a hover followed by one click) cancels the live voice input.
        if (!this._hoverIntent.active) {
          this._hoverIntent.active = true
          this._syncInteraction()
          return
        }
        this._cancelRequested = true
        this._onCancelRequested?.()
      }
    })
    this._overlay.connect('motion-event', (_actor, event) => {
      if (!this._hiding && this._isHudMode()) {
        const [x, y] = event.get_coords()
        const actorX = this._overlay.get_transformed_position()[0]
        const nextPointer = Math.max(0, Math.min(1, (x - actorX) / Math.max(1, this._overlay.width)))
        const pointerChanged = Math.abs(nextPointer - this._pointer) > 1e-4
        this._pointer = nextPointer
        const wasHovering = this._hoverIntent.active
        this._hoverIntent.move(x, y)
        if (this._hoverIntent.active !== wasHovering || (!this._animationsEnabled && this._hoverIntent.active && pointerChanged)) {
          this._syncInteraction()
        }
      }
      return Clutter.EVENT_PROPAGATE
    })
    this._overlay.connect('leave-event', () => {
      const wasHovering = this._hoverIntent.active
      this._hoverIntent.reset()
      this._pressTarget = 0
      if (wasHovering) this._syncInteraction()
      return Clutter.EVENT_PROPAGATE
    })
    this._overlay.connect('button-press-event', (_actor, event) => {
      if (!this._hiding && this._isHudMode() && event.get_button() === Clutter.BUTTON_PRIMARY) {
        this._pressTarget = 1
        this._syncInteraction()
      }
      return Clutter.EVENT_PROPAGATE
    })
    this._overlay.connect('button-release-event', () => {
      this._pressTarget = 0
      this._syncInteraction()
      return Clutter.EVENT_PROPAGATE
    })

    this._overlay.connect('notify::width', () => {
      this._syncTranslation()
      if (this._useImageContent && this._overlay?.visible && this._isHudMode()) {
        const logicalW = Math.max(1, Math.round(this._canvas.width))
        if (logicalW !== this._lastPaintedWidth) this._paintFrame()
      }
    })
    this._overlay.connect('notify::height', () => this._syncTranslation())
    this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => {
      this._monitorIndex = null
      this._monitor = null
      if (this._overlay?.visible) this._reposition()
      else this._layoutDirty = true
    })
  }

  _createCanvas() {
    try {
      const coglContext = global.stage?.context?.get_backend?.()?.get_cogl_context?.()
      if (coglContext && St.ImageContent && Cogl?.PixelFormat?.RGBA_8888_PRE != null) {
        const imageContent = new St.ImageContent()
        const widget = new St.Widget({
          name: 'toas-hud-canvas',
          width: HUD_RECORD_WIDTH,
          height: HUD_HEIGHT,
          y_align: Clutter.ActorAlign.CENTER,
          content: imageContent,
          content_gravity: Clutter.ContentGravity.RESIZE_FILL
        })
        widget.set_content_scaling_filters?.(Clutter.ScalingFilter.LINEAR, Clutter.ScalingFilter.LINEAR)
        widget.connect('notify::resource-scale', () => {
          if (this._overlay?.visible && this._isHudMode()) this._paintFrame()
        })
        this._coglContext = coglContext
        this._imageContent = imageContent
        this._useImageContent = true
        return widget
      }
    } catch (error) {
      console.warn(`[toas] Falling back to Cairo HUD canvas: ${error.message}`)
    }

    this._useImageContent = false
    this._coglContext = null
    this._imageContent = null
    return this._createCairoCanvas(HUD_RECORD_WIDTH)
  }

  _createCairoCanvas(width) {
    const area = new St.DrawingArea({
      name: 'toas-hud-canvas',
      width,
      height: HUD_HEIGHT,
      y_align: Clutter.ActorAlign.CENTER
    })
    area.connect('repaint', canvas => this._repaintCairo(canvas))
    return area
  }

  // Runtime fallback if St.ImageContent texture upload fails after construction:
  // swaps in a Cairo St.DrawingArea sized to the active state's target width so
  // in-progress width transitions never freeze halfway and logs never spam.
  _fallbackToCairo(error) {
    console.warn(`[toas] Switching to Cairo HUD canvas after texture upload failed: ${error.message}`)
    const oldCanvas = this._canvas
    const targetWidth = this._hiding
      ? HUD_EXIT_WIDTH
      : this._mode === 'recording' ? HUD_RECORD_WIDTH : HUD_PROCESS_WIDTH
    const visible = oldCanvas ? oldCanvas.visible : this._isHudMode()

    this._useImageContent = false
    this._imageContent = null
    this._coglContext = null
    this._rasterizer?.clear()

    const cairoCanvas = this._createCairoCanvas(targetWidth)
    cairoCanvas.visible = visible
    this._canvas = cairoCanvas
    if (this._contentBox) {
      this._contentBox.insert_child_at_index(cairoCanvas, 0)
      if (oldCanvas) {
        oldCanvas.remove_all_transitions()
        this._contentBox.remove_child(oldCanvas)
        oldCanvas.destroy()
      }
    }
    this._reposition()
    cairoCanvas.queue_repaint()
  }

  _resourceScale() {
    const scale = this._canvas?.get_resource_scale?.()
    if (Number.isFinite(scale) && scale > 0) return scale
    const fallback = St.ThemeContext.get_for_stage(global.stage).scale_factor
    return Number.isFinite(fallback) && fallback > 0 ? fallback : 1
  }

  _isHudMode() {
    return this._mode === 'recording' || this._mode === 'busy'
  }

  _syncThemeSurface(theme = this._renderer.theme) {
    if (!this._actorsRealized) return
    const nextClass = `toas-hud-theme-${theme.id}`
    if (this._themeClass === nextClass) return
    if (this._themeClass) {
      this._glow?.remove_style_class_name(this._themeClass)
      this._overlay?.remove_style_class_name(this._themeClass)
    }
    this._themeClass = nextClass
    this._glow?.add_style_class_name(nextClass)
    this._overlay?.add_style_class_name(nextClass)
  }

  _syncPrivateSurface() {
    if (!this._actorsRealized) return
    const active = this._privateMode && this._isHudMode()
    if (active) {
      this._glow?.add_style_class_name('toas-hud-private')
      this._overlay?.add_style_class_name('toas-hud-private')
    } else {
      this._glow?.remove_style_class_name('toas-hud-private')
      this._overlay?.remove_style_class_name('toas-hud-private')
    }
  }

  _requestPaint() {
    if (!this._actorsRealized || !this._canvas) return
    if (this._useImageContent) {
      if (this._overlay?.visible && this._isHudMode()) this._paintFrame()
    } else {
      this._canvas.queue_repaint()
    }
  }

  _paintFrame() {
    if (!this._useImageContent || !this._imageContent || !this._coglContext || !this._isHudMode()) return
    const logicalW = Math.max(1, Math.round(this._canvas.width))
    const scale = this._resourceScale()
    const pixelW = Math.max(1, Math.round(logicalW * scale))
    const pixelH = Math.max(1, Math.round(HUD_HEIGHT * scale))
    const opts = this._paintOptions
    opts.pointer = this._pointer
    opts.press = this._press
    opts.cancel = this._cancelRequested
    opts.private = this._privateMode

    const frame = this._rasterizer.render(
      this._renderer,
      pixelW,
      pixelH,
      this._signal,
      this._hover,
      this._exitProgress,
      opts
    )
    if (!frame.pixels) return
    this._lastPaintedWidth = logicalW
    try {
      this._imageContent.set_bytes(
        this._coglContext,
        new GLib.Bytes(frame.pixels),
        Cogl.PixelFormat.RGBA_8888_PRE,
        frame.width,
        frame.height,
        frame.rowStride
      )
    } catch (error) {
      this._fallbackToCairo(error)
    }
  }

  setHudTheme(id) {
    if (!this._renderer) return
    const theme = this._renderer.setTheme(id)
    this._syncThemeSurface(getHudTheme(theme.id))
    this._requestPaint()
  }

  setPrivate(enabled) {
    const next = Boolean(enabled)
    if (this._privateMode === next) return
    this._privateMode = next
    this._syncPrivateSurface()
    this._requestPaint()
  }

  render(state, message = '') {
    if (state === 'error') {
      this._errorMessage = String(message || 'Voice input failed').trim()
      if (this._error) this._error.text = this._errorMessage
      return
    }
    const prevPattern = this._signal.processingPattern
    this._signal.setProcessingPattern(processingPatternForState(state))
    if (this._actorsRealized && this._overlay?.visible && this._mode === 'busy' && this._signal.processingPattern !== prevPattern) {
      if (!this._timer) this._startAnimation()
      this._requestPaint()
    }
  }

  _syncInteraction() {
    if (this._animationsEnabled) return
    const targetHover = !this._hiding && this._hoverIntent.active ? 1 : 0
    const targetPress = !this._hiding && this._pressTarget ? 1 : 0
    this._hover = targetHover
    this._press = targetPress
    this._requestPaint()
  }

  _applyModeToActors(mode, previousMode) {
    const animated = this._animationsEnabled
    const hudVisible = this._isHudMode()
    this._canvas.visible = hudVisible
    this._error.visible = mode === 'error'
    if (mode === 'error') this._overlay.add_style_class_name('toas-hud-error')
    else this._overlay.remove_style_class_name('toas-hud-error')
    this._overlay.reactive = hudVisible
    this._overlay.can_focus = hudVisible

    this._syncPrivateSurface()
    const sameVisibleMode = hudVisible && mode === previousMode && !this._hiding
    if (hudVisible) {
      if (mode !== previousMode || this._hiding) {
        const targetWidth = mode === 'recording' ? HUD_RECORD_WIDTH : HUD_PROCESS_WIDTH
        this._canvas.remove_all_transitions()
        if (!this._hiding && previousMode === 'recording' && mode === 'busy' && animated) {
          this._canvas.ease({ width: targetWidth, duration: HUD_TIMING.processResizeMs, mode: Clutter.AnimationMode.EASE_IN_OUT_SINE })
        } else {
          this._canvas.width = targetWidth
        }
      }
      if (!animated && mode === 'busy' && this._overlay.visible && !this._timer) {
        this._startAnimation()
      }
      this._requestPaint()
    } else {
      this._canvas.remove_all_transitions()
      this._fadeGlowOut(GLOW_FADE_MS)
      this._stopAnimation()
    }
    if (!sameVisibleMode) this._reposition()
  }

  setMode(mode) {
    const previousMode = this._mode
    this._mode = mode
    if (!this._actorsRealized) return
    this._applyModeToActors(mode, previousMode)
  }

  setOnCancelRequested(handler) {
    this._onCancelRequested = handler
  }

  setMonitor(index) {
    const next = Number.isInteger(index) && index >= 0 ? index : null
    if (this._monitorIndex === next && this._monitor) return
    this._monitorIndex = next
    this._monitor = null
    if (this._actorsRealized && this._overlay?.visible) this._reposition()
    else this._layoutDirty = true
  }

  resetLevels() {
    this._signal.reset()
    this._renderer.reset()
    this._cancelRequested = false
    this._hover = 0
    this._pointer = 0.5
    this._press = 0
    this._pressTarget = 0
    this._hoverIntent.reset()
    this._requestPaint()
  }

  setLevel(rms) {
    if (this._mode !== 'recording') return
    this._signal.pushRms(rms)
  }

  show() {
    if (this._destroyed) return
    this._ensureActors()
    const animated = this._animationsEnabled
    const hudMode = this._isHudMode()
    if (!this._overlay.visible || this._hiding) {
      const [x, y] = global.get_pointer()
      this._hoverIntent.reset(x, y)
      this._hover = 0
      this._pointer = 0.5
      this._press = 0
      this._pressTarget = 0
    }
    this._hiding = false
    this._exitProgress = 0
    this._cancelRequested = false
    this._overlay.remove_all_transitions()
    this._setCompositingHeld(true)
    if (this._layoutDirty || !this._overlay.visible) this._reposition()

    if (hudMode) {
      const alreadyVisible = this._glow.visible
      this._glow.remove_all_transitions()
      this._glow.show()
      if (animated) {
        if (!alreadyVisible) this._glow.opacity = 0
        this._glow.ease({ opacity: GLOW_OPACITY, duration: GLOW_ENTER_MS, mode: Clutter.AnimationMode.EASE_OUT_CUBIC })
      } else {
        this._glow.opacity = GLOW_OPACITY
      }
    }

    this._overlay.reactive = hudMode
    if (!this._overlay.visible) {
      const finalWidth = this._canvas.width
      if (hudMode && animated) this._canvas.width = HUD_HEIGHT
      this._overlay.show()
      if (hudMode && this._useImageContent) this._paintFrame()
      if (animated) {
        if (hudMode) this._canvas.ease({ width: finalWidth, duration: HUD_TIMING.enterMs, mode: Clutter.AnimationMode.EASE_OUT_CUBIC })
        this._overlay.opacity = 0
        this._overlay.ease({ opacity: 255, duration: OVERLAY_FADE_MS, mode: Clutter.AnimationMode.EASE_OUT_CUBIC })
      } else {
        this._overlay.opacity = 255
      }
    } else {
      this._overlay.opacity = 255
      if (hudMode && this._useImageContent) this._paintFrame()
    }
    if (hudMode) this._startAnimation()
  }

  hide() {
    if (!this._actorsRealized || this._hiding || !this._overlay?.visible) return
    this._hiding = true
    this._overlay.reactive = false
    this._hoverIntent.reset()
    this._pressTarget = 0
    this._overlay.remove_all_transitions()
    this._canvas.remove_all_transitions()

    if (!this._animationsEnabled) {
      this._finishHide()
      return
    }

    this._exitDuration = this._cancelRequested
      ? HUD_TIMING.cancelMs
      : this._mode === 'busy' ? HUD_TIMING.completeMs : HUD_TIMING.quickExitMs
    this._exitStarted = GLib.get_monotonic_time()
    this._fadeGlowOut(this._exitDuration)

    if (this._canvas.visible) {
      this._canvas.ease({ width: HUD_EXIT_WIDTH, duration: this._exitDuration, mode: Clutter.AnimationMode.EASE_IN_OUT_SINE })
    }
    this._overlay.ease({
      opacity: 0,
      duration: this._exitDuration,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => { if (this._hiding && !this._destroyed) this._finishHide() }
    })
  }

  _finishHide() {
    this._stopAnimation()
    this._signal.reset()
    this._renderer.reset()
    this._glow.remove_all_transitions()
    this._glow.opacity = 0
    this._glow.hide()
    this._overlay.hide()
    this._mode = 'hidden'
    this._lastPaintedWidth = 0
    this._syncPrivateSurface()
    this._hover = 0
    this._pointer = 0.5
    this._press = 0
    this._pressTarget = 0
    this._hoverIntent.reset()
    this._cancelRequested = false
    this._exitProgress = 0
    this._hiding = false
    this._setCompositingHeld(false)
  }

  _fadeGlowOut(duration) {
    if (!this._glow?.visible) return
    this._glow.remove_all_transitions()
    if (!this._animationsEnabled) {
      this._glow.opacity = 0
      this._glow.hide()
      return
    }
    this._glow.ease({
      opacity: 0,
      duration,
      mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      onStopped: () => { if (!this._destroyed && this._glow?.opacity === 0) this._glow.hide() }
    })
  }

  _startAnimation() {
    const interval = this._animationsEnabled ? ANIMATED_INTERVAL_MS : HUD_TIMING.reducedRepaintMs
    if (this._timer && this._timerInterval === interval) return
    this._stopAnimation()
    this._timerInterval = interval
    let previous = GLib.get_monotonic_time()
    this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, interval, () => {
      if (this._destroyed || !this._overlay?.visible || !this._isHudMode()) {
        this._timer = 0
        this._timerInterval = 0
        return GLib.SOURCE_REMOVE
      }
      const animated = this._animationsEnabled
      const now = GLib.get_monotonic_time()
      const dt = Math.min(animated ? 0.1 : 0.16, (now - previous) / 1000000)
      previous = now
      this._signal.advance(dt, this._mode, !animated)
      if (this._hiding) {
        this._exitProgress = Math.min(1, (now - this._exitStarted) / (this._exitDuration * 1000))
      }
      const targetHover = !this._hiding && this._hoverIntent.active ? 1 : 0
      const targetPress = !this._hiding && this._pressTarget ? 1 : 0
      if (animated) {
        this._hover += (targetHover - this._hover) * (1 - Math.exp(-dt / 0.105))
        this._press += (targetPress - this._press) * (1 - Math.exp(-dt / 0.07))
      } else {
        this._hover = targetHover
        this._press = targetPress
      }

      if (this._useImageContent) this._paintFrame()
      else this._canvas.queue_repaint()

      // Reduced-motion processing is stationary once live/cool settle: sleep at 0 Hz
      // until mode, pattern, hover, theme, or hide triggers a repaint.
      if (!animated && this._mode === 'busy' && !this._hiding && this._signal.cool >= 0.999 && this._signal.live <= 0.001) {
        this._timer = 0
        this._timerInterval = 0
        return GLib.SOURCE_REMOVE
      }
      return GLib.SOURCE_CONTINUE
    })
  }

  _stopAnimation() {
    if (this._timer) {
      GLib.source_remove(this._timer)
      this._timer = 0
      this._timerInterval = 0
    }
  }

  _repaintCairo(area) {
    if (!this._isHudMode()) return
    const cr = area.get_context()
    try {
      const [w, h] = area.get_surface_size()
      const opts = this._paintOptions
      opts.pointer = this._pointer
      opts.press = this._press
      opts.cancel = this._cancelRequested
      opts.private = this._privateMode
      this._renderer.paintSurface(cr, w, h, this._signal, this._hover, this._exitProgress, opts)
    } finally {
      cr.$dispose()
    }
  }

  _resolveMonitor() {
    this._monitor ??= selectMonitor(Main.layoutManager.monitors, Main.layoutManager.primaryMonitor, this._monitorIndex)
    return this._monitor
  }

  _reposition() {
    if (!this._overlay) return
    const monitor = this._resolveMonitor()
    if (!monitor) return
    const [, w] = this._overlay.get_preferred_width(-1)
    const [, h] = this._overlay.get_preferred_height(w)
    const [, gw] = this._glow.get_preferred_width(-1)
    const [, gh] = this._glow.get_preferred_height(gw)
    const { x, y } = calculateOverlayPosition(monitor, w, h, BOTTOM_MARGIN)
    this._overlay.set_position(x, y)
    this._glowBaseX = Math.round(x + (w - gw) / 2)
    this._glowBaseY = Math.round(y + (h - gh) / 2)
    this._glow.set_position(this._glowBaseX, this._glowBaseY)
    this._glow.translation_x = 0
    this._glow.translation_y = 0
    this._overlay.translation_x = 0
    this._overlay.translation_y = 0
    this._layoutDirty = false
  }

  _syncTranslation() {
    const monitor = this._resolveMonitor()
    if (!monitor || !this._overlay || this._overlay.width <= 0 || this._overlay.height <= 0) return
    const { x, y } = calculateOverlayPosition(monitor, this._overlay.width, this._overlay.height, BOTTOM_MARGIN)
    this._overlay.translation_x = x - this._overlay.x
    this._overlay.translation_y = y - this._overlay.y
    const targetGlowX = Math.round(x + (this._overlay.width - this._glow.width) / 2)
    const targetGlowY = Math.round(y + (this._overlay.height - this._glow.height) / 2)
    this._glow.translation_x = targetGlowX - this._glowBaseX
    this._glow.translation_y = targetGlowY - this._glowBaseY
  }

  _setCompositingHeld(held) {
    if (this._compositingHeld === held) return
    if (held) global.compositor.disable_unredirect()
    else global.compositor.enable_unredirect()
    this._compositingHeld = held
  }

  destroy() {
    this._destroyed = true
    this._stopAnimation()
    this._renderer?.clear()
    this._rasterizer?.clear()
    this._canvas?.remove_all_transitions()
    this._glow?.remove_all_transitions()
    this._overlay?.remove_all_transitions()
    this._setCompositingHeld(false)
    if (this._animChangedId && this._stSettings) {
      this._stSettings.disconnect(this._animChangedId)
    }
    this._animChangedId = 0
    this._stSettings = null
    if (this._monitorsChangedId) {
      Main.layoutManager.disconnect(this._monitorsChangedId)
      this._monitorsChangedId = 0
    }
    for (const actor of [this._glow, this._overlay]) {
      if (actor) {
        Main.layoutManager.removeChrome(actor)
        actor.destroy()
      }
    }
    this._overlay = this._glow = this._contentBox = this._canvas = this._error = null
    this._imageContent = this._coglContext = null
    this._signal = this._renderer = this._rasterizer = this._onCancelRequested = this._themeClass = this._monitor = null
    this._hoverIntent?.reset()
    this._hoverIntent = null
  }
}
