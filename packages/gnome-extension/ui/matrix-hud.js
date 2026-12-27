// Dot-matrix voice HUD simulation and Cairo renderer.
// The signal and dot-field model follow Hex's Dot scope: a braided pair of
// oscilloscope traces, automatic voice level, phosphor persistence, and
// stage-specific processing light. The drawing stays in toas's blue/cyan
// dot-matrix capsule, with amber cancel and a violet private palette.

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

function sweepHead(elapsed) {
  return (2.2 + Math.abs(Math.sin(Math.PI * (elapsed / SHIMMER_PASS + 0.5)))) * smoothstep(0, 0.14, elapsed)
}

function sweepFront(elapsed, width) {
  const position = 0.5 - 0.5 * Math.cos(Math.PI * (elapsed / SHIMMER_PASS + 0.5))
  const inset = Math.min(9, width / 4)
  return -width / 2 + inset + (width - 2 * inset) * position
}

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

export class MatrixSignal {
  constructor() {
    this.auto = new AutoLevel()
    this.voices = [new Voice(), new Voice()]
    this.traces = [
      new Trace([0.1, 1.7, 3.3, 4.6]),
      new Trace([2.4, 0.6, 5.1, 1.9])
    ]
    this.reset()
  }

  reset() {
    this.auto.reset()
    for (const voice of this.voices) voice.reset()
    for (const trace of this.traces) trace.reset()
    this.level = 0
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
    this.live = follow(this.live, recording ? 1 : 0, 0.55, h)
    this.cool = follow(this.cool, this.stage === 'busy' ? 1 : 0, 0.18, h)

    const speed = this.reduced ? 0 : 1
    for (let i = 0; i < this.traces.length; i++) {
      this.traces[i].tick(this.voices[i], this.live, speed, h)
    }

    const working = this.stage === 'busy'
    const flowing = working && this.processingPattern === 'flow'
    this.flowTurn = follow(this.flowTurn, flowing ? 1 : 0, 0.25, h)
    if (working) this.flowOffset += FLOW_SPEED * h

    const energy = Math.max(this.voices[0].energy, this.voices[1].energy)
    const rest = CARRIER_REST + 0.22 * energy
    const turn = rest + (FLOW_TURN_HZ - rest) * this.flowTurn
    this.carrier = (this.carrier + h * TAU * turn * speed) % TAU

    this.elapsed += h
    this.time += h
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

// Row-only constants: y geometry is independent of capsule width.
const ROW_Y = new Float32Array(ROWS)
const ROW_IDLE_ALPHA = new Float32Array(ROWS)
{
  const oy = MATRIX_HEIGHT / 2 - (ROWS - 1) * MATRIX_STEP / 2
  const halfH = MATRIX_HEIGHT / 2
  for (let row = 0; row < ROWS; row++) {
    const py = oy + row * MATRIX_STEP
    ROW_Y[row] = py
    ROW_IDLE_ALPHA[row] = 0.077 * (1 - 0.65 * smooth(Math.abs(py - halfH) / halfH))
  }
}

function geometry(width) {
  const cols = Math.max(2, Math.floor(width / MATRIX_STEP))
  const size = cols * ROWS
  const samples = (cols - 1) * SAMPLES_PER_COLUMN + 1
  const colX = new Float32Array(cols)
  const edge = new Float32Array(size)
  const glyph = new Uint8Array(size)
  const ox = width / 2 - (cols - 1) * MATRIX_STEP / 2
  const halfH = MATRIX_HEIGHT / 2

  for (let col = 0; col < cols; col++) {
    const px = ox + col * MATRIX_STEP
    const dx = Math.max(0, Math.abs(px - width / 2) - (width - MATRIX_HEIGHT) / 2)
    colX[col] = px

    for (let row = 0; row < ROWS; row++) {
      const n = col * ROWS + row
      const py = ROW_Y[row]
      const signed = halfH - Math.hypot(dx, py - halfH)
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
    head: [new Float32Array(size), new Float32Array(size)],
    tail: [new Float32Array(size), new Float32Array(size)],
    power: new Float32Array(size),
    ys: [new Float32Array(samples), new Float32Array(samples)],
    sampleBright: [new Float32Array(samples), new Float32Array(samples)],
    segDy: [new Float32Array(samples), new Float32Array(samples)],
    segInv: [new Float32Array(samples), new Float32Array(samples)],
    samples,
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

export class MatrixRenderer {
  constructor() {
    this.cache = new Map()
    this.temporary = null
    this._activeGrid = null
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
    const { cols, colX, edge, glyph, head, tail, ys, sampleBright, segDy, segInv } = grid
    const samples = grid.samples
    const sub = SAMPLES_PER_COLUMN
    const dx = 1 / sub
    const pitch = MATRIX_STEP
    const mid = (ROWS - 1) / 2
    const half = mid - 0.55
    const halfWidth = width / 2
    const stage = model.stage ?? 'recording'
    const recording = stage === 'recording'
    const working = stage === 'busy'
    const reduced = Boolean(model.reduced)
    const e = model.elapsed ?? 0
    const live = clamp(model.live ?? (recording ? 1 : 0))
    const cool = clamp(model.cool ?? (working ? 1 : 0))
    const time = model.time ?? 0
    const hoverAmount = clamp(hover)
    const exitAmount = clamp(exit)
    const pointer = clamp(options?.pointer ?? 0.5)
    const press = clamp(options?.press ?? 0)
    const cancel = Boolean(options?.cancel)
    const isPrivate = Boolean(options?.private)
    const pointerX = (pointer - 0.5) * width
    const exitEase = smooth(exitAmount)

    let helix = 1
    let gridReveal = 1
    let envelope
    if (reduced) {
      envelope = { kind: 'still' }
    } else if (recording) {
      gridReveal = Math.min(1, e / 0.3)
      envelope = {
        kind: 'enter',
        reach: (halfWidth + 12) * passPosition(e / ENTER),
        head: 2.8 * (1 - smoothstep(0.08, ENTER, e)),
        unfold: smoothstep(0, 0.1, e)
      }
    } else if (working) {
      if (model.processingPattern === 'sweep') {
        // The braid settles to a faint flat trace while the beam scans it.
        const iron = 1 - 0.84 * smoothstep(0, 0.28, e)
        helix = iron
        envelope = {
          kind: 'sweep',
          iron,
          front: sweepFront(e, width),
          head: sweepHead(e)
        }
      } else {
        const enter = smoothstep(0, 0.35, e)
        helix = 1 + (WORK_HELIX - 1) * enter
        const flowOffset = model.flowOffset
        const pulse = model.processingPattern === 'pulse'
        envelope = {
          kind: 'work',
          head: 2.5 * smoothstep(0.05, 0.3, e),
          swell: 0.9 * enter,
          light(x) {
            if (!pulse) {
              const d = ((x - flowOffset + FLOW_SPACING_PX / 2) % FLOW_SPACING_PX + FLOW_SPACING_PX) % FLOW_SPACING_PX - FLOW_SPACING_PX / 2
              return bump(d, 7)
            }
            const d = Math.abs(x)
            let light = 0
            let age = e % WORK_PERIOD
            while (age * PULSE_SPEED < halfWidth + 12 && age <= e + 1e-4) {
              const radius = age * PULSE_SPEED
              const fade = smoothstep(0, RING_BIRTH, age) * (1 - 0.6 * smoothstep(0.3 * halfWidth, halfWidth, radius))
              light += bump(d - radius, 6) * fade
              age += WORK_PERIOD
            }
            return Math.min(1, light)
          }
        }
      }
    } else {
      envelope = { kind: 'still' }
    }

    const breath = reduced ? 0.5 : 0.5 + 0.5 * Math.sin(time * TAU / BREATH_PERIOD)
    const rest = (0.55 + 0.35 * breath) * (0.4 + 0.6 * live) * helix
    const traces = model.traces

    for (let s = 0; s < samples; s++) {
      const x = (s / sub - (cols - 1) / 2) * pitch
      if (Math.abs(x) > halfWidth) {
        for (let k = 0; k < 2; k++) {
          ys[k][s] = mid
          sampleBright[k][s] = 0
        }
        continue
      }

      let amplitude
      let brightness
      let swell
      if (envelope.kind === 'still') {
        amplitude = 1
        brightness = 1
        swell = 0
      } else if (envelope.kind === 'enter') {
        const d = Math.abs(x)
        const drawn = envelope.unfold * (1 - smoothstep(Math.max(envelope.reach - 14, 0), Math.max(envelope.reach, 0.001), d))
        amplitude = drawn * (1 - smoothstep(Math.max(envelope.reach - 22, 0), Math.max(envelope.reach - 3, 0.001), d))
        const beam = envelope.head * bump(d - envelope.reach, 6)
        brightness = amplitude + beam
        swell = 1.8 * envelope.unfold * (envelope.head / 2.8) * bump(d - Math.max(envelope.reach - 14, 0), 14)
      } else if (envelope.kind === 'sweep') {
        amplitude = envelope.iron
        brightness = envelope.iron + envelope.head * bump(x - envelope.front, 7)
        swell = 0
      } else {
        const light = envelope.light(x)
        amplitude = 1
        brightness = 1 + envelope.head * light
        swell = envelope.swell * light
      }

      const own = Math.abs(x)
      const xn = (x + halfWidth) / width
      const ends = Math.min(smoothstep(-halfWidth + 3, -halfWidth + 17, x), smoothstep(-halfWidth + 3, -halfWidth + 17, -x))
      const reach = 1 - 0.8 * smoothstep(14, halfWidth, own)
      const delay = (x + halfWidth) / HISTORY_SPEED
      const carrier = Math.sin(TAU * 1.6 * xn - model.carrier)
      const d = Math.min(delay / SIM_STEP, HISTORY - 2)
      const i = Math.floor(d)
      const k = d - i
      const k1 = 1 - k

      for (let traceIndex = 0; traceIndex < 2; traceIndex++) {
        const trace = traces[traceIndex]
        const sign = traceIndex === 0 ? 1 : -1
        const traceY = ys[traceIndex]
        const traceBright = sampleBright[traceIndex]
        const history = trace.history
        const a = (trace.head + 2 * HISTORY - 1 - i) % HISTORY
        const b = (a + HISTORY - 1) % HISTORY
        const ha = a * 5
        const hb = b * 5
        const a0 = history[ha] * k1 + history[hb] * k
        let spread = 0
        for (let c = 0; c < SPATIAL.length; c++) {
          const value = history[ha + 1 + c] * k1 + history[hb + 1 + c] * k
          spread += value * Math.sin(TAU * SPATIAL[c] * xn - trace.phases[c])
        }
        const helixValue = (rest + swell + half * 0.55 * a0 * reach) * carrier
        const y = half * Math.tanh((helixValue + half * 0.7 * spread * reach) / half) * ends * amplitude
        traceY[s] = mid - sign * y
        const spatial = (0.3 + 0.7 * Math.min(1, a0 * 1.8)) * (0.45 + 0.55 * ends)
        traceBright[s] = spatial * amplitude + 0.36 * Math.max(0, brightness - amplitude)
      }
    }

    for (let k = 0; k < 2; k++) {
      const traceY = ys[k]
      const traceBright = sampleBright[k]
      for (let s = 0; s < samples; s++) {
        const slope = (traceY[Math.min(s + 1, samples - 1)] - traceY[Math.max(s - 1, 0)]) * sub / 2
        traceBright[s] *= 1 - 0.55 + 0.55 / Math.sqrt(1 + 0.22 * slope * slope)
      }
      const segmentDy = segDy[k]
      const segmentInv = segInv[k]
      for (let s = 0; s < samples - 1; s++) {
        const dy = traceY[s + 1] - traceY[s]
        segmentDy[s] = dy
        segmentInv[s] = 1 / (dx * dx + dy * dy)
      }
    }

    const now = Number.isFinite(time) ? time : 0
    const hb = grid.lastTime != null && now > grid.lastTime ? Math.min(10, now - grid.lastTime) : 0
    grid.lastTime = now
    const headKeep = Math.exp(-hb / PHOSPHOR_HEAD)
    const tailKeep = Math.exp(-hb / PHOSPHOR)
    const presence = 0.5 + 0.5 * Math.max(live, cool)
    const full = 0.98
    const recordBase = isPrivate ? PRIVATE_RECORD_BASE : RECORD_BASE
    const recordCore = isPrivate ? PRIVATE_RECORD_CORE : RECORD_CORE
    const workBase = isPrivate ? PRIVATE_WORK_BASE : WORK_BASE
    const workCore = isPrivate ? PRIVATE_WORK_CORE : WORK_CORE
    const baseR = mix(recordBase[0], workBase[0], cool)
    const baseG = mix(recordBase[1], workBase[1], cool)
    const baseB = mix(recordBase[2], workBase[2], cool)
    const coreR = mix(recordCore[0], workCore[0], cool)
    const coreG = mix(recordCore[1], workCore[1], cool)
    const coreB = mix(recordCore[2], workCore[2], cool)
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
      const s0 = Math.max(0, col - 3) * sub
      const s1 = Math.min((col + 3) * sub, samples - 1)

      for (let row = 0; row < ROWS; row++) {
        const n = colOffset + row
        const mask = edge[n]
        if (mask <= 0.015) continue

        let lit0 = 0
        let lit1 = 0
        let instantSum = 0
        let lightSum = 0
        for (let k = 0; k < 2; k++) {
          const traceY = ys[k]
          const brightness = sampleBright[k]
          const traceHead = head[k]
          const traceTail = tail[k]
          const segmentDy = segDy[k]
          const segmentInv = segInv[k]
          let best = Infinity
          let nearest = col * sub
          for (let s = s0; s < s1; s++) {
            const ay = traceY[s]
            const dy = segmentDy[s]
            const px = col - s * dx
            const py = row - ay
            let t = (px * dx + py * dy) * segmentInv[s]
            if (t < 0) t = 0
            else if (t > 1) t = 1
            const ex = px - t * dx
            const ey = py - t * dy
            const d2 = ex * ex + ey * ey
            if (d2 < best) {
              best = d2
              nearest = s
            }
          }
          const sourceBright = brightness[nearest]
          const onBeam = Math.exp(-best / 0.25)
          const instant = Math.min(1.2, onBeam + 0.5 * Math.exp(-Math.sqrt(best) / 0.8)) * sourceBright
          const core = onBeam * sourceBright
          traceHead[n] = Math.max(traceHead[n] * headKeep, core)
          traceTail[n] = Math.max(traceTail[n] * tailKeep, core)
          const light = Math.max(instant, traceHead[n], 0.55 * traceTail[n])
          if (k === 0) lit0 = light
          else lit1 = light
          instantSum += instant
          lightSum += light
        }

        let power = clamp(1 - (1 - Math.min(1, lit0)) * (1 - Math.min(1, lit1)))
        const fresh = clamp(instantSum / Math.max(1e-4, lightSum))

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
        const curve = 0.9 * (1.4 - 0.4 * fresh)
        const alpha = (floor + (full - floor) * Math.pow(power, curve)) * mask
        if (alpha < 0.009) continue

        const radiusBase = MATRIX_STEP * (0.24 + 0.18 * Math.pow(power, 0.6))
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
    const scale = height / MATRIX_HEIGHT
    const designWidth = Math.round(width / scale)
    cr.translate((width - designWidth * scale) / 2, 0)
    cr.scale(scale, scale)
    return this.paint(cr, designWidth, MATRIX_HEIGHT, model, hover, exit, options)
  }

  reset() {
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
  }

  clear() {
    this.cache.clear()
    this.temporary = null
    this._activeGrid = null
  }
}
