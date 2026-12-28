// A self-contained, microphone-free preview of the Toas voice overlay.
// The signal, braided oscilloscope traces, processing patterns, and dot renderer
// mirror packages/gnome-extension/ui/hud/engine.js and its theme modules.
(() => {
// BEGIN SYNCED: packages/gnome-extension/ui/hud/engine.js
// --- ui/hud/theme-braid.js ---
// Braid HUD theme: the Version A baseline braided dual-trace oscilloscope.
// Recording keeps the automatic-leveled braid, phosphor persistence, and
// left-to-right brightness travel; processing keeps the V1 Flow, Pulse, and
// Sweep baselines. The shared renderer owns dot painting, palette, CANCEL, and
// exit behavior.

function braidCreateState() {
  const capacity = 256
  return {
    ys: [new Float32Array(capacity), new Float32Array(capacity)],
    sampleBright: [new Float32Array(capacity), new Float32Array(capacity)],
    segDy: [new Float32Array(capacity), new Float32Array(capacity)],
    segInv: [new Float32Array(capacity), new Float32Array(capacity)]
  }
}

function braidEnsureCapacity(state, samples) {
  if (state.ys[0].length >= samples) return
  let capacity = state.ys[0].length * 2
  while (capacity < samples) capacity *= 2
  state.ys = [new Float32Array(capacity), new Float32Array(capacity)]
  state.sampleBright = [new Float32Array(capacity), new Float32Array(capacity)]
  state.segDy = [new Float32Array(capacity), new Float32Array(capacity)]
  state.segInv = [new Float32Array(capacity), new Float32Array(capacity)]
}

function braidFillField(mode, frame, state, field) {
  const constants = frame.constants
  const math = frame.math
  const TAU = constants.TAU
  const SIM_STEP = constants.SIM_STEP
  const HISTORY = constants.HISTORY
  const SAMPLES_PER_COLUMN = constants.SAMPLES_PER_COLUMN
  const HISTORY_SPEED = constants.HISTORY_SPEED
  const PHOSPHOR_HEAD = constants.PHOSPHOR_HEAD
  const PHOSPHOR = constants.PHOSPHOR
  const BREATH_PERIOD = constants.BREATH_PERIOD
  const WORK_HELIX = constants.WORK_HELIX
  const ENTER = constants.ENTER
  const SPATIAL = constants.SPATIAL
  const clamp = math.clamp
  const smooth = math.smooth
  const smoothstep = math.smoothstep
  const bump = math.bump
  const passPosition = math.passPosition

  const cols = frame.cols
  const rows = frame.rows
  const width = frame.width
  const pitch = frame.pitch
  const halfWidth = width / 2
  const samples = (cols - 1) * SAMPLES_PER_COLUMN + 1
  braidEnsureCapacity(state, samples)

  const ys = state.ys
  const sampleBright = state.sampleBright
  const segDy = state.segDy
  const segInv = state.segInv
  const dots = frame.dots
  const head = frame.head
  const tail = frame.tail
  const fresh = frame.fresh
  const model = frame.signal
  const traces = model.traces

  const stage = frame.stage
  const recording = stage === 'recording'
  const working = stage === 'busy'
  const reduced = frame.reduced
  const e = frame.elapsed
  const live = frame.live
  const time = frame.time
  const sub = SAMPLES_PER_COLUMN
  const dx = 1 / sub
  const mid = (rows - 1) / 2
  const half = mid - 0.55

  let helix = 1
  let kind = 0 // 0 still, 1 recording enter, 2 sweep, 3 work
  let enterReach = 0
  let enterHead = 0
  let enterUnfold = 0
  let sweepIron = 0
  let sweepHead = 0
  let sweepFront = 0
  let workHead = 0
  let workSwell = 0

  if (!reduced) {
    if (recording) {
      kind = 1
      enterReach = (halfWidth + 12) * passPosition(e / ENTER)
      enterHead = 2.8 * (1 - smoothstep(0.08, ENTER, e))
      enterUnfold = smoothstep(0, 0.1, e)
    } else if (working) {
      if (mode === 'sweep') {
        sweepIron = 1 - 0.84 * frame.patternEnter('sweep')
        helix = sweepIron
        sweepHead = frame.patternHead('sweep')
        sweepFront = frame.sweepFront()
        kind = 2
      } else {
        const enter = frame.patternEnter(mode)
        helix = 1 + (WORK_HELIX - 1) * enter
        workHead = frame.patternHead(mode)
        workSwell = 0.9 * enter
        kind = 3
      }
    }
  }

  const breath = reduced ? 0.5 : 0.5 + 0.5 * Math.sin(time * TAU / BREATH_PERIOD)
  const rest = (0.55 + 0.35 * breath) * (0.4 + 0.6 * live) * helix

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
    if (kind === 0) {
      amplitude = 1
      brightness = 1
      swell = 0
    } else if (kind === 1) {
      const d = Math.abs(x)
      const drawn = enterUnfold * (1 - smoothstep(Math.max(enterReach - 14, 0), Math.max(enterReach, 0.001), d))
      amplitude = drawn * (1 - smoothstep(Math.max(enterReach - 22, 0), Math.max(enterReach - 3, 0.001), d))
      const beam = enterHead * bump(d - enterReach, 6)
      brightness = amplitude + beam
      swell = 1.8 * enterUnfold * (enterHead / 2.8) * bump(d - Math.max(enterReach - 14, 0), 14)
    } else if (kind === 2) {
      amplitude = sweepIron
      brightness = sweepIron + sweepHead * bump(x - sweepFront, 7)
      swell = 0
    } else {
      const light = frame.patternLight(mode, x)
      amplitude = 1
      brightness = 1 + workHead * light
      swell = workSwell * light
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

  const hb = frame.timeDelta
  const headKeep = Math.exp(-hb / PHOSPHOR_HEAD)
  const tailKeep = Math.exp(-hb / PHOSPHOR)

  for (let n = 0; n < field.length; n++) {
    const dot = dots[n]
    if (dot.mask <= 0.015) {
      field[n] = 0
      continue
    }
    const col = dot.col
    const row = dot.row
    const s0 = Math.max(0, col - 3) * sub
    const s1 = Math.min((col + 3) * sub, samples - 1)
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

    field[n] = clamp(1 - (1 - Math.min(1, lit0)) * (1 - Math.min(1, lit1)))
    if (fresh) fresh[n] = clamp(instantSum / Math.max(1e-4, lightSum))
  }
}

const braidTheme = {
  id: 'braid',
  label: 'Braid',
  description: 'Braided dual-trace oscilloscope with phosphor persistence.',
  createState: braidCreateState,
  fillField: braidFillField
}

// --- ui/hud/theme-ribbon.js ---
// Ribbon HUD theme: two soft flowing ribbon bands with a brighter core,
// trailing glow, and gentle width modulation. Recording follows the live
// voice envelope, syllable, and slow energy; processing keeps V1 Flow, Pulse,
// and Sweep timing primary over a lower-intensity ribbon bed.

function ribbonCreateState() {
  return { phase: 0 }
}

function ribbonFillField(mode, frame, state, field) {
  const clamp = frame.math.clamp
  const dots = frame.dots

  if (mode === 'recording') {
    const env = frame.env
    const energy = frame.energy
    const syllable = frame.syllable
    if (!frame.reduced) state.phase += frame.dt * (0.72 + 0.34 * env + 0.14 * energy)
    const t = state.phase
    const amp = 2.9 + 5.4 * env + 1.8 * energy + 0.9 * syllable
    const band = 1.85 + 3.4 * env + 1.1 * energy + 0.9 * syllable
    const intensity = 0.40 + 0.42 * env + 0.16 * energy + 0.11 * syllable

    for (let i = 0; i < dots.length; i++) {
      const dot = dots[i]
      const x = dot.x
      const cy = dot.cy
      const w1 = Math.sin(x * 0.088 + t * 2) * 0.76 + Math.sin(x * 0.041 - t * 1.2 + 0.4) * 0.34
      const w2 = Math.sin(x * 0.072 - t * 1.55 + 1.9) * 0.64 + Math.sin(x * 0.033 + t * 0.85 + 0.7) * 0.24
      const line1 = w1 * amp
      const line2 = w2 * amp
      const width1 = band * (0.86 + 0.14 * Math.sin(x * 0.055 - t * 1.2 + 0.6))
      const d1 = cy - line1
      const d2 = cy - line2
      const b1 = Math.exp(-Math.pow(d1 / width1, 2))
      const b2 = Math.exp(-Math.pow(d2 / (width1 * 0.8), 2)) * 0.58
      const core = Math.exp(-Math.pow(d1 / (width1 * 0.34), 2)) * 0.20
      const trail = Math.exp(-Math.pow((d1 - width1 * 0.95) / (width1 * 1.55), 2)) * 0.20
      let p = Math.max(b1 + core * 0.55, b2, trail)
      const shimmer = 0.78 + 0.16 * Math.sin(x * 0.18 - t * 3.8 + cy * 0.26) +
        0.06 * Math.sin(x * 0.31 + t * 2.3)
      p = p * clamp(shimmer, 0.55, 1) * intensity
      p += 0.025 + 0.011 * Math.sin(t * 0.8 + x * 0.05)
      field[i] = clamp(p)
    }
    return
  }

  const env = frame.env
  const energy = frame.energy
  if (!frame.reduced) state.phase += frame.dt * (0.72 + 0.22 * env + 0.14 * energy)
  const t = state.phase
  const amp = 4.8
  const band = 2.2

  for (let i = 0; i < dots.length; i++) {
    const dot = dots[i]
    const x = dot.x
    const cy = dot.cy
    const w1 = Math.sin(x * 0.088 + t * 1.6) * 0.70 + Math.sin(x * 0.041 - t * 0.95 + 0.4) * 0.30
    const w2 = Math.sin(x * 0.072 - t * 1.25 + 1.9) * 0.62 + Math.sin(x * 0.033 + t * 0.68 + 0.7) * 0.24
    const d1 = cy - w1 * amp
    const d2 = cy - w2 * amp
    const b1 = Math.exp(-Math.pow(d1 / band, 2))
    const b2 = Math.exp(-Math.pow(d2 / (band * 0.82), 2)) * 0.56
    const core = Math.exp(-Math.pow(d1 / (band * 0.34), 2)) * 0.16
    const trail = Math.exp(-Math.pow((d1 - band * 0.9) / (band * 1.4), 2)) * 0.16
    const breathe = 0.92 + 0.08 * Math.sin(t * 0.9 + x * 0.02)
    const bed = clamp(Math.max(b1 + core * 0.5, b2, trail) * 0.43 * breathe + 0.012)
    const glow = frame.patternGlow(mode, x)
    let p
    if (mode === 'sweep') {
      p = bed * (0.34 + 0.62 * glow) + Math.min(1, glow) * 0.035
    } else {
      p = bed * (0.82 + 0.55 * glow)
    }
    field[i] = clamp(p + 0.012)
  }
}

const ribbonTheme = {
  id: 'ribbon',
  label: 'Ribbon',
  description: 'Soft twin flowing ribbons with a brighter core.',
  createState: ribbonCreateState,
  fillField: ribbonFillField
}

// --- ui/hud/theme-bloom.js ---
// Bloom HUD theme: centered symmetric dot-column energy bars with a
// center-weighted envelope, a short center-out propagation delay, and lively
// waveform modulation across columns. Heights are contrast-shaped and capped
// so continuous speech keeps distinct columns instead of filling the field,
// while a compact center aura and soft core keep the middle anchored.
// Processing keeps V1 Flow, Pulse, and Sweep timing primary over the bed.

function bloomCreateState() {
  return { heights: new Float32Array(64) }
}

function bloomEnsureHeights(state, cols) {
  if (state.heights.length >= cols) return
  let capacity = state.heights.length || 64
  while (capacity < cols) capacity *= 2
  const next = new Float32Array(capacity)
  next.set(state.heights)
  state.heights = next
}

function bloomFillField(mode, frame, state, field) {
  const TAU = frame.constants.TAU
  const clamp = frame.math.clamp
  const smooth = frame.math.smooth
  const dots = frame.dots
  const cols = frame.cols
  const rows = frame.rows
  const mid = (rows - 1) / 2
  bloomEnsureHeights(state, cols)
  const heights = state.heights

  if (mode === 'recording') {
    const env = frame.env
    const energy = frame.energy
    const syllable = frame.syllable
    const t = frame.reduced ? 0 : frame.time
    const breath = 0.5 + 0.5 * Math.sin(t * TAU / 5.4)
    const centerCol = (cols - 1) / 2
    const centerDrive = frame.historyAt(0)

    for (let col = 0; col < cols; col++) {
      const offset = Math.abs(col - centerCol)
      const normalized = offset / (cols * 0.5)
      const delayedRaw = frame.historyAt(offset * 0.032)
      const delayed = Math.min(delayedRaw, centerDrive + 0.22)
      const taper = Math.pow(0.5 + 0.5 * Math.cos(Math.PI * Math.min(1, normalized * 0.95)), 0.85)
      const drive = Math.pow(clamp((delayed - 0.15) * 1.75), 1.15)
      const waveRamp = clamp(normalized * 12)
      const waveform = Math.pow(Math.abs(Math.sin(normalized * 20.0 - t * 4.5 + 0.7)), 0.85)
      const ripple = 1 - 0.55 * waveRamp * (1 - waveform)
      const idleHeight = (0.22 + 0.18 * breath) * Math.exp(-Math.pow(normalized / 0.28, 2))
      const level = clamp(drive * taper * ripple * (0.9 + 0.1 * syllable))
      heights[col] = 4.0 * level + idleHeight
    }

    const auraWidth = 22 + 6 * env + 4 * energy
    const auraHeight = 3.0 + 1.5 * env + 1.0 * energy
    const auraPower = 0.04 + 0.05 * env + 0.03 * energy + 0.01 * breath
    const coreWidth = 4.5 + 1.0 * env + 0.5 * centerDrive
    const coreHeight = 2.2 + 0.7 * env + 0.4 * centerDrive
    const corePower = 0.12 + 0.1 * env + 0.05 * energy + 0.03 * syllable + 0.01 * breath + 0.03 * centerDrive

    for (let i = 0; i < dots.length; i++) {
      const dot = dots[i]
      const rowDist = Math.abs(dot.row - mid)
      const height = heights[dot.col]
      const barEdge = smooth(clamp((height - rowDist - 0.25) / 0.65))
      const verticalTaper = 0.9 + 0.1 * (1 - rowDist / Math.max(1, mid))
      const bar = barEdge * verticalTaper * 0.62
      const aura = Math.exp(-Math.pow(dot.cx / auraWidth, 2) - Math.pow(dot.cy / auraHeight, 2)) * auraPower
      const core = Math.exp(-Math.pow(dot.cx / coreWidth, 2) - Math.pow(dot.cy / coreHeight, 2)) * corePower
      const edgeFade = 0.7 + 0.3 * Math.cos(Math.min(1, Math.abs(dot.u)) * Math.PI * 0.5)
      const baseline = rowDist < 0.5 ? (0.075 + 0.025 * breath) * edgeFade : 0
      const p = Math.max(bar, aura * 0.5, core * 0.75, baseline) + aura * 0.06 + core * 0.08 + 0.012
      field[i] = clamp(p)
    }
    return
  }

  const t = frame.reduced ? 0 : frame.time
  const breath = 0.5 + 0.5 * Math.sin(t * TAU / 5.4)
  const centerCol = (cols - 1) / 2
  for (let col = 0; col < cols; col++) {
    const offset = Math.abs(col - centerCol)
    const normalized = offset / (cols * 0.5)
    const taper = Math.pow(0.5 + 0.5 * Math.cos(Math.PI * Math.min(1, normalized * 0.95)), 0.85)
    const level = clamp((0.1 + 0.3 * taper) * (0.94 + 0.06 * breath))
    heights[col] = 3.0 * level + (0.12 + 0.08 * breath) * Math.exp(-Math.pow(normalized / 0.28, 2))
  }

  for (let i = 0; i < dots.length; i++) {
    const dot = dots[i]
    const rowDist = Math.abs(dot.row - mid)
    const height = heights[dot.col]
    const barEdge = smooth(clamp((height - rowDist - 0.25) / 0.65))
    const verticalTaper = 0.9 + 0.1 * (1 - rowDist / Math.max(1, mid))
    const bar = barEdge * verticalTaper
    const aura = Math.exp(-Math.pow(dot.cx / (24 + 4 * breath), 2) - Math.pow(dot.cy / 5.4, 2)) * (0.035 + 0.015 * breath)
    const core = Math.exp(-Math.pow(dot.cx / (7 + 1.5 * breath), 2) - Math.pow(dot.cy / 3.2, 2)) * 0.05
    const shape = Math.max(bar, aura * 1.8, core * 1.6)
    const bed = clamp(shape * 0.42 + 0.012)
    const glow = frame.patternGlow(mode, dot.cx)
    let p
    if (mode === 'sweep') {
      p = bed * (0.34 + 0.62 * glow) + Math.min(1, glow) * 0.035
    } else {
      p = bed * (0.82 + 0.55 * glow)
    }
    field[i] = clamp(p + 0.012)
  }
}

const bloomTheme = {
  id: 'bloom',
  label: 'Bloom',
  description: 'Symmetric center-out energy columns with a soft glowing core.',
  createState: bloomCreateState,
  fillField: bloomFillField
}

// --- ui/hud/theme-reel.js ---
// Reel HUD theme: history-stable rigid scrolling twin angular strands.
// Each new audio sample is computed once and written at the right leading edge,
// then every historical column shifts rigidly left on a fixed 30 Hz sampling
// clock. Processing keeps V1 Flow, Pulse, and Sweep timing primary over an
// angular twin-line bed.

const REEL_INTERVAL = 1 / 30

function reelCreateState() {
  const capacity = 64
  return {
    accumulator: 0,
    sampleClock: 0,
    phase: 0,
    cols: -1,
    lineA: new Float32Array(capacity),
    lineB: new Float32Array(capacity),
    levels: new Float32Array(capacity)
  }
}

function reelWriteSample(state, index, t, amp, math) {
  const waveA = math.triangleWave(t * 1.55 + 0.1) * 0.58 +
    math.triangleWave(t * 0.86 + 0.31) * 0.30 +
    math.triangleWave(t * 2.55 + 0.12) * 0.12
  const waveB = math.triangleWave(t * 1.32 + 0.46) * 0.56 +
    math.triangleWave(t * 0.98 + 0.67) * 0.30 +
    math.triangleWave(t * 2.15 + 0.22) * 0.14
  state.lineA[index] = 15 * Math.tanh((-2 + waveA * amp) / 15)
  state.lineB[index] = 15 * Math.tanh((2 + waveB * amp) / 15)
}

function reelEnsureState(state, cols, math) {
  if (state.cols === cols) return
  const needed = cols + 1
  if (state.lineA.length < needed) {
    let capacity = state.lineA.length || 64
    while (capacity < needed) capacity *= 2
    state.lineA = new Float32Array(capacity)
    state.lineB = new Float32Array(capacity)
    state.levels = new Float32Array(capacity)
  }
  state.cols = cols
  state.accumulator = 0
  state.sampleClock = 0
  for (let k = 0; k <= cols; k++) {
    const t = (k - cols) * REEL_INTERVAL
    reelWriteSample(state, k, t, 3.2, math)
    state.levels[k] = 0
  }
}

function reelPushSample(state, frame, cols) {
  for (let k = 0; k < cols; k++) {
    state.lineA[k] = state.lineA[k + 1]
    state.lineB[k] = state.lineB[k + 1]
    state.levels[k] = state.levels[k + 1]
  }
  state.sampleClock += REEL_INTERVAL
  const env = frame.env
  const energy = frame.energy
  const syllable = frame.syllable
  const breath = 0.5 + 0.5 * Math.sin(frame.time * frame.constants.TAU / 5.4)
  const amp = 2.6 + 1.2 * breath + 40 * (0.32 * env + 0.68 * energy) + 1.4 * syllable
  reelWriteSample(state, cols, state.sampleClock, amp, frame.math)
  state.levels[cols] = frame.math.clamp(0.35 * env + 0.65 * energy + 0.10 * syllable)
}

function reelSegmentDistance(line, col, cy, pitch) {
  const y0 = line[col]
  const y1 = line[col + 1]
  const vx = pitch
  const vy = y1 - y0
  const py = cy - y0
  const halfPitch = pitch * 0.5
  const t = Math.max(0, Math.min(1, (halfPitch * vx + py * vy) / (vx * vx + vy * vy)))
  const ex = halfPitch - t * vx
  const ey = py - t * vy
  return Math.hypot(ex, ey) / pitch
}

function reelFillField(mode, frame, state, field) {
  const math = frame.math
  const clamp = math.clamp
  const dots = frame.dots
  const cols = frame.cols

  if (mode === 'recording') {
    reelEnsureState(state, cols, math)
    if (!frame.reduced) {
      state.accumulator += frame.dt
      let guard = 0
      while (state.accumulator >= REEL_INTERVAL && guard < 4) {
        state.accumulator -= REEL_INTERVAL
        reelPushSample(state, frame, cols)
        guard++
      }
      if (state.accumulator >= REEL_INTERVAL) state.accumulator = 0
    } else {
      state.accumulator = 0
    }

    const reducedLevel = frame.reduced
      ? clamp(0.35 * frame.env + 0.65 * frame.energy + 0.10 * frame.syllable)
      : 0
    for (let i = 0; i < dots.length; i++) {
      const dot = dots[i]
      const col = dot.col
      const cy = dot.cy
      const dA = reelSegmentDistance(state.lineA, col, cy, frame.pitch)
      const dB = reelSegmentDistance(state.lineB, col, cy, frame.pitch)
      const d = Math.min(dA, dB)
      const level = frame.reduced ? reducedLevel : 0.5 * (state.levels[col] + state.levels[col + 1])
      const width = 0.50 + 0.16 * level
      const intensity = 0.34 + 0.46 * level
      const halo = 0.08 + 0.10 * level
      const core = Math.exp(-(d * d) / (width * width))
      const aura = Math.exp(-(d * d) / (width * width * 3.6))
      field[i] = clamp(core * intensity + aura * halo + 0.022)
    }
    return
  }

  if (!frame.reduced) state.phase += frame.dt
  const t = state.phase
  const halfW = frame.width / 2
  const pitch = frame.pitch
  const amp = 5.2
  const lineWidth = 0.58
  const wave = math.triangleWave
  for (let i = 0; i < dots.length; i++) {
    const dot = dots[i]
    const xn = clamp((dot.cx + halfW) / frame.width)
    const waveA = wave(xn * 1.55 + t * 0.36 + 0.1) * 0.58 +
      wave(xn * 0.86 + t * 0.22 + 0.31) * 0.30 +
      wave(xn * 2.55 + t * 0.50 + 0.12) * 0.12
    const waveB = wave(xn * 1.32 + t * 0.29 + 0.46) * 0.56 +
      wave(xn * 0.98 + t * 0.21 + 0.67) * 0.30 +
      wave(xn * 2.15 + t * 0.42 + 0.22) * 0.14
    const yA = 15 * Math.tanh((-2 + waveA * amp) / 15)
    const yB = 15 * Math.tanh((2 + waveB * amp) / 15)
    const dyA = (dot.cy - yA) / pitch
    const dyB = (dot.cy - yB) / pitch
    const pA = Math.exp(-(dyA * dyA) / (lineWidth * lineWidth))
    const pB = Math.exp(-(dyB * dyB) / (lineWidth * lineWidth))
    const bed = clamp(Math.max(pA, pB) * 0.41 + 0.012)
    const glow = frame.patternGlow(mode, dot.cx)
    let p
    if (mode === 'sweep') {
      p = bed * (0.34 + 0.62 * glow) + Math.min(1, glow) * 0.035
    } else {
      p = bed * (0.82 + 0.55 * glow)
    }
    field[i] = clamp(p + 0.012)
  }
}

const reelTheme = {
  id: 'reel',
  label: 'Reel',
  description: 'Reel-to-reel twin angular strands on a fixed 30 Hz sampling clock.',
  createState: reelCreateState,
  fillField: reelFillField
}

// --- ui/hud/engine.js ---
// Dot voice HUD simulation, shared renderer core, and theme registry.
// The signal and dot-field model follow Hex's Dot scope: automatic voice level,
// phosphor persistence, and stage-specific processing light. Shared drawing
// stays in toas's blue/cyan HUD capsule, with amber cancel and a violet private
// palette; visual themes fill the dot field for each stage.


const RECORD_WIDTH = 164
const PROCESS_WIDTH = 136
const HUD_DESIGN_HEIGHT = 40
const HUD_DOT_PITCH = 3.5
const HUD_FPS = 30

const HUD_HEIGHT = 36
const HUD_RECORD_WIDTH = Math.round(RECORD_WIDTH * HUD_HEIGHT / HUD_DESIGN_HEIGHT)
const HUD_PROCESS_WIDTH = Math.round(PROCESS_WIDTH * HUD_HEIGHT / HUD_DESIGN_HEIGHT)
const HUD_EXIT_WIDTH = Math.round(46 * HUD_HEIGHT / HUD_DESIGN_HEIGHT)

const HUD_THEMES = [braidTheme, ribbonTheme, bloomTheme, reelTheme]
const DEFAULT_HUD_THEME = 'braid'

const DEFAULT_THEME = HUD_THEMES.find(theme => theme.id === DEFAULT_HUD_THEME) ?? HUD_THEMES[0]

function getHudTheme(id) {
  for (const theme of HUD_THEMES) {
    if (theme.id === id) return theme
  }
  return DEFAULT_THEME
}

const HUD_TIMING = Object.freeze({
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
const loudness = rms => 20 * Math.log10(Math.max(0, Number.isFinite(rms) ? rms : 0) + 1e-6)

// Slow auto level: the speaker's recent peak reads as full and the room as
// silent, so quiet microphones and loud ones move the field alike.
class AutoLevel {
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
function processingPatternForState(state) {
  switch (state) {
    case 'transcribing': return 'flow'
    case 'refining': return 'pulse'
    case 'outputting':
    case 'copying': return 'sweep'
    default: return null
  }
}

class HudSignal {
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

class HoverIntent {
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

class HudRenderer {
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
// END SYNCED: packages/gnome-extension/ui/hud/engine.js

  const root = document.querySelector('[data-interactive-demo]')
  if (!root) return
  const $ = selector => root.querySelector(selector)
  const canvas = $('[data-demo-canvas]')
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const pill = $('[data-hud-pill]')
  const output = $('[data-demo-inserted]')
  const editorBody = $('[data-demo-editor-body]')
  const placeholder = $('[data-demo-placeholder]')
  const soundButton = $('[data-demo-sound]')

  // GNOME's native surface is 36px high; its 40px design lattice is scaled
  // uniformly, preserving the original 46x11 dots and pixel CANCEL lettering.
  const DESIGN_HEIGHT = HUD_DESIGN_HEIGHT
  const SCALE = HUD_HEIGHT / DESIGN_HEIGHT
  const EXIT_WIDTH = 46
  const FPS = HUD_FPS
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  let previewScale = 1
  function syncPreviewScale() {
    const value = Number.parseFloat(getComputedStyle(pill).getPropertyValue('--demo-hud-scale'))
    previewScale = Number.isFinite(value) && value > 0 ? value : 1
  }
  const phases = ['entering', 'recording', 'processing', 'exiting', 'inserting', 'complete']
  const durations = { entering: .37, recording: 2.6, processing: 1.2, exiting: .40, inserting: 2.4, complete: 5.6, cancelled: .23 }
  const samples = [
    'Toas is push-to-talk voice input for GNOME and OpenCode.\n\n' +
    'Hold a shortcut or click the composer mic, speak, and release. Your words appear where you are working — a reply, a note, or the start of something new.',
    'Hi Alex, I’ll be about ten minutes late.\n\n' +
    'Please start without me. I’ll catch up when I arrive. 不用等我，待会儿见！',
    'A thought for the weekend: take the early train to the coast and leave the afternoon open.\n\n' +
    'Find a quiet café, walk by the water, and make room for whatever catches our eye.'
  ].map(text => Array.from(text))

  const signal = new HudSignal()
  const renderer = new HudRenderer()
  const cairo = {
    setSourceRGBA(r, g, b, a) {
      ctx.fillStyle = `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${Math.max(0, Math.min(1, a)).toFixed(3)})`
    },
    arc(x, y, r) {
      ctx.beginPath()
      ctx.arc(x, y, r, 0, TAU)
      ctx.fill()
    },
    fill() {},
    scale(x, y) { ctx.scale(x, y) },
    translate(x, y) { ctx.translate(x, y) }
  }

  let stage = 'entering', stageTime = 0, last = 0
  let sampleIndex = 0
  let width = DESIGN_HEIGHT, voiceClock = 0
  let pointer = .5, hover = 0, hoverAim = 0, press = 0, pressAim = 0
  const hoverIntent = new HoverIntent()
  let raf = 0, visible = true, audio = null, soundOn = false, typedCount = -1
  const tones = new Set()

  function stopCues() {
    for (const oscillator of tones) {
      try { oscillator.stop() } catch { /* Already stopped. */ }
    }
    tones.clear()
  }

  function cue(kind) {
    stopCues()
    if (!soundOn || !audio || audio.state !== 'running') return
    const notes = kind === 'start'
      ? [[740, .20, 0, .07], [1110, .21, .048, .055], [1480, .095, .049, .015]]
      : [[590, .11, 0, .085], [790, .058, 0, .025], [440, .15, .02, .035]]
    for (const [frequency, duration, delay, amplitude] of notes) {
      const oscillator = audio.createOscillator()
      const envelope = audio.createGain()
      const at = audio.currentTime + delay
      oscillator.frequency.value = frequency
      envelope.gain.setValueAtTime(.00001, at)
      envelope.gain.linearRampToValueAtTime(amplitude, at + .008)
      envelope.gain.exponentialRampToValueAtTime(.00001, at + duration)
      oscillator.connect(envelope).connect(audio.destination)
      oscillator.onended = () => {
        tones.delete(oscillator)
        oscillator.disconnect()
        envelope.disconnect()
      }
      tones.add(oscillator)
      oscillator.start(at)
      oscillator.stop(at + duration + .012)
    }
  }

  function clearOutput() {
    typedCount = -1
    output.textContent = ''
    editorBody.scrollTop = 0
    placeholder.hidden = false
  }

  function insert(progress) {
    const words = samples[sampleIndex]
    const count = reduced.matches ? words.length : Math.min(words.length, Math.floor(clamp(progress) * words.length))
    if (count === typedCount) return
    typedCount = count
    output.textContent = words.slice(0, count).join('')
    placeholder.hidden = count > 0
    editorBody.scrollTop = editorBody.scrollHeight
  }

  function setStage(next) {
    stage = next
    stageTime = 0
    root.dataset.phase = next
    pill.disabled = next !== 'recording' && next !== 'processing'
    if (next === 'entering') {
      stopCues()
      clearOutput()
      width = DESIGN_HEIGHT
      voiceClock = 0
      signal.reset()
      renderer.reset()
      pointer = .5
      hover = hoverAim = press = pressAim = 0
      hoverIntent.reset()
      pill.classList.remove('is-pressed')
      cue('start')
    } else if (next === 'processing') {
      cue('end')
      signal.setProcessingPattern('flow')
      pressAim = 0
      pill.classList.remove('is-pressed')
    } else if (next === 'exiting') {
      hoverAim = pressAim = 0
      hoverIntent.reset()
      pill.classList.remove('is-pressed')
    } else if (next === 'inserting') {
      clearOutput()
      insert(0)
      pointer = .5
      hover = hoverAim = press = pressAim = 0
      hoverIntent.reset()
      pill.classList.remove('is-pressed')
    } else if (next === 'complete') {
      insert(1)
    } else if (next === 'cancelled') {
      stopCues()
      hoverAim = 0
      pressAim = 0
      hoverIntent.reset()
      pill.classList.remove('is-pressed')
    }
  }

  function cancel() {
    if (stage !== 'recording' && stage !== 'processing') return
    setStage('cancelled')
    schedule()
  }

  function pushSyntheticVoice() {
    const phrase = (voiceClock % 2.35) / 2.35
    const envelope = phrase < .8 ? Math.pow(Math.max(0, Math.sin(Math.PI * phrase / .8)), .55) : .02
    const syllables = .5 * Math.sin(voiceClock * 15) ** 2 + .5 * Math.sin(voiceClock * 23) ** 2
    signal.pushRms(.0008 + .035 * envelope * (.15 + .85 * syllables))
  }

  function advance(dt) {
    const reducedMotion = reduced.matches
    let mode = 'recording'
    if (stage === 'processing' || stage === 'exiting') mode = 'busy'
    else if (stage === 'cancelled') mode = signal.stage === 'busy' ? 'busy' : 'recording'
    else if (stage === 'inserting' || stage === 'complete') mode = 'idle'
    if (stage === 'entering' || stage === 'recording') voiceClock += dt
    if (stage === 'entering' || stage === 'recording') {
      // Sample voice every 100 ms, like the real recorder.
      const before = Math.floor((voiceClock - dt) / .1)
      const after = Math.floor(voiceClock / .1)
      for (let n = before + 1; n <= after; n++) {
        const saved = voiceClock
        voiceClock = n * .1
        pushSyntheticVoice()
        voiceClock = saved
      }
    }
    signal.advance(dt, mode, reducedMotion)
    hover = reducedMotion ? hoverAim : follow(hover, hoverAim, .105, dt)
    press = reducedMotion ? pressAim : follow(press, pressAim, .07, dt)
  }

  function draw() {
    const visibleHud = ['entering', 'recording', 'processing', 'exiting', 'cancelled'].includes(stage)
    const target = stage === 'recording' || stage === 'entering' ? RECORD_WIDTH :
      stage === 'exiting' || stage === 'cancelled' ? EXIT_WIDTH : PROCESS_WIDTH
    if (stage === 'entering') {
      const ease = 1 - Math.pow(1 - clamp(stageTime / durations.entering), 3)
      width = reduced.matches ? RECORD_WIDTH : mix(DESIGN_HEIGHT, RECORD_WIDTH, ease)
    } else if (stage === 'exiting') {
      const p = clamp(stageTime / durations.exiting)
      width = reduced.matches ? EXIT_WIDTH : mix(PROCESS_WIDTH, EXIT_WIDTH, (1 - Math.cos(Math.PI * p)) / 2)
    } else if (stage === 'cancelled') {
      const p = clamp(stageTime / durations.cancelled)
      const fromW = signal.stage === 'busy' ? PROCESS_WIDTH : RECORD_WIDTH
      width = reduced.matches ? EXIT_WIDTH : mix(fromW, EXIT_WIDTH, (1 - Math.cos(Math.PI * p)) / 2)
    } else if (stage === 'processing') {
      const p = clamp(stageTime / .26)
      width = reduced.matches ? PROCESS_WIDTH : mix(RECORD_WIDTH, PROCESS_WIDTH, (1 - Math.cos(Math.PI * p)) / 2)
    } else {
      width = reduced.matches ? target : follow(width, target, .13, 1 / FPS)
    }
    const nativeWidth = Math.max(18, Math.round(width * SCALE))
    const displayWidth = nativeWidth * previewScale
    const displayHeight = HUD_HEIGHT * previewScale
    pill.style.width = displayWidth + 'px'
    pill.style.height = displayHeight + 'px'
    pill.style.opacity = !visibleHud ? '0' : String(
      stage === 'entering' ? (reduced.matches ? 1 : smooth(stageTime / .24)) :
      stage === 'exiting' || stage === 'cancelled'
        ? (reduced.matches ? 0 : Math.pow(1 - clamp(stageTime / durations[stage]), 2)) : 1)
    if (!visibleHud || (reduced.matches && (stage === 'exiting' || stage === 'cancelled'))) return

    // Render at the final on-screen size instead of scaling a lower-resolution
    // canvas with CSS. Supersample on 1x displays for smoother tiny dots.
    const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 2), 3)
    const pw = Math.round(displayWidth * dpr), ph = Math.round(displayHeight * dpr)
    if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph }
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, pw, ph)
    const backing = Math.min(pw / nativeWidth, ph / HUD_HEIGHT)
    ctx.setTransform(backing, 0, 0, backing, (pw - nativeWidth * backing) / 2, (ph - HUD_HEIGHT * backing) / 2)
    const exit = stage === 'exiting' || stage === 'cancelled' ? clamp(stageTime / durations[stage]) : 0
    renderer.paintSurface(cairo, nativeWidth, HUD_HEIGHT, signal, hover, exit, {
      pointer,
      press,
      cancel: stage === 'cancelled'
    })
  }

  function frame(now) {
    raf = 0
    if (!visible || document.hidden) return
    const interval = reduced.matches ? 140 : 1000 / FPS
    if (last && now - last < interval - 2) { raf = requestAnimationFrame(frame); return }
    const dt = last ? Math.min((now - last) / 1000, .24) : .033
    last = now
    stageTime += dt
    advance(dt)

    if (stageTime >= durations[stage]) {
      if (stage === 'complete') {
        sampleIndex = (sampleIndex + 1) % samples.length
      }
      const at = phases.indexOf(stage)
      setStage(at < 0 ? 'entering' : phases[(at + 1) % phases.length])
    }
    if (stage === 'inserting') insert(stageTime / durations.inserting)
    draw()
    raf = requestAnimationFrame(frame)
  }

  function schedule() {
    if (!visible || document.hidden) return
    if (!raf) { last = 0; raf = requestAnimationFrame(frame) }
  }

  function onVisibilityChange() {
    if (document.hidden || !visible) { cancelAnimationFrame(raf); raf = 0; last = 0 }
    else schedule()
  }

  soundButton.addEventListener('click', async () => {
    if (soundOn) {
      soundOn = false
      stopCues()
    } else {
      const Ctor = window.AudioContext || window.webkitAudioContext
      if (Ctor) {
        try {
          audio ??= new Ctor({ latencyHint: 'interactive' })
          if (audio.state === 'suspended') await audio.resume()
          soundOn = audio.state === 'running'
        } catch { soundOn = false }
      }
    }
    soundButton.setAttribute('aria-pressed', String(soundOn))
    const title = soundOn ? 'Mute demo audio' : 'Unmute demo audio'
    soundButton.setAttribute('aria-label', title)
    soundButton.title = title
  })
  function updatePointer(event) {
    const rect = pill.getBoundingClientRect()
    pointer = clamp((event.clientX - rect.left) / Math.max(1, rect.width))
  }
  pill.addEventListener('pointerenter', event => {
    updatePointer(event)
    hoverIntent.reset(event.clientX, event.clientY)
  })
  pill.addEventListener('pointermove', event => {
    if (pill.disabled) return
    updatePointer(event)
    hoverIntent.move(event.clientX, event.clientY)
    if (hoverIntent.active) {
      hoverAim = 1
      schedule()
    }
  })
  pill.addEventListener('pointerdown', event => {
    if (pill.disabled) return
    updatePointer(event)
    pressAim = 1
    pill.classList.add('is-pressed')
    schedule()
  })
  pill.addEventListener('pointerup', () => { pressAim = 0; pill.classList.remove('is-pressed'); schedule() })
  pill.addEventListener('pointercancel', () => { pressAim = 0; pill.classList.remove('is-pressed'); schedule() })
  pill.addEventListener('pointerleave', () => {
    hoverAim = 0
    pressAim = 0
    hoverIntent.reset()
    pill.classList.remove('is-pressed')
    schedule()
  })
  pill.addEventListener('click', () => {
    if (pill.disabled) return
    // Like the real overlay, a stationary click only reveals CANCEL.
    if (!hoverIntent.active) {
      hoverIntent.active = true
      hoverAim = 1
      schedule()
      return
    }
    cancel()
  })
  document.addEventListener('visibilitychange', onVisibilityChange)
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(entries => {
      visible = entries[0].isIntersecting
      onVisibilityChange()
    }, { threshold: .05 }).observe(root)
  }
  reduced.addEventListener?.('change', schedule)
  window.addEventListener('resize', () => { syncPreviewScale(); draw(); schedule() })
  syncPreviewScale()
  setStage('entering')
  draw()
  schedule()
})()
