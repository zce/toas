// Direct premultiplied RGBA_8888_PRE rasterizer correctness, buffer reuse,
// premultiplied alpha invariants, and pixel-parity against real Cairo output.
// Decodes Cairo's PNG output via Gio.ZlibDecompressor (zero GdkPixbuf dependency
// so minimal headless CI environments pass without extra typelibs).

import cairo from 'cairo'
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import {
  HUD_HEIGHT,
  HUD_PROCESS_WIDTH,
  HUD_RECORD_WIDTH,
  HUD_THEMES,
  HudRenderer,
  HudSignal
} from '../ui/hud/engine.js'
import { HudRgbaRasterizer } from '../ui/hud/rasterizer.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

function activeSignal(stage = 'recording', pattern = 'flow') {
  const s = new HudSignal()
  for (let i = 0; i < 45; i++) {
    s.pushRms(0.02 * (0.55 + 0.45 * Math.abs(Math.sin(i * 0.25))))
    s.advance(1 / 30, 'recording')
  }
  if (stage === 'busy') {
    s.setProcessingPattern(pattern)
    for (let i = 0; i < 18; i++) s.advance(1 / 30, 'busy')
  }
  return s
}

function paethPredictor(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

// Minimal RGBA8 PNG decoder using Gio.ZlibDecompressor for Cairo surface readback.
function decodePngRgba(pngBytes) {
  const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength)
  let offset = 8 // skip 8-byte PNG signature
  let width = 0
  let height = 0
  let colorType = 0
  const idatChunks = []
  let idatTotal = 0

  while (offset + 8 <= pngBytes.byteLength) {
    const length = view.getUint32(offset, false)
    const type = String.fromCharCode(
      pngBytes[offset + 4],
      pngBytes[offset + 5],
      pngBytes[offset + 6],
      pngBytes[offset + 7]
    )
    const dataStart = offset + 8
    if (type === 'IHDR') {
      width = view.getUint32(dataStart, false)
      height = view.getUint32(dataStart + 4, false)
      colorType = pngBytes[dataStart + 9]
    } else if (type === 'IDAT') {
      idatChunks.push(pngBytes.subarray(dataStart, dataStart + length))
      idatTotal += length
    } else if (type === 'IEND') {
      break
    }
    offset = dataStart + length + 4
  }

  expectEqual(colorType, 6, 'Cairo ARGB32 PNG must use 8-bit RGBA color type 6')
  const compressed = new Uint8Array(idatTotal)
  let pos = 0
  for (const chunk of idatChunks) {
    compressed.set(chunk, pos)
    pos += chunk.length
  }

  const decompressor = Gio.ZlibDecompressor.new(Gio.ZlibCompressorFormat.ZLIB)
  const memOut = Gio.MemoryOutputStream.new_resizable()
  const convOut = Gio.ConverterOutputStream.new(memOut, decompressor)
  convOut.write_all(compressed, null)
  convOut.close(null)
  const raw = memOut.steal_as_bytes().get_data()

  const stride = width * 4
  const pixels = new Uint8Array(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const srcRow = y * (stride + 1) + 1
    const dstRow = y * stride
    const prevRow = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const value = raw[srcRow + x]
      const a = x >= 4 ? pixels[dstRow + x - 4] : 0
      const b = y > 0 ? pixels[prevRow + x] : 0
      const c = x >= 4 && y > 0 ? pixels[prevRow + x - 4] : 0
      let recon = value
      if (filter === 1) recon = value + a
      else if (filter === 2) recon = value + b
      else if (filter === 3) recon = value + ((a + b) >> 1)
      else if (filter === 4) recon = value + paethPredictor(a, b, c)
      pixels[dstRow + x] = recon & 0xff
    }
  }
  return pixels
}

function renderCairoPremul(renderer, width, height, model, hover = 0, exit = 0, options = null) {
  const surface = new cairo.ImageSurface(cairo.Format.ARGB32, width, height)
  const cr = new cairo.Context(surface)
  renderer.paintSurface(cr, width, height, model, hover, exit, options)
  cr.$dispose()

  const tmpDir = GLib.dir_make_tmp('toas-rast-test-XXXXXX')
  const pngPath = GLib.build_filenamev([tmpDir, 'ref.png'])
  try {
    surface.writeToPNG(pngPath)
    surface.finish()
    const [, pngBytes] = GLib.file_get_contents(pngPath)
    const raw = decodePngRgba(pngBytes)
    const out = new Uint8Array(width * height * 4)
    for (let i = 0; i < out.length; i += 4) {
      const a = raw[i + 3]
      out[i] = Math.round(raw[i] * a / 255)
      out[i + 1] = Math.round(raw[i + 1] * a / 255)
      out[i + 2] = Math.round(raw[i + 2] * a / 255)
      out[i + 3] = a
    }
    return out
  } finally {
    try { Gio.File.new_for_path(pngPath).delete(null) } catch { /* cleaned */ }
    try { GLib.rmdir(tmpDir) } catch { /* cleaned */ }
  }
}

function channelRmse(a, b) {
  let sumSq = 0
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i]
    sumSq += d * d
  }
  return Math.sqrt(sumSq / a.length)
}

test('HudRgbaRasterizer matches Cairo output closely across all themes, modes, and HiDPI scales', () => {
  const rasterizer = new HudRgbaRasterizer()

  for (const theme of HUD_THEMES) {
    const recSignal = activeSignal('recording')
    for (const scale of [1, 2]) {
      const w = HUD_RECORD_WIDTH * scale
      const h = HUD_HEIGHT * scale
      const refRenderer = new HudRenderer(theme.id)
      const rastRenderer = new HudRenderer(theme.id)

      const ref = renderCairoPremul(refRenderer, w, h, recSignal)
      const frame = rasterizer.render(rastRenderer, w, h, recSignal)

      expectEqual(frame.width, w)
      expectEqual(frame.height, h)
      expectEqual(frame.rowStride, w * 4)
      expectEqual(frame.pixels.byteLength, w * h * 4)
      expectTruthy(frame.count > 300, `${theme.id} @${scale}x must render visible dots`)

      const rmse = channelRmse(ref, frame.pixels)
      const limit = scale === 1 ? 4.5 : 2.5
      expectTruthy(rmse < limit, `${theme.id} @${scale}x RMSE ${rmse.toFixed(2)} >= ${limit}`)
    }

    // Hover CANCEL + Private mode at 2x
    const w = HUD_PROCESS_WIDTH * 2
    const h = HUD_HEIGHT * 2
    const busySignal = activeSignal('busy', 'pulse')
    const opts = { pointer: 0.5, press: 0.5, cancel: false, private: true }
    const ref = renderCairoPremul(new HudRenderer(theme.id), w, h, busySignal, 1, 0, opts)
    const frame = rasterizer.render(new HudRenderer(theme.id), w, h, busySignal, 1, 0, opts)
    const rmse = channelRmse(ref, frame.pixels)
    expectTruthy(rmse < 3.0, `${theme.id} hover+private @2x RMSE ${rmse.toFixed(2)}`)
  }

  rasterizer.clear()
})

test('HudRgbaRasterizer preserves premultiplied alpha invariants and reuses backing buffers', () => {
  const rasterizer = new HudRgbaRasterizer()
  const renderer = new HudRenderer('braid')
  const s = activeSignal('recording')

  const first = rasterizer.render(renderer, HUD_RECORD_WIDTH * 2, HUD_HEIGHT * 2, s, 0.7, 0.2, { pointer: 0.3, cancel: true })
  const bufferRef = first.pixels.buffer
  expectTruthy(first.count > 0)

  // Every premultiplied RGBA_8888_PRE pixel must satisfy R,G,B <= A.
  let nonEmpty = 0
  for (let i = 0; i < first.pixels.length; i += 4) {
    const a = first.pixels[i + 3]
    if (a > 0) nonEmpty++
    expectTruthy(first.pixels[i] <= a && first.pixels[i + 1] <= a && first.pixels[i + 2] <= a, 'premultiplied channel exceeded alpha')
  }
  expectTruthy(nonEmpty > 500, 'rendered frame must contain visible pixels')

  // Shrinking to process width and transition widths must reuse the same ArrayBuffer.
  const narrower = rasterizer.render(renderer, HUD_PROCESS_WIDTH * 2, HUD_HEIGHT * 2, s)
  expectEqual(narrower.pixels.buffer, bufferRef)
  expectEqual(narrower.pixels.byteLength, HUD_PROCESS_WIDTH * 2 * HUD_HEIGHT * 2 * 4)

  // Degenerate dimensions fail safely.
  const empty = rasterizer.render(renderer, 0, HUD_HEIGHT, s)
  expectEqual(empty.count, 0)
  expectEqual(empty.pixels, null)

  rasterizer.clear()
  expectEqual(rasterizer._buffer, null)
})

await run()
