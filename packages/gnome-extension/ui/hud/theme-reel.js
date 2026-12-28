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

function reelWriteSample(state, index, t, amp, wave) {
  const waveA = wave(t * 1.55 + 0.1) * 0.58 +
    wave(t * 0.86 + 0.31) * 0.30 +
    wave(t * 2.55 + 0.12) * 0.12
  const waveB = wave(t * 1.32 + 0.46) * 0.56 +
    wave(t * 0.98 + 0.67) * 0.30 +
    wave(t * 2.15 + 0.22) * 0.14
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
  const wave = math.triangleWave
  for (let k = 0; k <= cols; k++) {
    const t = (k - cols) * REEL_INTERVAL
    reelWriteSample(state, k, t, 3.2, wave)
    state.levels[k] = 0
  }
}

function reelPushSample(state, frame, cols) {
  state.lineA.copyWithin(0, 1, cols + 1)
  state.lineB.copyWithin(0, 1, cols + 1)
  state.levels.copyWithin(0, 1, cols + 1)
  state.sampleClock += REEL_INTERVAL
  const env = frame.env
  const energy = frame.energy
  const syllable = frame.syllable
  const breath = 0.5 + 0.5 * Math.sin(frame.time * frame.constants.TAU / 5.4)
  const amp = 2.6 + 1.2 * breath + 40 * (0.32 * env + 0.68 * energy) + 1.4 * syllable
  reelWriteSample(state, cols, state.sampleClock, amp, frame.math.triangleWave)
  state.levels[cols] = frame.math.clamp01(0.35 * env + 0.65 * energy + 0.10 * syllable)
}

function reelFillField(mode, frame, state, field) {
  const math = frame.math
  const clamp01 = math.clamp01
  const cols = frame.cols
  const rows = frame.rows
  const colCenter = frame.colCenter
  const colRowStart = frame.colRowStart
  const colRowEnd = frame.colRowEnd
  const rowCy = frame.rowCy
  const pitch = frame.pitch
  const invPitch2 = 1 / (pitch * pitch)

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

    const reduced = frame.reduced
    const reducedLevel = reduced
      ? clamp01(0.35 * frame.env + 0.65 * frame.energy + 0.10 * frame.syllable)
      : 0
    const lineA = state.lineA
    const lineB = state.lineB
    const levels = state.levels
    const halfPitch = pitch * 0.5
    const halfPitch2 = halfPitch * pitch
    const pitch2 = pitch * pitch

    for (let col = 0; col < cols; col++) {
      const rowStart = colRowStart[col]
      const rowEnd = colRowEnd[col]
      if (rowStart >= rowEnd) continue

      const y0A = lineA[col]
      const vyA = lineA[col + 1] - y0A
      const invLenA = 1 / (pitch2 + vyA * vyA)

      const y0B = lineB[col]
      const vyB = lineB[col + 1] - y0B
      const invLenB = 1 / (pitch2 + vyB * vyB)

      const level = reduced ? reducedLevel : 0.5 * (levels[col] + levels[col + 1])
      const width = 0.50 + 0.16 * level
      const invW2 = 1 / (width * width)
      const invAuraW2 = invW2 * (1 / 3.6)
      const intensity = 0.34 + 0.46 * level
      const halo = 0.08 + 0.10 * level
      const colOffset = col * rows

      for (let row = rowStart; row < rowEnd; row++) {
        const cy = rowCy[row]

        const pyA = cy - y0A
        let tA = (halfPitch2 + pyA * vyA) * invLenA
        if (tA < 0) tA = 0; else if (tA > 1) tA = 1
        const exA = halfPitch - tA * pitch
        const eyA = pyA - tA * vyA
        const d2A = exA * exA + eyA * eyA

        const pyB = cy - y0B
        let tB = (halfPitch2 + pyB * vyB) * invLenB
        if (tB < 0) tB = 0; else if (tB > 1) tB = 1
        const exB = halfPitch - tB * pitch
        const eyB = pyB - tB * vyB
        const d2B = exB * exB + eyB * eyB

        const d2 = (d2A < d2B ? d2A : d2B) * invPitch2
        const core = Math.exp(-d2 * invW2)
        const aura = Math.exp(-d2 * invAuraW2)
        field[colOffset + row] = clamp01(core * intensity + aura * halo + 0.022)
      }
    }
    return
  }

  if (!frame.reduced) state.phase += frame.dt
  const t = state.phase
  const halfW = frame.width * 0.5
  const invW = 1 / frame.width
  const amp = 5.2
  const invLineW2 = 1 / (pitch * pitch * 0.58 * 0.58)
  const wave = math.triangleWave
  const isSweep = mode === 'sweep'
  const tA1 = t * 0.36 + 0.1
  const tA2 = t * 0.22 + 0.31
  const tA3 = t * 0.50 + 0.12
  const tB1 = t * 0.29 + 0.46
  const tB2 = t * 0.21 + 0.67
  const tB3 = t * 0.42 + 0.22

  for (let col = 0; col < cols; col++) {
    const rowStart = colRowStart[col]
    const rowEnd = colRowEnd[col]
    if (rowStart >= rowEnd) continue

    const cx = colCenter[col]
    const xn = clamp01((cx + halfW) * invW)
    const waveA = wave(xn * 1.55 + tA1) * 0.58 +
      wave(xn * 0.86 + tA2) * 0.30 +
      wave(xn * 2.55 + tA3) * 0.12
    const waveB = wave(xn * 1.32 + tB1) * 0.56 +
      wave(xn * 0.98 + tB2) * 0.30 +
      wave(xn * 2.15 + tB3) * 0.14
    const yA = 15 * Math.tanh((-2 + waveA * amp) / 15)
    const yB = 15 * Math.tanh((2 + waveB * amp) / 15)
    const glow = frame.patternGlow(mode, cx)
    const mul = isSweep ? 0.34 + 0.62 * glow : 0.82 + 0.55 * glow
    const add = isSweep ? (glow < 1 ? glow : 1) * 0.035 + 0.012 : 0.012
    const colOffset = col * rows

    for (let row = rowStart; row < rowEnd; row++) {
      const cy = rowCy[row]
      const dyA = cy - yA
      const dyB = cy - yB
      const d2 = dyA * dyA < dyB * dyB ? dyA * dyA : dyB * dyB
      const bed = clamp01(Math.exp(-d2 * invLineW2) * 0.41 + 0.012)
      field[colOffset + row] = clamp01(bed * mul + add)
    }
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
