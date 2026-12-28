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

export default reelTheme
