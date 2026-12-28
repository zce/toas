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
  for (const theme of HUD_THEMES) {
    if (theme.id === id) return theme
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
const HISTORY = 512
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
const FLOW_SPEED = FLOW_SPACING_PX / WORK_PERIOD
const FLOW_TURN_HZ = FLOW_SPEED * 1.6 / Math.max(1, PROCESS_WIDTH)
const PULSE_SPEED = (PROCESS_WIDTH / 2 + 12) / (1.4 * WORK_PERIOD)
const REDUCED_PATTERN_TIME = 0.3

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

const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, Number.isFinite(x) ? x : 0))
const mix = (a, b, t) => a + (b - a) * t
const follow = (value, target, time, h) => value + (target - value) * (1 - Math.exp(-h / Math.max(1e-3, time)))
const smooth = x => {
  const t = clamp(x)
  return t * t * (3 - 2 * t)
}
const smoothstep = (a, b, x) => smooth((x - a) / (b - a))
const bump = (d, w) => Math.exp(-(d / w) * (d / w))
const passPosition = p => 0.5 - 0.5 * Math.cos(Math.PI * clamp(p))
const triangleWave = phase => {
  const f = phase - Math.floor(phase)
  return 1 - 4 * Math.abs(f - 0.5)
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
  const d = ((x - flowOffset + FLOW_SPACING_PX / 2) % FLOW_SPACING_PX + FLOW_SPACING_PX) % FLOW_SPACING_PX - FLOW_SPACING_PX / 2
  return bump(d, 7)
}

function pulseLight(x, elapsed, width) {
  const halfWidth = width / 2
  const d = Math.abs(x)
  let light = 0
  let age = elapsed % WORK_PERIOD
  while (age * PULSE_SPEED < halfWidth + 12 && age <= elapsed + 1e-4) {
    const radius = age * PULSE_SPEED
    const fade = smoothstep(0, RING_BIRTH, age) * (1 - 0.6 * smoothstep(0.3 * halfWidth, halfWidth, radius))
    light += bump(d - radius, 6) * fade
    age += WORK_PERIOD
  }
  return Math.min(1, light)
}

const FRAME_MATH = Object.freeze({
  clamp,
  mix,
  follow,
  smooth,
  smoothstep,
  bump,
  passPosition,
  triangleWave
})

const FRAME_CONSTANTS = Object.freeze({
  TAU,
  SIM_STEP,
  HISTORY,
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
    db = Math.max(-120, db)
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
    const low = Math.max(this.room + 5, this.peak - 24)
    return clamp((db - low) / Math.max(1, this.peak - low))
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

  tick(voice, live, speed, h) {
    this.envelope = follow(this.envelope, voice.level, this.envelope < voice.level ? 0.022 : RELEASE, h)
    const w = TAU * RESPONSE
    const z = 0.52
    this.amplitudeVelocity += (-w * w * (this.amplitude - this.envelope) - 2 * z * w * this.amplitudeVelocity) * h
    this.amplitude += this.amplitudeVelocity * h

    const go = 0.6 + 1.1 * Math.min(1, this.envelope * 1.6)
    for (let i = 0; i < SPEEDS.length; i++) {
      this.phases[i] = (this.phases[i] + h * TAU * SPEEDS[i] * go * speed) % TAU
    }

    const emphasis = 0.35 + 0.65 * Math.min(2, voice.band / (voice.band + 0.06))
    const amplitude = Math.max(0, this.amplitude) * live
    const offset = this.head * 5
    this.history[offset] = amplitude
    for (let c = 0; c < BASE.length; c++) {
      this.history[offset + 1 + c] = amplitude * BASE[c] * emphasis
    }
    this.head = (this.head + 1) % HISTORY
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
    for (const voice of this.voices) voice.reset()
    for (const trace of this.traces) trace.reset()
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
    if (this.historyCount === 0) return 0
    const target = Number.isFinite(delay) ? Math.max(0, delay) : 0
    const d = Math.min(target / SIM_STEP, this.historyCount - 1)
    const i = Math.floor(d)
    const k = d - i
    const a = (this.historyHead - 1 - i + HISTORY * 2) % HISTORY
    if (k <= 0) return this.history[a]
    const b = (a - 1 + HISTORY) % HISTORY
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
    this.pending += Math.min(dt, 0.25)
    let steps = 0
    while (this.pending >= SIM_STEP && steps < 64) {
      this.pending -= SIM_STEP
      this._step()
      steps++
    }
    if (steps === 64) this.pending = 0
  }

  _step() {
    const h = SIM_STEP
    const recording = this.stage === 'recording'
    let raw = 0
    if (recording) {
      this.level = this.auto.step(this._loudness, h, AUTO_RELEASE, NOISE_FLOOR)
      raw = clamp(this.level)
    } else {
      this.level = 0
    }
    this.voices[0].step(raw, h)
    this.voices[1].step(raw * 0.85, h)
    this.env = clamp(this.voices[0].level)
    this.syllable = clamp(this.voices[0].band)
    this.energy = clamp(Math.max(this.voices[0].energy, this.voices[1].energy))
    this.history[this.historyHead] = clamp(this.voices[0].level * 0.7 + this.voices[0].band * 0.3)
    this.historyHead = (this.historyHead + 1) % HISTORY
    if (this.historyCount < HISTORY) this.historyCount++

    this.live = follow(this.live, recording ? 1 : 0, 0.55, h)
    this.cool = follow(this.cool, this.stage === 'busy' ? 1 : 0, 0.18, h)

    const speed = this.reduced ? 0 : 1
    for (let i = 0; i < this.traces.length; i++) {
      this.traces[i].tick(this.voices[i], this.live, speed, h)
    }

    const working = this.stage === 'busy'
    const flowing = working && this.processingPattern === 'flow'
    this.flowTurn = follow(this.flowTurn, flowing ? 1 : 0, 0.25, h)
    if (working) this.flowOffset += FLOW_SPEED * h * speed

    const energy = this.energy
    const rest = CARRIER_REST + 0.22 * energy
    const turn = rest + (FLOW_TURN_HZ - rest) * this.flowTurn
    this.carrier = (this.carrier + h * TAU * turn * speed) % TAU

    this.elapsed += h
    this.time += h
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

// Row-only constants: y geometry is independent of capsule width.
const ROW_Y = new Float32Array(ROWS)
const ROW_IDLE_ALPHA = new Float32Array(ROWS)
{
  const oy = HUD_DESIGN_HEIGHT / 2 - (ROWS - 1) * HUD_DOT_PITCH / 2
  const halfH = HUD_DESIGN_HEIGHT / 2
  for (let row = 0; row < ROWS; row++) {
    const py = oy + row * HUD_DOT_PITCH
    ROW_Y[row] = py
    ROW_IDLE_ALPHA[row] = 0.077 * (1 - 0.65 * smooth(Math.abs(py - halfH) / halfH))
  }
}

function geometry(width) {
  const cols = Math.max(2, Math.floor(width / HUD_DOT_PITCH))
  const size = cols * ROWS
  const colX = new Float32Array(cols)
  const edge = new Float32Array(size)
  const glyph = new Uint8Array(size)
  const dots = new Array(size)
  const ox = width / 2 - (cols - 1) * HUD_DOT_PITCH / 2
  const halfH = HUD_DESIGN_HEIGHT / 2
  const halfW = Math.max(1, width / 2)

  for (let col = 0; col < cols; col++) {
    const px = ox + col * HUD_DOT_PITCH
    const dx = Math.max(0, Math.abs(px - width / 2) - (width - HUD_DESIGN_HEIGHT) / 2)
    const cx = px - width / 2
    const u = cx / halfW
    colX[col] = px

    for (let row = 0; row < ROWS; row++) {
      const n = col * ROWS + row
      const py = ROW_Y[row]
      const cy = py - halfH
      const signed = halfH - Math.hypot(dx, py - halfH)
      const mask = smooth((signed - 1.1) / 4.8) * (1 - 0.55 * smooth((Math.abs(py - halfH) / halfH - 0.37) / 0.63))
      edge[n] = mask
      dots[n] = {
        x: px,
        y: py,
        cx,
        cy,
        u,
        v: cy / halfH,
        xNorm: px / width,
        row,
        col,
        mask
      }
    }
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

  return {
    width,
    cols,
    colX,
    edge,
    glyph,
    dots,
    head: [new Float32Array(size), new Float32Array(size)],
    tail: [new Float32Array(size), new Float32Array(size)],
    power: new Float32Array(size),
    fresh: new Float32Array(size),
    lastTime: null
  }
}

function transplant(from, to) {
  for (let k = 0; k < 2; k++) {
    to.head[k].fill(0)
    to.tail[k].fill(0)
  }
  to.power.fill(0)
  const across = Math.floor((to.cols - from.cols) / 2)
  for (let col = 0; col < to.cols; col++) {
    const oldCol = col - across
    if (oldCol < 0 || oldCol >= from.cols) continue
    for (let row = 0; row < ROWS; row++) {
      const n = col * ROWS + row
      const old = oldCol * ROWS + row
      for (let k = 0; k < 2; k++) {
        to.head[k][n] = from.head[k][old]
        to.tail[k][n] = from.tail[k][old]
      }
    }
  }
  to.lastTime = from.lastTime
}

export class HudRenderer {
  constructor(themeId = DEFAULT_HUD_THEME) {
    this.cache = new Map()
    this.temporary = null
    this._activeGrid = null
    this._lastTime = null
    this._model = null
    this._palette = {
      base: new Float32Array(3),
      core: new Float32Array(3),
      amber: AMBER,
      amberCore: AMBER_CORE
    }
    this._frame = {
      mode: 'recording',
      stage: 'recording',
      width: RECORD_WIDTH,
      height: HUD_DESIGN_HEIGHT,
      rows: ROWS,
      cols: 0,
      pitch: HUD_DOT_PITCH,
      dots: null,
      colX: null,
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
      palette: this._palette,
      signal: null,
      head: null,
      tail: null,
      fresh: null,
      math: FRAME_MATH,
      constants: FRAME_CONSTANTS,
      historyAt(delay) {
        return this.signal?.historyAt ? this.signal.historyAt(delay) : 0
      },
      flowLight(x) {
        return flowLight(x, this.flowOffset)
      },
      pulseLight(x) {
        return pulseLight(x, this.patternTime, this.width)
      },
      sweepFront() {
        return sweepFront(this.patternTime, this.width)
      },
      sweepHead() {
        return sweepHead(this.patternTime)
      },
      patternLight(pattern, x) {
        if (pattern === 'flow') return flowLight(x, this.flowOffset)
        if (pattern === 'pulse') return pulseLight(x, this.patternTime, this.width)
        if (pattern === 'sweep') return bump(x - sweepFront(this.patternTime, this.width), 7)
        return 0
      },
      patternEnter(pattern) {
        if (pattern === 'flow' || pattern === 'pulse') return smoothstep(0, 0.35, this.patternTime)
        if (pattern === 'sweep') return smoothstep(0, 0.28, this.patternTime)
        return 0
      },
      patternHead(pattern) {
        if (pattern === 'flow' || pattern === 'pulse') return 2.5 * smoothstep(0.05, 0.3, this.patternTime)
        if (pattern === 'sweep') return sweepHead(this.patternTime)
        return 0
      },
      patternGlow(pattern, x) {
        return this.patternLight(pattern, x) * this.patternHead(pattern)
      }
    }
    this.theme = DEFAULT_THEME
    this._themeState = null
    this.setTheme(themeId)
  }

  _resetVisual() {
    for (const grid of [...this.cache.values(), this.temporary]) {
      if (!grid) continue
      for (let k = 0; k < 2; k++) {
        grid.head[k].fill(0)
        grid.tail[k].fill(0)
      }
      grid.power.fill(0)
      grid.lastTime = null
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
      grid = geometry(width)
      this.temporary = grid
    }
    if (activate) {
      if (this._activeGrid && this._activeGrid !== grid) transplant(this._activeGrid, grid)
      this._activeGrid = grid
    }
    return grid
  }

  paint(cr, width, height, model, hover = 0, exit = 0, options = null) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0

    const grid = this._grid(width, true)
    width = grid.width
    const { cols, colX, edge, glyph, dots } = grid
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
    const exitEase = smooth(exitAmount)

    const hb = grid.lastTime != null && time > grid.lastTime ? Math.min(10, time - grid.lastTime) : 0
    grid.lastTime = time
    const dt = this._lastTime != null && time > this._lastTime ? Math.min(0.25, time - this._lastTime) : 0
    this._lastTime = time

    const recordBase = isPrivate ? PRIVATE_RECORD_BASE : RECORD_BASE
    const recordCore = isPrivate ? PRIVATE_RECORD_CORE : RECORD_CORE
    const workBase = isPrivate ? PRIVATE_WORK_BASE : WORK_BASE
    const workCore = isPrivate ? PRIVATE_WORK_CORE : WORK_CORE
    const palette = this._palette
    palette.base[0] = mix(recordBase[0], workBase[0], cool)
    palette.base[1] = mix(recordBase[1], workBase[1], cool)
    palette.base[2] = mix(recordBase[2], workBase[2], cool)
    palette.core[0] = mix(recordCore[0], workCore[0], cool)
    palette.core[1] = mix(recordCore[1], workCore[1], cool)
    palette.core[2] = mix(recordCore[2], workCore[2], cool)

    const pattern = model.processingPattern === 'pulse' || model.processingPattern === 'sweep' ? model.processingPattern : 'flow'
    const mode = recording ? 'recording' : working ? pattern : 'recording'
    const frame = this._frame
    frame.mode = mode
    frame.stage = stage
    frame.width = width
    frame.height = HUD_DESIGN_HEIGHT
    frame.rows = ROWS
    frame.cols = cols
    frame.pitch = pitch
    frame.dots = dots
    frame.colX = colX
    frame.edge = edge
    frame.glyph = glyph
    frame.time = time
    frame.dt = dt
    frame.timeDelta = hb
    frame.elapsed = elapsed
    frame.patternTime = reduced ? REDUCED_PATTERN_TIME : elapsed
    frame.flowOffset = Number.isFinite(model.flowOffset) ? model.flowOffset : -PROCESS_WIDTH / 2 - 4
    frame.reduced = reduced
    frame.live = live
    frame.cool = cool
    frame.env = clamp(model.env ?? (recording ? live : 0))
    frame.energy = clamp(model.energy ?? 0)
    frame.syllable = clamp(model.syllable ?? 0)
    frame.private = isPrivate
    frame.signal = model
    frame.head = grid.head
    frame.tail = grid.tail
    frame.fresh = grid.fresh

    grid.power.fill(0)
    grid.fresh.fill(1)
    this.theme.fillField(mode, frame, this._themeState, grid.power)

    const mid = (ROWS - 1) / 2
    const presence = 0.5 + 0.5 * Math.max(live, cool)
    const full = 0.98
    const gridReveal = recording && !reduced ? Math.min(1, elapsed / 0.3) : 1
    const baseR = palette.base[0]
    const baseG = palette.base[1]
    const baseB = palette.base[2]
    const coreR = palette.core[0]
    const coreG = palette.core[1]
    const coreB = palette.core[2]
    let count = 0

    for (let col = 0; col < cols; col++) {
      const colOffset = col * ROWS
      const x = colX[col]
      const center = x - width / 2
      let localMorph = 0
      let focus = 0
      let cursor = 0
      if (hoverAmount > 0) {
        const pointerDistance = Math.min(1, Math.abs(center - pointerX) / (width * 0.5))
        localMorph = smooth(clamp(hoverAmount * 1.8 - pointerDistance * 0.8))
        focus = Math.exp(-Math.pow((center - pointerX) / 10, 2)) * hoverAmount
        cursor = Math.exp(-Math.pow((center - pointerX) / 4.5, 2)) * hoverAmount
      }

      for (let row = 0; row < ROWS; row++) {
        const n = colOffset + row
        const mask = edge[n]
        if (mask <= 0.015) continue

        let power = clamp(grid.power[n])

        if (exitAmount > 0) {
          if (cancel) {
            power *= 1 - 0.78 * exitEase
          } else {
            // Completion exit: uniform dim + capsule fade/shrink, no bright
            // center-out wipe that competes with the recording.
            power *= 1 - 0.58 * exitEase
          }
        }

        if (localMorph > 0) {
          const glyphPower = glyph[n] ? 0.98 : 0.015
          power = power * (1 - localMorph) + glyphPower * localMorph
          if (press > 0) power = Math.min(1, power + (glyph[n] ? 0.35 : 0.05) * press * localMorph)
          if (!glyph[n]) power = Math.min(1, power + focus * localMorph * 0.04 + cursor * 0.12)
        }
        power = clamp(power)
        grid.power[n] = power

        const floor = ROW_IDLE_ALPHA[row] * presence * gridReveal
        const fresh = clamp(grid.fresh[n])
        const curve = 0.9 * (1.4 - 0.4 * fresh)
        const alpha = (floor + (full - floor) * Math.pow(power, curve)) * mask
        if (alpha < 0.009) continue

        const radiusBase = pitch * (0.24 + 0.18 * Math.pow(power, 0.6))
        const freshScale = power > 0.03 ? mix(1, mix(0.82, 1, fresh), smoothstep(0.03, 0.2, power)) : 1
        const radius = radiusBase * freshScale * (1 + 0.08 * press * localMorph)
        const bright = Math.min(0.97, power * power * 1.15 * (1 + 0.35 * focus + 0.45 * cursor)) * (0.34 + 0.66 * fresh)
        const warning = clamp(localMorph * (glyph[n] ? 0.88 : 0.10) + cursor * 0.22 + (cancel ? 0.32 + 0.5 * exitEase : 0), 0, 0.92)

        let r = mix(baseR, coreR, bright)
        let g = mix(baseG, coreG, bright)
        let b = mix(baseB, coreB, bright)
        if (warning > 0) {
          r = mix(r, mix(AMBER[0], AMBER_CORE[0], bright), warning)
          g = mix(g, mix(AMBER[1], AMBER_CORE[1], bright), warning)
          b = mix(b, mix(AMBER[2], AMBER_CORE[2], bright), warning)
        }

        const haloAlpha = 0.11 * power * power * mask * (1 + 0.5 * focus)
        if (haloAlpha >= 0.002) {
          cr.setSourceRGBA(r, g, b, haloAlpha)
          cr.arc(x, ROW_Y[row], radius * 1.7, 0, TAU)
          cr.fill()
        }

        cr.setSourceRGBA(r, g, b, alpha)
        cr.arc(x, ROW_Y[row], radius, 0, TAU)
        cr.fill()
        count++
      }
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
    this._activeGrid = null
    this._lastTime = null
    this._themeState = this.theme.createState()
  }
}
