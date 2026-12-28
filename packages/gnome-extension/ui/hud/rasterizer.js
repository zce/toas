// Direct analytical premultiplied RGBA_8888_PRE dot rasterizer for GNOME Shell.
// Consumes HudRenderer.prepareDots() output directly so the Shell GPU upload
// path (St.ImageContent.set_bytes) bypasses Cairo's per-dot FFI calls and
// Bezier tessellation while sharing 100% of the dot/theme math with paint().

import { HUD_DESIGN_HEIGHT } from './engine.js'

// Rasterizes prepared dots from `renderer` into a premultiplied RGBA_8888_PRE
// buffer (`rgba` / `rgba32` aliasing the same ArrayBuffer).
//
// Each dot's halo and core share the exact same RGB color (r, g, b), so
// sequential Porter-Duff OVER reduces algebraically to a single blend with
// combined alpha: a = a_halo + a_core - a_halo * a_core.
export function rasterizeDotsToRgba(renderer, rgba, rgba32, pixelWidth, pixelHeight, scale, offsetX) {
  const pixelCount = pixelWidth * pixelHeight
  rgba32.fill(0, 0, pixelCount)

  const count = renderer._dotCount
  if (count === 0) return 0

  const dotX = renderer._dotX
  const dotY = renderer._dotY
  const dotR = renderer._dotR
  const dotCr = renderer._dotCr
  const dotCg = renderer._dotCg
  const dotCb = renderer._dotCb
  const dotCa = renderer._dotCa
  const dotHa = renderer._dotHa
  const maxX = pixelWidth - 1
  const maxY = pixelHeight - 1

  for (let i = 0; i < count; i++) {
    const cx = dotX[i] * scale + offsetX
    const cy = dotY[i] * scale
    const cr = dotR[i] * scale
    const ca = dotCa[i]
    const ha = dotHa[i]
    const sr255 = dotCr[i] * 255
    const sg255 = dotCg[i] * 255
    const sb255 = dotCb[i] * 255

    const cPlus = cr + 0.5
    const cMinus = cr - 0.5
    const cPlus2 = cPlus * cPlus
    const cMinus2 = cMinus > 0 ? cMinus * cMinus : 0

    if (ha > 0) {
      const hr = cr * 1.7
      const hPlus = hr + 0.5
      const hMinus = hr - 0.5
      const hPlus2 = hPlus * hPlus
      const hMinus2 = hMinus > 0 ? hMinus * hMinus : 0

      let x0 = Math.floor(cx - hPlus)
      let x1 = Math.floor(cx + hPlus)
      let y0 = Math.floor(cy - hPlus)
      let y1 = Math.floor(cy + hPlus)
      if (x0 < 0) x0 = 0
      if (x1 > maxX) x1 = maxX
      if (y0 < 0) y0 = 0
      if (y1 > maxY) y1 = maxY

      for (let py = y0; py <= y1; py++) {
        const dy = py + 0.5 - cy
        const dy2 = dy * dy
        let off = (py * pixelWidth + x0) << 2
        for (let px = x0; px <= x1; px++, off += 4) {
          const dx = px + 0.5 - cx
          const d2 = dx * dx + dy2
          if (d2 >= hPlus2) continue

          let dist = -1
          let a1
          if (d2 <= hMinus2) {
            a1 = ha
          } else {
            dist = Math.sqrt(d2)
            let cov = hPlus - dist
            if (cov > 1) cov = 1
            a1 = ha * cov
          }

          let a = a1
          if (d2 < cPlus2) {
            let a2
            if (d2 <= cMinus2) {
              a2 = ca
            } else {
              if (dist < 0) dist = Math.sqrt(d2)
              let cov = cPlus - dist
              if (cov > 1) cov = 1
              a2 = ca * cov
            }
            a = a1 + a2 - a1 * a2
          }

          const da = rgba[off + 3]
          if (da === 0) {
            rgba[off] = (sr255 * a + 0.5) | 0
            rgba[off + 1] = (sg255 * a + 0.5) | 0
            rgba[off + 2] = (sb255 * a + 0.5) | 0
            rgba[off + 3] = (255 * a + 0.5) | 0
          } else {
            const invA = 1 - a
            rgba[off] = (sr255 * a + rgba[off] * invA + 0.5) | 0
            rgba[off + 1] = (sg255 * a + rgba[off + 1] * invA + 0.5) | 0
            rgba[off + 2] = (sb255 * a + rgba[off + 2] * invA + 0.5) | 0
            rgba[off + 3] = (255 * a + da * invA + 0.5) | 0
          }
        }
      }
    } else {
      let x0 = Math.floor(cx - cPlus)
      let x1 = Math.floor(cx + cPlus)
      let y0 = Math.floor(cy - cPlus)
      let y1 = Math.floor(cy + cPlus)
      if (x0 < 0) x0 = 0
      if (x1 > maxX) x1 = maxX
      if (y0 < 0) y0 = 0
      if (y1 > maxY) y1 = maxY

      for (let py = y0; py <= y1; py++) {
        const dy = py + 0.5 - cy
        const dy2 = dy * dy
        let off = (py * pixelWidth + x0) << 2
        for (let px = x0; px <= x1; px++, off += 4) {
          const dx = px + 0.5 - cx
          const d2 = dx * dx + dy2
          if (d2 >= cPlus2) continue

          let cov
          if (d2 <= cMinus2) {
            cov = 1
          } else {
            cov = cPlus - Math.sqrt(d2)
            if (cov > 1) cov = 1
          }
          const a = ca * cov
          const da = rgba[off + 3]
          if (da === 0) {
            rgba[off] = (sr255 * a + 0.5) | 0
            rgba[off + 1] = (sg255 * a + 0.5) | 0
            rgba[off + 2] = (sb255 * a + 0.5) | 0
            rgba[off + 3] = (255 * a + 0.5) | 0
          } else {
            const invA = 1 - a
            rgba[off] = (sr255 * a + rgba[off] * invA + 0.5) | 0
            rgba[off + 1] = (sg255 * a + rgba[off + 1] * invA + 0.5) | 0
            rgba[off + 2] = (sb255 * a + rgba[off + 2] * invA + 0.5) | 0
            rgba[off + 3] = (255 * a + da * invA + 0.5) | 0
          }
        }
      }
    }
  }

  return count
}

// Reusable zero-allocation framebuffer wrapper for HudOverlayView.
export class HudRgbaRasterizer {
  constructor() {
    this._buffer = null
    this._rgba = null
    this._rgba32 = null
    this._byteCapacity = 0
    this._frame = {
      pixels: null,
      width: 0,
      height: 0,
      rowStride: 0,
      count: 0
    }
  }

  _ensureBuffer(byteLength) {
    if (this._byteCapacity >= byteLength) return
    let cap = Math.max(32768, this._byteCapacity || 32768)
    while (cap < byteLength) cap *= 2
    this._buffer = new ArrayBuffer(cap)
    this._rgba = new Uint8Array(this._buffer)
    this._rgba32 = new Uint32Array(this._buffer)
    this._byteCapacity = cap
  }

  render(renderer, pixelWidth, pixelHeight, model, hover = 0, exit = 0, options = null) {
    const w = Math.round(pixelWidth)
    const h = Math.round(pixelHeight)
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      this._frame.pixels = null
      this._frame.width = 0
      this._frame.height = 0
      this._frame.rowStride = 0
      this._frame.count = 0
      return this._frame
    }

    const scale = h / HUD_DESIGN_HEIGHT
    const designWidth = Math.round(w / scale)
    const offsetX = (w - designWidth * scale) * 0.5
    const byteLength = w * h * 4
    this._ensureBuffer(byteLength)

    renderer.prepareDots(designWidth, HUD_DESIGN_HEIGHT, model, hover, exit, options)
    const count = rasterizeDotsToRgba(renderer, this._rgba, this._rgba32, w, h, scale, offsetX)

    const frame = this._frame
    frame.pixels = this._rgba.subarray(0, byteLength)
    frame.width = w
    frame.height = h
    frame.rowStride = w * 4
    frame.count = count
    return frame
  }

  clear() {
    this._buffer = null
    this._rgba = null
    this._rgba32 = null
    this._byteCapacity = 0
    this._frame.pixels = null
    this._frame.width = 0
    this._frame.height = 0
    this._frame.rowStride = 0
    this._frame.count = 0
  }
}
