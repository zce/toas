// Dot voice HUD simulation, shared renderer core, and theme registry.
// The signal and dot-field model follow Hex's Dot scope: automatic voice level,
// phosphor persistence, and stage-specific processing light. Shared drawing
// stays in toas's blue/cyan HUD capsule, with amber cancel and a violet private
// palette; visual themes fill the dot field for each stage.

import braidTheme from './theme-braid.js'
import ribbonTheme from './theme-ribbon.js'
import bloomTheme from './theme-bloom.js'
import reelTheme from './theme-reel.js'

export const RECORD_WIDTH = 164
export const PROCESS_WIDTH = 136
export const HUD_DESIGN_HEIGHT = 40
export const HUD_DOT_PITCH = 3.5
export const HUD_FPS = 30

export const HUD_HEIGHT = 36
export const HUD_RECORD_WIDTH = Math.round(RECORD_WIDTH * HUD_HEIGHT / HUD_DESIGN_HEIGHT)
export const HUD_PROCESS_WIDTH = Math.round(PROCESS_WIDTH * HUD_HEIGHT / HUD_DESIGN_HEIGHT)
export const HUD_EXIT_WIDTH = Math.round(46 * HUD_HEIGHT / HUD_DESIGN_HEIGHT)

export const HUD_THEMES = [braidTheme, ribbonTheme, bloomTheme, reelTheme]
export const DEFAULT_HUD_THEME = 'braid'

const DEFAULT_THEME = HUD_THEMES.find(theme => theme.id === DEFAULT_HUD_THEME) ?? HUD_THEMES[0]

export function getHudTheme(id) {
  for (let i = 0; i < HUD_THEMES.length; i++) {
    if (HUD_THEMES[i].id === id) return HUD_THEMES[i]
  }
  return DEFAULT_THEME
}

export const HUD_TIMING = Object.freeze({
  enterMs: 370,
  processResizeMs: 260,
  completeMs: 400,
  cancelMs: 230,
  quickExitMs: 180,
  errorAutoHideMs: 2400,
  reducedRepaintMs: 120
})

const ROWS = 11
const TAU = Math.PI * 2
const SIM_STEP = 1 / 240
const INV_SIM_STEP = 240
const HISTORY = 512
const HISTORY_MASK = HISTORY - 1
const SAMPLES_PER_COLUMN = 3
const SPEEDS = [0.8, 1.25, 1.85, 2.6]
const BASE = [0.55, 0.42, 0.3, 0.2]
const SPATIAL = [1.4, 2.4, 3.8, 5.6]
const ENTER = 0.42
const PHOSPHOR_HEAD = 0.15
const PHOSPHOR = 0.6
const BREATH_PERIOD = 5.5
const WORK_HELIX = 2.6
const FLOW_SPACING = 0.7
const CARRIER_REST = 0.14
const RING_BIRTH = 0.15
const SHIMMER_PASS = 0.55
// Design-width pixels per second; brightness enters on the left and travels
// right with the braided trace.
const HISTORY_SPEED = 300
const RESPONSE = 6.5
const RELEASE = 0.15
const NOISE_FLOOR = -60
const AUTO_RELEASE = 3.0
const WORK_PERIOD = 2 * SHIMMER_PASS
const FLOW_SPACING_PX = FLOW_SPACING * PROCESS_WIDTH
const HALF_FLOW_SPACING_PX = FLOW_SPACING_PX * 0.5
const FLOW_SPEED = FLOW_SPACING_PX / WORK_PERIOD
const FLOW_TURN_HZ = FLOW_SPEED * 1.6 / Math.max(1, PROCESS_WIDTH)
const PULSE_SPEED = (PROCESS_WIDTH / 2 + 12) / (1.4 * WORK_PERIOD)
const REDUCED_PATTERN_TIME = 0.3
const INV_7_SQ = 1 / 49
const INV_6_SQ = 1 / 36

// Precomputed exact exponential step factors for fixed SIM_STEP = 1/240.
const simAlpha = time => 1 - Math.exp(-SIM_STEP / time)
const ALPHA_ROOM_DOWN = simAlpha(0.3)
const ALPHA_ROOM_UP = simAlpha(6.0)
const ALPHA_PEAK_UP = simAlpha(0.04)
const ALPHA_PEAK_DOWN = simAlpha(AUTO_RELEASE)
const ALPHA_VOICE_UP = simAlpha(0.035)
const ALPHA_VOICE_DOWN = simAlpha(0.095)
const ALPHA_BAND_UP = simAlpha(0.025)
const ALPHA_BAND_DOWN = simAlpha(0.14)
const ALPHA_ENV_UP = simAlpha(0.022)
const ALPHA_ENV_DOWN = simAlpha(RELEASE)
const ALPHA_LIVE = simAlpha(0.55)
const ALPHA_COOL = simAlpha(0.18)
const ALPHA_FLOW_TURN = simAlpha(0.25)

const TRACE_W = TAU * RESPONSE
const TRACE_NEG_W2_H = -TRACE_W * TRACE_W * SIM_STEP
const TRACE_DAMP_H = 2 * 0.52 * TRACE_W * SIM_STEP
const TRACE_PHASE_0 = SIM_STEP * TAU * SPEEDS[0]
const TRACE_PHASE_1 = SIM_STEP * TAU * SPEEDS[1]
const TRACE_PHASE_2 = SIM_STEP * TAU * SPEEDS[2]
const TRACE_PHASE_3 = SIM_STEP * TAU * SPEEDS[3]
const BASE_0 = BASE[0]
const BASE_1 = BASE[1]
const BASE_2 = BASE[2]
const BASE_3 = BASE[3]

const RECORD_BASE = [135 / 255, 192 / 255, 1]
const RECORD_CORE = [229 / 255, 242 / 255, 1]
const WORK_BASE = [112 / 255, 222 / 255, 1]
const WORK_CORE = [228 / 255, 252 / 255, 1]
const PRIVATE_RECORD_BASE = [174 / 255, 148 / 255, 1]
const PRIVATE_RECORD_CORE = [242 / 255, 236 / 255, 1]
const PRIVATE_WORK_BASE = [214 / 255, 154 / 255, 1]
const PRIVATE_WORK_CORE = [250 / 255, 239 / 255, 1]
const AMBER = [216 / 255, 154 / 255, 121 / 255]
const AMBER_CORE = [255 / 255, 214 / 255, 171 / 255]

const clamp = (x, a = 0, b = 1) => {
  if (!Number.isFinite(x)) return a > 0 ? a : b < 0 ? b : 0
  return x < a ? a : x > b ? b : x
}
const clamp01 = x => (x <= 0 ? 0 : x >= 1 ? 1 : x)
const mix = (a, b, t) => a + (b - a) * t
const follow = (value, target, time, h) => value + (target - value) * (1 - Math.exp(-h / Math.max(1e-3, time)))
const smooth = x => {
  const t = clamp(x)
  return t * t * (3 - 2 * t)
}
const smooth01 = x => {
  const t = x <= 0 ? 0 : x >= 1 ? 1 : x
  return t * t * (3 - 2 * t)
}
const smoothstep = (a, b, x) => smooth((x - a) / (b - a))
const bump = (d, w) => {
  const u = d / w
  return Math.exp(-u * u)
}
const passPosition = p => 0.5 - 0.5 * Math.cos(Math.PI * clamp(p))
const triangleWave = phase => {
  const f = phase - Math.floor(phase)
  return 1 - 4 * Math.abs(f - 0.5)
}

// 1024-step LUTs for Math.pow(p, 0.6) and Math.pow(p, 0.9) on [0, 1].
// Exact fallback below 1/1024 keeps peak error < 2e-6 across all inputs.
const POW_LUT_SIZE = 1024
const POW_LUT_MIN = 1 / POW_LUT_SIZE
const POW_06_LUT = new Float32Array(POW_LUT_SIZE + 1)
const POW_09_LUT = new Float32Array(POW_LUT_SIZE + 1)
for (let i = 0; i <= POW_LUT_SIZE; i++) {
  const p = i / POW_LUT_SIZE
  POW_06_LUT[i] = Math.pow(p, 0.6)
  POW_09_LUT[i] = Math.pow(p, 0.9)
}

function fastPow06(p) {
  if (p <= POW_LUT_MIN) return p <= 0 ? 0 : Math.pow(p, 0.6)
  const scaled = p * POW_LUT_SIZE
  const idx = scaled | 0
  if (idx >= POW_LUT_SIZE) return 1
  const frac = scaled - idx
  const a = POW_06_LUT[idx]
  return a + (POW_06_LUT[idx + 1] - a) * frac
}

function fastPow09(p) {
  if (p <= POW_LUT_MIN) return p <= 0 ? 0 : Math.pow(p, 0.9)
  const scaled = p * POW_LUT_SIZE
  const idx = scaled | 0
  if (idx >= POW_LUT_SIZE) return 1
  const frac = scaled - idx
  const a = POW_09_LUT[idx]
  return a + (POW_09_LUT[idx + 1] - a) * frac
}

function sweepHead(elapsed) {
  return (2.2 + Math.abs(Math.sin(Math.PI * (elapsed / SHIMMER_PASS + 0.5)))) * smoothstep(0, 0.14, elapsed)
}

function sweepFront(elapsed, width) {
  const position = 0.5 - 0.5 * Math.cos(Math.PI * (elapsed / SHIMMER_PASS + 0.5))
  const inset = Math.min(9, width / 4)
  return -width / 2 + inset + (width - 2 * inset) * position
}

function flowLight(x, flowOffset) {
  let d = (x - flowOffset + HALF_FLOW_SPACING_PX) % FLOW_SPACING_PX
  if (d < 0) d += FLOW_SPACING_PX
  d -= HALF_FLOW_SPACING_PX
  return Math.exp(-d * d * INV_7_SQ)
}

function pulseLight(x, elapsed, width) {
  const halfWidth = width * 0.5
  const d = Math.abs(x)
  let light = 0
  let age = elapsed % WORK_PERIOD
  const limit = halfWidth + 12
  const maxAge = elapsed + 1e-4
  while (age * PULSE_SPEED < limit && age <= maxAge) {
    const radius = age * PULSE_SPEED
    const fade = smoothstep(0, RING_BIRTH, age) * (1 - 0.6 * smoothstep(0.3 * halfWidth, halfWidth, radius))
    const dr = d - radius
    light += Math.exp(-dr * dr * INV_6_SQ) * fade
    age += WORK_PERIOD
  }
  return light > 1 ? 1 : light
}

const FRAME_MATH = Object.freeze({
  clamp,
  clamp01,
  mix,
  follow,
  smooth,
  smooth01,
  smoothstep,
  bump,
  passPosition,
  triangleWave
})

const FRAME_CONSTANTS = Object.freeze({
  TAU,
  SIM_STEP,
  INV_SIM_STEP,
  HISTORY,
  HISTORY_MASK,
  SAMPLES_PER_COLUMN,
  SPEEDS,
  BASE,
  SPATIAL,
  ENTER,
  PHOSPHOR_HEAD,
  PHOSPHOR,
  BREATH_PERIOD,
  WORK_HELIX,
  FLOW_SPACING,
  CARRIER_REST,
  RING_BIRTH,
  SHIMMER_PASS,
  HISTORY_SPEED,
  RESPONSE,
  RELEASE,
  NOISE_FLOOR,
  AUTO_RELEASE,
  WORK_PERIOD,
  FLOW_SPACING_PX,
  FLOW_SPEED,
  FLOW_TURN_HZ,
  PULSE_SPEED,
  ROWS,
  PROCESS_WIDTH,
  RECORD_WIDTH,
  HUD_DESIGN_HEIGHT,
  HUD_DOT_PITCH
})

// RMS as dBFS; the quiet floor is -120 dB.
export const loudness = rms => 20 * Math.log10(Math.max(0, Number.isFinite(rms) ? rms : 0) + 1e-6)

// Slow auto level: the speaker's recent peak reads as full and the room as
// silent, so quiet microphones and loud ones move the field alike.
export class AutoLevel {
  constructor() {
    this.reset()
  }

  reset() {
    this.peak = -30
    this.room = -55
  }

  step(db, h, release = AUTO_RELEASE, noiseFloor = NOISE_FLOOR) {
    if (db < -120) db = -120
    if (h === SIM_STEP && release === AUTO_RELEASE) {
      const roomAlpha = db < this.room ? ALPHA_ROOM_DOWN : ALPHA_ROOM_UP
      this.room += (db - this.room) * roomAlpha
      const lowest = (this.room > noiseFloor ? this.room : noiseFloor) + 16
      if (db > this.peak) {
        this.peak += (db - this.peak) * ALPHA_PEAK_UP
      } else {
        this.peak += (lowest - this.peak) * ALPHA_PEAK_DOWN
      }
      if (this.peak < lowest) this.peak = lowest
      return this.level(db)
    }

    const roomTime = db < this.room ? 0.3 : 6.0
    this.room = follow(this.room, db, roomTime, h)
    const lowest = Math.max(this.room, noiseFloor) + 16
    if (db > this.peak) {
      this.peak = follow(this.peak, db, 0.04, h)
    } else {
      this.peak = follow(this.peak, lowest, release, h)
    }
    this.peak = Math.max(this.peak, lowest)
    return this.level(db)
  }

  level(db) {
    const a = this.room + 5
    const b = this.peak - 24
    const low = a > b ? a : b
    const span = this.peak - low
    return clamp01((db - low) / (span > 1 ? span : 1))
  }
}

class Voice {
  constructor() {
    this.reset()
  }

  reset() {
    this.level = 0
    this.reservoir = 0
    this.energy = 0
    this.band = 0
  }

  step(raw, h) {
    if (h === SIM_STEP) {
      this.level += (raw - this.level) * (raw > this.level ? ALPHA_VOICE_UP : ALPHA_VOICE_DOWN)
      this.reservoir += (1.75 * this.level * this.level - this.reservoir * (1 / 1.8)) * SIM_STEP
      this.energy = 1 - Math.exp(-this.reservoir * 1.45)
      this.band += (raw - this.band) * (raw > this.band ? ALPHA_BAND_UP : ALPHA_BAND_DOWN)
      return
    }
    const time = raw > this.level ? 0.035 : 0.095
    this.level = follow(this.level, raw, time, h)
    this.reservoir += (1.75 * this.level * this.level - this.reservoir / 1.8) * h
    this.energy = 1 - Math.exp(-this.reservoir * 1.45)
    const bandTime = raw > this.band ? 0.025 : 0.14
    this.band = follow(this.band, raw, bandTime, h)
  }
}

class Trace {
  constructor(phases) {
    this.initialPhases = Float64Array.from(phases)
    this.phases = Float64Array.from(phases)
    this.history = new Float32Array(HISTORY * 5)
    this.head = 0
    this.reset()
  }

  reset() {
    this.envelope = 0
    this.amplitude = 0
    this.amplitudeVelocity = 0
    this.phases.set(this.initialPhases)
    this.history.fill(0)
    this.head = 0
  }

  tick(voice, live, speed) {
    const vLevel = voice.level
    this.envelope += (vLevel - this.envelope) * (this.envelope < vLevel ? ALPHA_ENV_UP : ALPHA_ENV_DOWN)
    this.amplitudeVelocity += TRACE_NEG_W2_H * (this.amplitude - this.envelope) - TRACE_DAMP_H * this.amplitudeVelocity
    this.amplitude += this.amplitudeVelocity * SIM_STEP

    if (speed !== 0) {
      const envScaled = this.envelope * 1.6
      const go = (0.6 + 1.1 * (envScaled > 1 ? 1 : envScaled)) * speed
      const phases = this.phases
      let p0 = phases[0] + TRACE_PHASE_0 * go
      if (p0 >= TAU) p0 %= TAU
      phases[0] = p0
      let p1 = phases[1] + TRACE_PHASE_1 * go
      if (p1 >= TAU) p1 %= TAU
      phases[1] = p1
      let p2 = phases[2] + TRACE_PHASE_2 * go
      if (p2 >= TAU) p2 %= TAU
      phases[2] = p2
      let p3 = phases[3] + TRACE_PHASE_3 * go
      if (p3 >= TAU) p3 %= TAU
      phases[3] = p3
    }

    const vBand = voice.band
    const ratio = vBand / (vBand + 0.06)
    const emphasis = 0.35 + 0.65 * (ratio > 2 ? 2 : ratio)
    const amplitude = (this.amplitude > 0 ? this.amplitude : 0) * live
    const scaled = amplitude * emphasis
    const offset = this.head * 5
    const history = this.history
    history[offset] = amplitude
    history[offset + 1] = scaled * BASE_0
    history[offset + 2] = scaled * BASE_1
    history[offset + 3] = scaled * BASE_2
    history[offset + 4] = scaled * BASE_3
    this.head = (this.head + 1) & HISTORY_MASK
  }
}

// Processing stages are product/host states; Flow, Pulse, and Sweep are
// visual patterns assigned to those stages, never stage names themselves.
export function processingPatternForState(state) {
  switch (state) {
    case 'transcribing': return 'flow'
    case 'refining': return 'pulse'
    case 'outputting':
    case 'copying': return 'sweep'
    default: return null
  }
}

export class HudSignal {
  constructor() {
    this.auto = new AutoLevel()
    this.voices = [new Voice(), new Voice()]
    this.traces = [
      new Trace([0.1, 1.7, 3.3, 4.6]),
      new Trace([2.4, 0.6, 5.1, 1.9])
    ]
    this.history = new Float32Array(HISTORY)
    this.reset()
  }

  reset() {
    this.auto.reset()
    this.voices[0].reset()
    this.voices[1].reset()
    this.traces[0].reset()
    this.traces[1].reset()
    this.history.fill(0)
    this.historyHead = 0
    this.historyCount = 0
    this.level = 0
    this.env = 0
    this.energy = 0
    this.syllable = 0
    this._loudness = loudness(0)
    this.live = 0
    this.cool = 0
    this.carrier = 0
    this.time = 0
    this.elapsed = 0
    this.pending = 0
    this.flowOffset = -PROCESS_WIDTH / 2 - 4
    this.flowTurn = 0
    this.processingPattern = 'flow'
    this.stage = 'recording'
    this.reduced = false
  }

  historyAt(delay) {
    const count = this.historyCount
    if (count === 0) return 0
    const target = delay > 0 ? delay : 0
    const maxIndex = count - 1
    const d = target * INV_SIM_STEP
    const clampedD = d < maxIndex ? d : maxIndex
    const i = clampedD | 0
    const k = clampedD - i
    const a = (this.historyHead - 1 - i) & HISTORY_MASK
    if (k <= 0) return this.history[a]
    const b = (a - 1) & HISTORY_MASK
    return this.history[a] * (1 - k) + this.history[b] * k
  }

  setProcessingPattern(pattern) {
    if (pattern !== 'flow' && pattern !== 'pulse' && pattern !== 'sweep') return
    if (this.processingPattern === pattern) return
    this.processingPattern = pattern
    if (this.stage === 'busy') this.elapsed = 0
  }

  pushRms(rms) {
    this._loudness = loudness(rms)
  }

  advance(dt, mode, reduced = false) {
    if (mode != null) {
      const stage = mode === 'busy' ? 'busy' : mode === 'recording' ? 'recording' : 'idle'
      if (stage !== this.stage) {
        this.stage = stage
        this.elapsed = 0
        if (stage === 'busy') this.flowOffset = -PROCESS_WIDTH / 2 - 4
      }
    }
    this.reduced = Boolean(reduced)
    if (!Number.isFinite(dt) || dt <= 0) return
    this.pending += dt < 0.25 ? dt : 0.25
    let steps = 0
    while (this.pending >= SIM_STEP && steps < 64) {
      this.pending -= SIM_STEP
      this._step()
      steps++
    }
    if (steps === 64) this.pending = 0
  }

  _step() {
    const recording = this.stage === 'recording'
    const working = this.stage === 'busy'
    let raw = 0
    if (recording) {
      this.level = this.auto.step(this._loudness, SIM_STEP, AUTO_RELEASE, NOISE_FLOOR)
      raw = clamp01(this.level)
    } else {
      this.level = 0
    }
    const v0 = this.voices[0]
    const v1 = this.voices[1]
    v0.step(raw, SIM_STEP)
    v1.step(raw * 0.85, SIM_STEP)
    this.env = clamp01(v0.level)
    this.syllable = clamp01(v0.band)
    const maxEnergy = v0.energy > v1.energy ? v0.energy : v1.energy
    this.energy = clamp01(maxEnergy)
    this.history[this.historyHead] = clamp01(v0.level * 0.7 + v0.band * 0.3)
    this.historyHead = (this.historyHead + 1) & HISTORY_MASK
    if (this.historyCount < HISTORY) this.historyCount++

    this.live += ((recording ? 1 : 0) - this.live) * ALPHA_LIVE
    this.cool += ((working ? 1 : 0) - this.cool) * ALPHA_COOL

    const speed = this.reduced ? 0 : 1
    this.traces[0].tick(v0, this.live, speed)
    this.traces[1].tick(v1, this.live, speed)

    const flowing = working && this.processingPattern === 'flow'
    this.flowTurn += ((flowing ? 1 : 0) - this.flowTurn) * ALPHA_FLOW_TURN
    if (working && speed !== 0) this.flowOffset += FLOW_SPEED * SIM_STEP

    if (speed !== 0) {
      const rest = CARRIER_REST + 0.22 * this.energy
      const turn = rest + (FLOW_TURN_HZ - rest) * this.flowTurn
      let carrier = this.carrier + SIM_STEP * TAU * turn
      if (carrier >= TAU) carrier %= TAU
      this.carrier = carrier
    }

    this.elapsed += SIM_STEP
    this.time += SIM_STEP
  }
}

export class HoverIntent {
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
    } else {
      const dx = x - this.x
      const dy = y - this.y
      if (dx * dx + dy * dy >= 9) {
        this.active = true
      }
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

// Row-only constants: y geometry is independent of capsule width.
const ROW_Y = new Float32Array(ROWS)
const ROW_CY = new Float32Array(ROWS)
const ROW_V = new Float32Array(ROWS)
const ROW_DIST = new Float32Array(ROWS)
const ROW_IDLE_ALPHA = new Float32Array(ROWS)
{
  const oy = HUD_DESIGN_HEIGHT / 2 - (ROWS - 1) * HUD_DOT_PITCH / 2
  const halfH = HUD_DESIGN_HEIGHT / 2
  const mid = (ROWS - 1) / 2
  for (let row = 0; row < ROWS; row++) {
    const py = oy + row * HUD_DOT_PITCH
    const cy = py - halfH
    ROW_Y[row] = py
    ROW_CY[row] = cy
    ROW_V[row] = cy / halfH
    ROW_DIST[row] = Math.abs(row - mid)
    ROW_IDLE_ALPHA[row] = 0.077 * (1 - 0.65 * smooth(Math.abs(cy) / halfH))
  }
}

function buildLazyDots(grid) {
  const { width, cols, colX, colCenter, colU, colXNorm, edge } = grid
  const dots = new Array(cols * ROWS)
  for (let col = 0; col < cols; col++) {
    const px = colX[col]
    const cx = colCenter[col]
    const u = colU[col]
    const xNorm = colXNorm[col]
    const base = col * ROWS
    for (let row = 0; row < ROWS; row++) {
      const n = base + row
      dots[n] = {
        x: px,
        y: ROW_Y[row],
        cx,
        cy: ROW_CY[row],
        u,
        v: ROW_V[row],
        xNorm,
        row,
        col,
        mask: edge[n]
      }
    }
  }
  return dots
}

function populateGeometry(grid, width) {
  const cols = Math.max(2, Math.floor(width / HUD_DOT_PITCH))
  const size = cols * ROWS
  if (grid.capacityCols < cols) {
    let capCols = Math.max(64, grid.capacityCols || 64)
    while (capCols < cols) capCols *= 2
    const capSize = capCols * ROWS
    grid.capacityCols = capCols
    grid._colXBuf = new Float32Array(capCols)
    grid._colCenterBuf = new Float32Array(capCols)
    grid._colUBuf = new Float32Array(capCols)
    grid._colXNormBuf = new Float32Array(capCols)
    grid._colRowStartBuf = new Uint8Array(capCols)
    grid._colRowEndBuf = new Uint8Array(capCols)
    grid._edgeBuf = new Float32Array(capSize)
    grid._glyphBuf = new Uint8Array(capSize)
    grid._headBuf = [new Float32Array(capSize), new Float32Array(capSize)]
    grid._tailBuf = [new Float32Array(capSize), new Float32Array(capSize)]
    grid._powerBuf = new Float32Array(capSize)
    grid._freshBuf = new Float32Array(capSize)
  }

  grid.width = width
  grid.cols = cols
  grid.size = size
  grid.colX = grid._colXBuf.subarray(0, cols)
  grid.colCenter = grid._colCenterBuf.subarray(0, cols)
  grid.colU = grid._colUBuf.subarray(0, cols)
  grid.colXNorm = grid._colXNormBuf.subarray(0, cols)
  grid.colRowStart = grid._colRowStartBuf.subarray(0, cols)
  grid.colRowEnd = grid._colRowEndBuf.subarray(0, cols)
  grid.edge = grid._edgeBuf.subarray(0, size)
  grid.glyph = grid._glyphBuf.subarray(0, size)
  grid.head = [grid._headBuf[0].subarray(0, size), grid._headBuf[1].subarray(0, size)]
  grid.tail = [grid._tailBuf[0].subarray(0, size), grid._tailBuf[1].subarray(0, size)]
  grid.power = grid._powerBuf.subarray(0, size)
  grid.fresh = grid._freshBuf.subarray(0, size)
  grid.glyph.fill(0)
  grid.head[0].fill(0)
  grid.head[1].fill(0)
  grid.tail[0].fill(0)
  grid.tail[1].fill(0)
  grid.power.fill(0)
  grid.fresh.fill(1)
  grid.lastTime = null
  grid._dots = null

  const colX = grid.colX
  const colCenter = grid.colCenter
  const colU = grid.colU
  const colXNorm = grid.colXNorm
  const colRowStart = grid.colRowStart
  const colRowEnd = grid.colRowEnd
  const edge = grid.edge
  const glyph = grid.glyph

  const ox = width / 2 - (cols - 1) * HUD_DOT_PITCH / 2
  const halfH = HUD_DESIGN_HEIGHT / 2
  const halfW = Math.max(1, width / 2)
  const capRadius = (width - HUD_DESIGN_HEIGHT) / 2
  const invW = 1 / width

  for (let col = 0; col < cols; col++) {
    const px = ox + col * HUD_DOT_PITCH
    const cx = px - width / 2
    const dx = Math.max(0, Math.abs(cx) - capRadius)
    colX[col] = px
    colCenter[col] = cx
    colU[col] = cx / halfW
    colXNorm[col] = px * invW

    let rowStart = ROWS
    let rowEnd = 0
    const colOffset = col * ROWS
    for (let row = 0; row < ROWS; row++) {
      const n = colOffset + row
      const cy = ROW_CY[row]
      const signed = halfH - Math.hypot(dx, cy)
      const mask = smooth01((signed - 1.1) / 4.8) * (1 - 0.55 * smooth01((Math.abs(cy) / halfH - 0.37) / 0.63))
      edge[n] = mask
      if (mask > 0.015) {
        if (row < rowStart) rowStart = row
        rowEnd = row + 1
      }
    }
    colRowStart[col] = rowStart
    colRowEnd[col] = rowEnd
  }

  if (cols >= 29) {
    const left = Math.floor((cols - 29) / 2)
    const top = Math.floor((ROWS - 5) / 2)
    for (let k = 0; k < 6; k++) {
      const bitmap = LETTERS['CANCEL'[k]]
      for (let y = 0; y < 5; y++) {
        for (let x = 0; x < 4; x++) {
          if (bitmap[y][x] === '1') glyph[(left + k * 5 + x) * ROWS + top + y] = 1
        }
      }
    }
  }

  return grid
}

function createGridShell() {
  return {
    capacityCols: 0,
    width: 0,
    cols: 0,
    size: 0,
    colX: null,
    colCenter: null,
    colU: null,
    colXNorm: null,
    colRowStart: null,
    colRowEnd: null,
    edge: null,
    glyph: null,
    head: null,
    tail: null,
    power: null,
    fresh: null,
    lastTime: null,
    _dots: null,
    _braid: null,
    get dots() {
      if (!this._dots) this._dots = buildLazyDots(this)
      return this._dots
    }
  }
}

function geometry(width) {
  return populateGeometry(createGridShell(), width)
}

function transplant(from, to) {
  to.head[0].fill(0)
  to.head[1].fill(0)
  to.tail[0].fill(0)
  to.tail[1].fill(0)
  to.power.fill(0)
  const across = Math.floor((to.cols - from.cols) / 2)
  const startCol = across > 0 ? across : 0
  const endCol = Math.min(to.cols, from.cols + across)
  if (endCol > startCol) {
    const fromStart = (startCol - across) * ROWS
    const fromEnd = (endCol - across) * ROWS
    const toOffset = startCol * ROWS
    to.head[0].set(from.head[0].subarray(fromStart, fromEnd), toOffset)
    to.head[1].set(from.head[1].subarray(fromStart, fromEnd), toOffset)
    to.tail[0].set(from.tail[0].subarray(fromStart, fromEnd), toOffset)
    to.tail[1].set(from.tail[1].subarray(fromStart, fromEnd), toOffset)
  }
  to.lastTime = from.lastTime
}

const MAX_PULSE_RINGS = 8

export class HudRenderer {
  constructor(themeId = DEFAULT_HUD_THEME) {
    this.cache = new Map()
    this.temporary = null
    this._tempPool = [createGridShell(), createGridShell()]
    this._tempIndex = 0
    this._activeGrid = null
    this._lastTime = null
    this._model = null
    this._palette = {
      base: new Float32Array(3),
      core: new Float32Array(3),
      amber: AMBER,
      amberCore: AMBER_CORE
    }

    // Flat typed output buffers for prepareDots() -> shared by Cairo and RGBA rasterizer.
    this._dotCap = 0
    this._dotCount = 0
    this._dotX = null
    this._dotY = null
    this._dotR = null
    this._dotCr = null
    this._dotCg = null
    this._dotCb = null
    this._dotCa = null
    this._dotHa = null

    // Frame-level precomputed processing pattern state (computed once per frame, not per dot).
    const pulseRadii = new Float32Array(MAX_PULSE_RINGS)
    const pulseFades = new Float32Array(MAX_PULSE_RINGS)
    this._pulseRadii = pulseRadii
    this._pulseFades = pulseFades

    this._frame = {
      mode: 'recording',
      stage: 'recording',
      width: RECORD_WIDTH,
      height: HUD_DESIGN_HEIGHT,
      rows: ROWS,
      cols: 0,
      pitch: HUD_DOT_PITCH,
      grid: null,
      colX: null,
      colCenter: null,
      colU: null,
      colXNorm: null,
      colRowStart: null,
      colRowEnd: null,
      rowY: ROW_Y,
      rowCy: ROW_CY,
      rowDist: ROW_DIST,
      edge: null,
      glyph: null,
      time: 0,
      dt: 0,
      timeDelta: 0,
      elapsed: 0,
      patternTime: 0,
      flowOffset: 0,
      reduced: false,
      live: 0,
      cool: 0,
      env: 0,
      energy: 0,
      syllable: 0,
      private: false,
      hasFresh: false,
      palette: this._palette,
      signal: null,
      head: null,
      tail: null,
      fresh: null,
      math: FRAME_MATH,
      constants: FRAME_CONSTANTS,
      _sweepFront: 0,
      _sweepHead: 0,
      _flowHead: 0,
      _pulseCount: 0,
      _pulseRadii: pulseRadii,
      _pulseFades: pulseFades,
      get dots() {
        return this.grid ? this.grid.dots : null
      },
      historyAt(delay) {
        return this.signal?.historyAt ? this.signal.historyAt(delay) : 0
      },
      flowLight(x) {
        return flowLight(x, this.flowOffset)
      },
      pulseLight(x) {
        const count = this._pulseCount
        if (count === 0) return 0
        const d = x < 0 ? -x : x
        const radii = this._pulseRadii
        const fades = this._pulseFades
        let light = 0
        for (let i = 0; i < count; i++) {
          const dr = d - radii[i]
          light += Math.exp(-dr * dr * INV_6_SQ) * fades[i]
        }
        return light > 1 ? 1 : light
      },
      sweepFront() {
        return this._sweepFront
      },
      sweepHead() {
        return this._sweepHead
      },
      patternLight(pattern, x) {
        if (pattern === 'flow') return flowLight(x, this.flowOffset)
        if (pattern === 'pulse') return this.pulseLight(x)
        if (pattern === 'sweep') {
          const d = x - this._sweepFront
          return Math.exp(-d * d * INV_7_SQ)
        }
        return 0
      },
      patternEnter(pattern) {
        if (pattern === 'flow' || pattern === 'pulse') return smooth01(this.patternTime / 0.35)
        if (pattern === 'sweep') return smooth01(this.patternTime / 0.28)
        return 0
      },
      patternHead(pattern) {
        if (pattern === 'flow' || pattern === 'pulse') return this._flowHead
        if (pattern === 'sweep') return this._sweepHead
        return 0
      },
      patternGlow(pattern, x) {
        if (pattern === 'flow') return flowLight(x, this.flowOffset) * this._flowHead
        if (pattern === 'pulse') return this.pulseLight(x) * this._flowHead
        if (pattern === 'sweep') {
          const d = x - this._sweepFront
          return Math.exp(-d * d * INV_7_SQ) * this._sweepHead
        }
        return 0
      }
    }
    this.theme = DEFAULT_THEME
    this._themeState = null
    this.setTheme(themeId)
  }

  _ensureDotBuffers(size) {
    if (this._dotCap >= size) return
    let cap = Math.max(512, this._dotCap || 512)
    while (cap < size) cap *= 2
    this._dotCap = cap
    this._dotX = new Float32Array(cap)
    this._dotY = new Float32Array(cap)
    this._dotR = new Float32Array(cap)
    this._dotCr = new Float32Array(cap)
    this._dotCg = new Float32Array(cap)
    this._dotCb = new Float32Array(cap)
    this._dotCa = new Float32Array(cap)
    this._dotHa = new Float32Array(cap)
  }

  _resetVisual() {
    for (const grid of this.cache.values()) {
      grid.head[0].fill(0)
      grid.head[1].fill(0)
      grid.tail[0].fill(0)
      grid.tail[1].fill(0)
      grid.power.fill(0)
      grid.lastTime = null
    }
    if (this.temporary) {
      this.temporary.head[0].fill(0)
      this.temporary.head[1].fill(0)
      this.temporary.tail[0].fill(0)
      this.temporary.tail[1].fill(0)
      this.temporary.power.fill(0)
      this.temporary.lastTime = null
    }
    this._activeGrid = null
    this._lastTime = null
  }

  setTheme(themeId) {
    const theme = getHudTheme(themeId)
    this.theme = theme
    this._themeState = theme.createState()
    this._resetVisual()
    return theme
  }

  _grid(w, activate = false) {
    const width = Math.max(20, Math.round(w))
    let grid
    if (width === RECORD_WIDTH || width === PROCESS_WIDTH) {
      grid = this.cache.get(width)
      if (!grid) {
        grid = geometry(width)
        this.cache.set(width, grid)
      }
    } else if (this.temporary?.width === width) {
      grid = this.temporary
    } else {
      // Ping-pong between two pooled shells so activeGrid never aliases target during transplant.
      let slot = this._tempPool[this._tempIndex]
      if (slot === this._activeGrid) {
        this._tempIndex ^= 1
        slot = this._tempPool[this._tempIndex]
      }
      this._tempIndex ^= 1
      grid = populateGeometry(slot, width)
      this.temporary = grid
    }
    if (activate) {
      if (this._activeGrid && this._activeGrid !== grid) transplant(this._activeGrid, grid)
      this._activeGrid = grid
    }
    return grid
  }

  // Computes all visible dots for one frame into flat typed arrays (zero allocation).
  // Both paint() (Cairo/Canvas2D) and the Shell RGBA rasterizer consume these arrays.
  prepareDots(width, height, model, hover = 0, exit = 0, options = null) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      this._dotCount = 0
      return 0
    }

    const grid = this._grid(width, true)
    width = grid.width
    const { cols, size, colX, colCenter, colRowStart, colRowEnd, edge, glyph } = grid
    const pitch = HUD_DOT_PITCH
    const stage = model.stage ?? 'recording'
    const recording = stage === 'recording'
    const working = stage === 'busy'
    const reduced = Boolean(model.reduced)
    const elapsed = Number.isFinite(model.elapsed) ? model.elapsed : 0
    const live = clamp(model.live ?? (recording ? 1 : 0))
    const cool = clamp(model.cool ?? (working ? 1 : 0))
    const time = Number.isFinite(model.time) ? model.time : 0
    const hoverAmount = clamp(hover)
    const exitAmount = clamp(exit)
    const pointer = clamp(options?.pointer ?? 0.5)
    const press = clamp(options?.press ?? 0)
    const cancel = Boolean(options?.cancel)
    const isPrivate = Boolean(options?.private)
    const pointerX = (pointer - 0.5) * width
    const exitEase = smooth01(exitAmount)

    const hb = grid.lastTime != null && time > grid.lastTime ? Math.min(10, time - grid.lastTime) : 0
    grid.lastTime = time
    const dt = this._lastTime != null && time > this._lastTime ? Math.min(0.25, time - this._lastTime) : 0
    this._lastTime = time

    const recordBase = isPrivate ? PRIVATE_RECORD_BASE : RECORD_BASE
    const recordCore = isPrivate ? PRIVATE_RECORD_CORE : RECORD_CORE
    const workBase = isPrivate ? PRIVATE_WORK_BASE : WORK_BASE
    const workCore = isPrivate ? PRIVATE_WORK_CORE : WORK_CORE
    const palette = this._palette
    const baseR = mix(recordBase[0], workBase[0], cool)
    const baseG = mix(recordBase[1], workBase[1], cool)
    const baseB = mix(recordBase[2], workBase[2], cool)
    const coreR = mix(recordCore[0], workCore[0], cool)
    const coreG = mix(recordCore[1], workCore[1], cool)
    const coreB = mix(recordCore[2], workCore[2], cool)
    palette.base[0] = baseR
    palette.base[1] = baseG
    palette.base[2] = baseB
    palette.core[0] = coreR
    palette.core[1] = coreG
    palette.core[2] = coreB

    const pattern = model.processingPattern === 'pulse' || model.processingPattern === 'sweep' ? model.processingPattern : 'flow'
    const mode = recording ? 'recording' : working ? pattern : 'recording'
    const patternTime = reduced ? REDUCED_PATTERN_TIME : elapsed

    const frame = this._frame
    frame.mode = mode
    frame.stage = stage
    frame.width = width
    frame.height = HUD_DESIGN_HEIGHT
    frame.rows = ROWS
    frame.cols = cols
    frame.pitch = pitch
    frame.grid = grid
    frame.colX = colX
    frame.colCenter = colCenter
    frame.colU = grid.colU
    frame.colXNorm = grid.colXNorm
    frame.colRowStart = colRowStart
    frame.colRowEnd = colRowEnd
    frame.edge = edge
    frame.glyph = glyph
    frame.time = time
    frame.dt = dt
    frame.timeDelta = hb
    frame.elapsed = elapsed
    frame.patternTime = patternTime
    frame.flowOffset = Number.isFinite(model.flowOffset) ? model.flowOffset : -PROCESS_WIDTH / 2 - 4
    frame.reduced = reduced
    frame.live = live
    frame.cool = cool
    frame.env = clamp(model.env ?? (recording ? live : 0))
    frame.energy = clamp(model.energy ?? 0)
    frame.syllable = clamp(model.syllable ?? 0)
    frame.private = isPrivate
    frame.hasFresh = false
    frame.signal = model
    frame.head = grid.head
    frame.tail = grid.tail
    frame.fresh = grid.fresh

    // Precompute frame-constant processing pattern scalars once per frame.
    if (working) {
      frame._flowHead = 2.5 * smooth01((patternTime - 0.05) / 0.25)
      if (pattern === 'sweep') {
        frame._sweepFront = sweepFront(patternTime, width)
        frame._sweepHead = sweepHead(patternTime)
        frame._pulseCount = 0
      } else if (pattern === 'pulse') {
        const halfWidth = width * 0.5
        const limit = halfWidth + 12
        const maxAge = patternTime + 1e-4
        const invBirth = 1 / RING_BIRTH
        const invHalfSpan = 1 / (0.7 * halfWidth)
        const radii = this._pulseRadii
        const fades = this._pulseFades
        let age = patternTime % WORK_PERIOD
        let pCount = 0
        while (age * PULSE_SPEED < limit && age <= maxAge && pCount < MAX_PULSE_RINGS) {
          const radius = age * PULSE_SPEED
          radii[pCount] = radius
          fades[pCount] = smooth01(age * invBirth) * (1 - 0.6 * smooth01((radius - 0.3 * halfWidth) * invHalfSpan))
          pCount++
          age += WORK_PERIOD
        }
        frame._pulseCount = pCount
      } else {
        frame._pulseCount = 0
      }
    } else {
      frame._pulseCount = 0
    }

    const powerArr = grid.power
    powerArr.fill(0)
    this.theme.fillField(mode, frame, this._themeState, powerArr)

    this._ensureDotBuffers(size)
    const dotX = this._dotX
    const dotY = this._dotY
    const dotR = this._dotR
    const dotCr = this._dotCr
    const dotCg = this._dotCg
    const dotCb = this._dotCb
    const dotCa = this._dotCa
    const dotHa = this._dotHa

    const presence = 0.5 + 0.5 * (live > cool ? live : cool)
    const gridReveal = recording && !reduced ? Math.min(1, elapsed / 0.3) : 1
    const floorScale = presence * gridReveal
    const full = 0.98
    const hasFresh = frame.hasFresh
    const freshArr = grid.fresh
    const dR = coreR - baseR
    const dG = coreG - baseG
    const dB = coreB - baseB
    const amberR0 = AMBER[0]
    const amberG0 = AMBER[1]
    const amberB0 = AMBER[2]
    const amberDR = AMBER_CORE[0] - amberR0
    const amberDG = AMBER_CORE[1] - amberG0
    const amberDB = AMBER_CORE[2] - amberB0
    const exitScale = exitAmount > 0 ? (cancel ? 1 - 0.78 * exitEase : 1 - 0.58 * exitEase) : 1
    const cancelWarningBase = cancel ? 0.32 + 0.5 * exitEase : 0
    const hasHover = hoverAmount > 0
    const hasExit = exitAmount > 0
    const invHalfW = 2 / width
    const idleRadius = pitch * 0.24
    const radiusGain = pitch * 0.18
    let count = 0

    // Fast steady-state path: no hover, no exit, no cancel, no per-dot phosphor freshness.
    if (!hasHover && !hasExit && !cancel && !hasFresh) {
      for (let col = 0; col < cols; col++) {
        const rowStart = colRowStart[col]
        const rowEnd = colRowEnd[col]
        if (rowStart >= rowEnd) continue
        const colOffset = col * ROWS
        const x = colX[col]
        for (let row = rowStart; row < rowEnd; row++) {
          const n = colOffset + row
          const mask = edge[n]
          let power = powerArr[n]
          if (!(power > 0)) power = 0
          else if (power > 1) power = 1
          powerArr[n] = power

          const floor = ROW_IDLE_ALPHA[row] * floorScale
          if (power === 0) {
            const alpha = floor * mask
            if (alpha < 0.009) continue
            dotX[count] = x
            dotY[count] = ROW_Y[row]
            dotR[count] = idleRadius
            dotCr[count] = baseR
            dotCg[count] = baseG
            dotCb[count] = baseB
            dotCa[count] = alpha
            dotHa[count] = 0
            count++
            continue
          }

          const alpha = (floor + (full - floor) * fastPow09(power)) * mask
          if (alpha < 0.009) continue

          const p2 = power * power
          const bright = p2 * 1.15 < 0.97 ? p2 * 1.15 : 0.97
          const haloAlpha = 0.11 * p2 * mask
          dotX[count] = x
          dotY[count] = ROW_Y[row]
          dotR[count] = idleRadius + radiusGain * fastPow06(power)
          dotCr[count] = baseR + dR * bright
          dotCg[count] = baseG + dG * bright
          dotCb[count] = baseB + dB * bright
          dotCa[count] = alpha
          dotHa[count] = haloAlpha >= 0.002 ? haloAlpha : 0
          count++
        }
      }
      this._dotCount = count
      return count
    }

    // General path (handles Braid phosphor freshness, hover CANCEL morph, press, and exit).
    for (let col = 0; col < cols; col++) {
      const rowStart = colRowStart[col]
      const rowEnd = colRowEnd[col]
      if (rowStart >= rowEnd) continue
      const colOffset = col * ROWS
      const x = colX[col]
      let localMorph = 0
      let focus = 0
      let cursor = 0
      if (hasHover) {
        const dp = colCenter[col] - pointerX
        const adp = dp < 0 ? -dp : dp
        const pointerDistance = adp * invHalfW < 1 ? adp * invHalfW : 1
        localMorph = smooth01(hoverAmount * 1.8 - pointerDistance * 0.8)
        const d2 = dp * dp
        focus = Math.exp(-d2 * 0.01) * hoverAmount
        cursor = Math.exp(-d2 * (1 / 20.25)) * hoverAmount
      }
      const pressMorph = press * localMorph
      const pressRadiusScale = 1 + 0.08 * pressMorph
      const brightHoverBoost = 1 + 0.35 * focus + 0.45 * cursor
      const haloHoverBoost = 1 + 0.5 * focus
      const nonGlyphCursorBoost = focus * localMorph * 0.04 + cursor * 0.12

      for (let row = rowStart; row < rowEnd; row++) {
        const n = colOffset + row
        const mask = edge[n]
        let power = powerArr[n]
        if (!(power > 0)) power = 0
        else if (power > 1) power = 1

        if (hasExit) power *= exitScale

        let isGlyph = 0
        if (localMorph > 0) {
          isGlyph = glyph[n]
          const glyphPower = isGlyph ? 0.98 : 0.015
          power = power * (1 - localMorph) + glyphPower * localMorph
          if (press > 0) {
            power += (isGlyph ? 0.35 : 0.05) * pressMorph
            if (power > 1) power = 1
          }
          if (!isGlyph) {
            power += nonGlyphCursorBoost
            if (power > 1) power = 1
          }
        }
        power = clamp01(power)
        powerArr[n] = power

        const floor = ROW_IDLE_ALPHA[row] * floorScale
        const fresh = hasFresh ? clamp01(freshArr[n]) : 1
        let alpha
        if (power === 0) {
          alpha = floor * mask
        } else if (fresh >= 0.9999) {
          alpha = (floor + (full - floor) * fastPow09(power)) * mask
        } else {
          const curve = 0.9 * (1.4 - 0.4 * fresh)
          alpha = (floor + (full - floor) * Math.pow(power, curve)) * mask
        }
        if (alpha < 0.009) continue

        const radiusBase = power === 0 ? idleRadius : idleRadius + radiusGain * fastPow06(power)
        const freshScale = hasFresh && power > 0.03 && fresh < 0.9999
          ? 1 + ((0.82 + 0.18 * fresh) - 1) * smooth01((power - 0.03) / 0.17)
          : 1
        const radius = radiusBase * freshScale * pressRadiusScale
        const p2 = power * power
        const rawBright = p2 * 1.15 * brightHoverBoost
        const bright = (rawBright < 0.97 ? rawBright : 0.97) * (hasFresh ? (0.34 + 0.66 * fresh) : 1)
        let warning = localMorph * (isGlyph ? 0.88 : 0.10) + cursor * 0.22 + cancelWarningBase
        if (warning > 0.92) warning = 0.92

        let r = baseR + dR * bright
        let g = baseG + dG * bright
        let b = baseB + dB * bright
        if (warning > 0) {
          r += ((amberR0 + amberDR * bright) - r) * warning
          g += ((amberG0 + amberDG * bright) - g) * warning
          b += ((amberB0 + amberDB * bright) - b) * warning
        }

        const haloAlpha = 0.11 * p2 * mask * haloHoverBoost
        dotX[count] = x
        dotY[count] = ROW_Y[row]
        dotR[count] = radius
        dotCr[count] = r
        dotCg[count] = g
        dotCb[count] = b
        dotCa[count] = alpha
        dotHa[count] = haloAlpha >= 0.002 ? haloAlpha : 0
        count++
      }
    }

    this._dotCount = count
    return count
  }

  paint(cr, width, height, model, hover = 0, exit = 0, options = null) {
    const count = this.prepareDots(width, height, model, hover, exit, options)
    if (count === 0) return 0

    const dotX = this._dotX
    const dotY = this._dotY
    const dotR = this._dotR
    const dotCr = this._dotCr
    const dotCg = this._dotCg
    const dotCb = this._dotCb
    const dotCa = this._dotCa
    const dotHa = this._dotHa

    for (let i = 0; i < count; i++) {
      const x = dotX[i]
      const y = dotY[i]
      const radius = dotR[i]
      const r = dotCr[i]
      const g = dotCg[i]
      const b = dotCb[i]
      const haloAlpha = dotHa[i]
      if (haloAlpha > 0) {
        cr.setSourceRGBA(r, g, b, haloAlpha)
        cr.arc(x, y, radius * 1.7, 0, TAU)
        cr.fill()
      }
      cr.setSourceRGBA(r, g, b, dotCa[i])
      cr.arc(x, y, radius, 0, TAU)
      cr.fill()
    }

    return count
  }

  paintSurface(cr, width, height, model, hover = 0, exit = 0, options = null) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0
    const scale = height / HUD_DESIGN_HEIGHT
    const designWidth = Math.round(width / scale)
    cr.translate((width - designWidth * scale) / 2, 0)
    cr.scale(scale, scale)
    return this.paint(cr, designWidth, HUD_DESIGN_HEIGHT, model, hover, exit, options)
  }

  reset() {
    this._resetVisual()
    this._themeState = this.theme.createState()
  }

  clear() {
    this.cache.clear()
    this.temporary = null
    this._tempPool = [createGridShell(), createGridShell()]
    this._tempIndex = 0
    this._activeGrid = null
    this._lastTime = null
    this._dotCap = 0
    this._dotCount = 0
    this._dotX = this._dotY = this._dotR = null
    this._dotCr = this._dotCg = this._dotCb = this._dotCa = this._dotHa = null
    this._themeState = this.theme.createState()
  }
}
