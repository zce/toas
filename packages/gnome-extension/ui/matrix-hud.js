import { AudioLevelMeter } from './level-meter.js'

export const RECORD_WIDTH = 164
export const PROCESS_WIDTH = 136
export const MATRIX_HEIGHT = 40
export const MATRIX_STEP = 3.5
export const MATRIX_FPS = 30

export const HUD_HEIGHT = 36
export const HUD_RECORD_WIDTH = Math.round(RECORD_WIDTH * HUD_HEIGHT / MATRIX_HEIGHT)
export const HUD_PROCESS_WIDTH = Math.round(PROCESS_WIDTH * HUD_HEIGHT / MATRIX_HEIGHT)
export const HUD_EXIT_WIDTH = Math.round(46 * HUD_HEIGHT / MATRIX_HEIGHT)

const ROWS = 11
const HISTORY = 64
const TAU = Math.PI * 2
const INV_SIGMA_SQ = 1 / 0.63
const HEAD_KEEP = Math.exp(-1 / (MATRIX_FPS * 0.12))
const TAIL_KEEP = Math.exp(-1 / (MATRIX_FPS * 0.38))

const rates = [0.55, 0.85, 1.25, 1.65]
const spatial = [1.4, 2.4, 3.8, 5.6]
const coeff = [0.32, 0.20, 0.13, 0.08]
const base = [135 / 255, 192 / 255, 1]
const core = [229 / 255, 242 / 255, 1]
const amber = [216 / 255, 154 / 255, 121 / 255]

const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x))
const smooth = x => {
  const t = clamp(x)
  return t * t * (3 - 2 * t)
}
const follow = (v, to, dt, tau) => v + (to - v) * (1 - Math.exp(-dt / tau))

// Row-only constants: y geometry is independent of capsule width.
const ROW_Y = new Float32Array(ROWS)
const ROW_CENTER = new Float32Array(ROWS)
const ROW_IDLE_ALPHA = new Float32Array(ROWS)
{
  const oy = MATRIX_HEIGHT / 2 - (ROWS - 1) * MATRIX_STEP / 2
  const halfH = MATRIX_HEIGHT / 2
  for (let row = 0; row < ROWS; row++) {
    const py = oy + row * MATRIX_STEP
    const dy = (py - halfH) / 4.7
    ROW_Y[row] = py
    ROW_CENTER[row] = Math.exp(-dy * dy)
    ROW_IDLE_ALPHA[row] = 0.077 * (1 - 0.65 * smooth(Math.abs(py - halfH) / halfH))
  }
}

export const contour = p => (2 / Math.PI) * Math.asin(Math.sin(p))

export class MatrixSignal {
  constructor() {
    this.history = new Float32Array(HISTORY)
    this._meter = new AudioLevelMeter()
    this.reset()
  }

  reset() {
    this.history.fill(0)
    this._meter.reset()
    this.head = 0
    this.time = 0
    this.goal = 0
    this.voice = 0
    this.processMix = 0
    this.phase = [0.1, 1.7, 3.3, 4.6]
  }

  pushRms(rms) {
    const level = this._meter.push(rms)
    const db = 20 * Math.log10(Math.max(1e-6, Number.isFinite(rms) ? rms : 0))
    const loudness = clamp((db + 60) / 48)
    this.goal = clamp(0.55 * Math.sqrt(level) + 0.5 * loudness, 0, 0.9)
    this.history[this.head] = this.goal
    this.head = (this.head + 1) % HISTORY
  }

  past(age) {
    const bounded = clamp(age, 0, HISTORY - 2)
    const offset = Math.floor(bounded)
    const fraction = bounded - offset
    const newer = (this.head - 1 - offset + HISTORY) % HISTORY
    const older = (newer - 1 + HISTORY) % HISTORY
    return this.history[newer] * (1 - fraction) + this.history[older] * fraction
  }

  advance(dt, mode) {
    if (!Number.isFinite(dt) || dt <= 0) return
    const h = Math.min(0.08, dt)
    const recording = mode === 'recording'
    const busy = mode === 'busy'
    this.time += h

    const target = recording ? this.goal : 0
    this.voice = follow(this.voice, target, h, target > this.voice ? 0.13 : 0.22)

    const rate = recording ? 1 : busy ? 0.15 : 0
    const step = h * TAU * (this.voice * 0.35 + 0.42) * rate
    for (let i = 0; i < 4; i++) {
      this.phase[i] += step * rates[i]
    }
    this.processMix = follow(this.processMix, busy ? 1 : 0, h, 0.22)
  }
}

export class MatrixHoverIntent {
  constructor() {
    this.reset()
  }

  reset(x = null, y = null) {
    this.active = false
    this.x = x
    this.y = y
  }

  move(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    if (this.x === null || this.y === null) {
      this.x = x
      this.y = y
    } else if (Math.hypot(x - this.x, y - this.y) >= 3) {
      this.active = true
    }
  }
}

const LETTERS = {
  C: ['0111', '1000', '1000', '1000', '0111'],
  A: ['0110', '1001', '1111', '1001', '1001'],
  N: ['1001', '1101', '1011', '1001', '1001'],
  E: ['1111', '1000', '1110', '1000', '1111'],
  L: ['1000', '1000', '1000', '1000', '1111']
}

function geometry(width) {
  const cols = Math.max(2, Math.floor(width / MATRIX_STEP))
  const size = cols * ROWS
  const xy = new Float32Array(size * 2)
  const edge = new Float32Array(size)
  const glyph = new Uint8Array(size)
  const taper = new Float32Array(cols)
  const ox = width / 2 - (cols - 1) * MATRIX_STEP / 2
  const halfH = MATRIX_HEIGHT / 2

  for (let col = 0; col < cols; col++) {
    const u = col / (cols - 1)
    taper[col] = Math.min(smooth(u * 7), smooth((1 - u) * 7))
    const px = ox + col * MATRIX_STEP
    const dx = Math.max(0, Math.abs(px - width / 2) - (width - MATRIX_HEIGHT) / 2)

    for (let row = 0; row < ROWS; row++) {
      const n = col * ROWS + row
      const py = ROW_Y[row]
      const signed = halfH - Math.hypot(dx, py - halfH)
      xy[n * 2] = px
      xy[n * 2 + 1] = py
      edge[n] = smooth((signed - 1.1) / 4.8) * (1 - 0.55 * smooth((Math.abs(py - halfH) / halfH - 0.37) / 0.63))
    }
  }

  if (cols >= 29) {
    const left = Math.floor((cols - 29) / 2)
    const top = Math.floor((ROWS - 5) / 2)
    for (let k = 0; k < 6; k++) {
      const bitmap = LETTERS['CANCEL'[k]]
      for (let y = 0; y < 5; y++) {
        for (let x = 0; x < 4; x++) {
          if (bitmap[y][x] === '1') glyph[(left + k * 5 + x) * ROWS + (top + y)] = 1
        }
      }
    }
  }

  return {
    width,
    cols,
    xy,
    edge,
    glyph,
    taper,
    head: new Float32Array(size),
    tail: new Float32Array(size),
    path: [new Float32Array(cols), new Float32Array(cols)],
    strength: new Float32Array(cols)
  }
}

export class MatrixRenderer {
  constructor() {
    this.cache = new Map()
    this.temporary = null
  }

  _grid(w) {
    const width = Math.max(20, Math.round(w))
    if (width === RECORD_WIDTH || width === PROCESS_WIDTH) {
      let grid = this.cache.get(width)
      if (!grid) {
        grid = geometry(width)
        this.cache.set(width, grid)
      }
      return grid
    }
    if (this.temporary?.width !== width) {
      this.temporary = geometry(width)
    }
    return this.temporary
  }

  paint(cr, width, height, model, hover = 0, exit = 0) {
    if (width <= 0 || height <= 0) return 0

    const grid = this._grid(width)
    const { cols, xy, edge, glyph, taper, head, tail, path, strength } = grid
    const path0 = path[0]
    const path1 = path[1]
    const rec = 1 - model.processMix
    const work = model.processMix
    const t = model.time
    const amp = 0.30 + 0.15 * (0.5 + 0.5 * Math.sin(t * TAU / 5.5)) + 2.9 * Math.pow(model.voice, 0.72)
    const carrier = t * TAU * 0.17
    const mid = (ROWS - 1) / 2
    const recStrengthScale = rec * (0.65 + 0.45 * Math.sqrt(model.voice))
    const p0 = model.phase[0]
    const p1 = model.phase[1]
    const p2 = model.phase[2]
    const p3 = model.phase[3]

    for (let col = 0; col < cols; col++) {
      const u = col / (cols - 1)
      const ends = taper[col]
      strength[col] = recStrengthScale * ends
      if (rec > 0) {
        const sample = model.past(1 + u * 13)
        const baseSpread =
          coeff[0] * Math.sin(TAU * spatial[0] * u - p0) +
          coeff[1] * Math.sin(TAU * spatial[1] * u - p1) +
          coeff[2] * Math.sin(TAU * spatial[2] * u - p2) +
          coeff[3] * Math.sin(TAU * spatial[3] * u - p3)
        const phaseU = TAU * 1.55 * u - carrier
        path0[col] = mid - ends * (amp * contour(phaseU) + baseSpread * sample * 0.68) * rec
        path1[col] = mid + ends * (amp * contour(phaseU + 0.12) + baseSpread * sample * 0.86 * 0.68) * rec
      } else {
        path0[col] = mid
        path1[col] = mid
      }
    }

    const beam = (((t * 0.64) % 1.42) - 0.19) * grid.width
    const morph = smooth(hover)
    const invMorph = 1 - morph
    const exitScale = 1 - 0.58 * smooth(exit)
    const workWaveScale = (TAU * 1.25) / grid.width
    let count = 0

    for (let col = 0; col < cols; col++) {
      const colOffset = col * ROWS
      const x = xy[colOffset * 2]
      const colStrength = strength[col]
      const colTaper = taper[col]
      const colPath0 = path0[col]
      const colPath1 = path1[col]

      let colWorkBase = 0
      if (work > 0) {
        const dBeam = (x - beam) * 0.1
        const sWave = Math.sin(workWaveScale * x - carrier)
        colWorkBase = 0.18 + 0.08 * sWave * sWave + Math.exp(-dBeam * dBeam) * 1.35
      }

      for (let row = 0; row < ROWS; row++) {
        const i = colOffset + row
        const mask = edge[i]
        if (mask <= 0.015) continue

        let current = 0
        if (colStrength > 0) {
          const d0 = row - colPath0
          const d1 = row - colPath1
          const upper = clamp(Math.exp(-d0 * d0 * INV_SIGMA_SQ) * colStrength)
          const lower = clamp(Math.exp(-d1 * d1 * INV_SIGMA_SQ) * colStrength)
          current = 1 - (1 - upper) * (1 - lower)
        }

        const nextHead = Math.max(head[i] * HEAD_KEEP, current * 0.75)
        const nextTail = Math.max(tail[i] * TAIL_KEEP, current * 0.84)
        head[i] = nextHead
        tail[i] = nextTail

        const glow = Math.max(current, nextHead, nextTail * 0.33)
        const working = work > 0 ? clamp(colWorkBase * ROW_CENTER[row]) * colTaper : 0
        let power = (glow * rec + working * work) * exitScale
        if (morph > 0) {
          power = power * invMorph + (glyph[i] ? 0.98 : 0.015) * morph
        }

        const val = clamp(power)
        const alpha = (ROW_IDLE_ALPHA[row] + 0.923 * Math.pow(val, 0.78)) * mask
        if (alpha < 0.009) continue

        const y = ROW_Y[row]
        const radius = MATRIX_STEP * (0.24 + 0.20 * Math.pow(val, 0.62))
        const fresh = current / (glow + 0.0001)
        const bright = Math.min(0.97, val * val * 1.15) * (0.34 + 0.66 * clamp(fresh))
        const warning = morph * (glyph[i] ? 0.88 : 0.10)
        const invBright = 1 - bright
        const invWarning = 1 - warning

        const red = (base[0] * invBright + core[0] * bright) * invWarning + amber[0] * warning
        const green = (base[1] * invBright + core[1] * bright) * invWarning + amber[1] * warning
        const blue = (base[2] * invBright + core[2] * bright) * invWarning + amber[2] * warning

        if (val > 0.08) {
          cr.setSourceRGBA(red, green, blue, 0.12 * val * val * mask)
          cr.arc(x, y, radius * 1.7, 0, TAU)
          cr.fill()
        }

        cr.setSourceRGBA(red, green, blue, alpha)
        cr.arc(x, y, radius, 0, TAU)
        cr.fill()
        count++
      }
    }

    return count
  }

  paintSurface(cr, width, height, model, hover = 0, exit = 0) {
    if (width <= 0 || height <= 0) return 0
    const scale = height / MATRIX_HEIGHT
    const designWidth = Math.round(width / scale)
    cr.translate((width - designWidth * scale) / 2, 0)
    cr.scale(scale, scale)
    return this.paint(cr, designWidth, MATRIX_HEIGHT, model, hover, exit)
  }

  reset() {
    for (const grid of this.cache.values()) {
      grid.head.fill(0)
      grid.tail.fill(0)
    }
    if (this.temporary) {
      this.temporary.head.fill(0)
      this.temporary.tail.fill(0)
    }
  }

  clear() {
    this.cache.clear()
    this.temporary = null
  }
}
