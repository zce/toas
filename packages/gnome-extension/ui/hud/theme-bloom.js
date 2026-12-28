// Bloom HUD theme: centered symmetric dot-column energy bars with a
// center-weighted envelope, a short center-out propagation delay, and lively
// waveform modulation across columns. Heights are contrast-shaped and capped
// so continuous speech keeps distinct columns instead of filling the field,
// while a compact center aura and soft core keep the middle anchored.
// Processing keeps V1 Flow, Pulse, and Sweep timing primary over the bed.

const BLOOM_ROWS = 11
const BLOOM_VERTICAL_TAPER = new Float32Array(BLOOM_ROWS)
{
  const mid = (BLOOM_ROWS - 1) / 2
  for (let r = 0; r < BLOOM_ROWS; r++) {
    BLOOM_VERTICAL_TAPER[r] = 0.9 + 0.1 * (1 - Math.abs(r - mid) / Math.max(1, mid))
  }
}

function bloomCreateState() {
  return {
    cols: -1,
    heights: new Float32Array(64),
    taper: new Float32Array(64),
    idleGauss: new Float32Array(64),
    waveRamp: new Float32Array(64),
    norm20: new Float32Array(64),
    rowAuraY: new Float32Array(BLOOM_ROWS),
    rowCoreY: new Float32Array(BLOOM_ROWS)
  }
}

function bloomEnsureCols(state, cols) {
  if (state.cols === cols) return
  if (state.heights.length < cols) {
    let capacity = state.heights.length || 64
    while (capacity < cols) capacity *= 2
    state.heights = new Float32Array(capacity)
    state.taper = new Float32Array(capacity)
    state.idleGauss = new Float32Array(capacity)
    state.waveRamp = new Float32Array(capacity)
    state.norm20 = new Float32Array(capacity)
  }
  state.cols = cols
  const centerCol = (cols - 1) * 0.5
  const invHalfCols = 2 / cols
  for (let col = 0; col < cols; col++) {
    const offset = Math.abs(col - centerCol)
    const normalized = offset * invHalfCols
    const cArg = normalized * 0.95
    state.taper[col] = Math.pow(0.5 + 0.5 * Math.cos(Math.PI * (cArg < 1 ? cArg : 1)), 0.85)
    const u = normalized / 0.28
    state.idleGauss[col] = Math.exp(-u * u)
    const wr = normalized * 12
    state.waveRamp[col] = wr < 1 ? wr : 1
    state.norm20[col] = normalized * 20.0 + 0.7
  }
}

function bloomFillField(mode, frame, state, field) {
  const TAU = frame.constants.TAU
  const clamp01 = frame.math.clamp01
  const smooth01 = frame.math.smooth01
  const cols = frame.cols
  const rows = frame.rows
  const colCenter = frame.colCenter
  const colU = frame.colU
  const colRowStart = frame.colRowStart
  const colRowEnd = frame.colRowEnd
  const rowCy = frame.rowCy
  const rowDistArr = frame.rowDist

  bloomEnsureCols(state, cols)
  const heights = state.heights
  const taperArr = state.taper
  const idleGaussArr = state.idleGauss
  const rowAuraY = state.rowAuraY
  const rowCoreY = state.rowCoreY
  const inv065 = 1 / 0.65

  if (mode === 'recording') {
    const env = frame.env
    const energy = frame.energy
    const syllable = frame.syllable
    const t = frame.reduced ? 0 : frame.time
    const breath = 0.5 + 0.5 * Math.sin(t * TAU / 5.4)
    const centerCol = (cols - 1) * 0.5
    const centerDrive = frame.historyAt(0)
    const idleScale = 0.22 + 0.18 * breath
    const sylScale = 0.9 + 0.1 * syllable
    const tWave = -t * 4.5
    const waveRampArr = state.waveRamp
    const norm20Arr = state.norm20

    for (let col = 0; col < cols; col++) {
      const offset = Math.abs(col - centerCol)
      const delayedRaw = frame.historyAt(offset * 0.032)
      const delayed = delayedRaw < centerDrive + 0.22 ? delayedRaw : centerDrive + 0.22
      const driveIn = clamp01((delayed - 0.15) * 1.75)
      const drive = driveIn > 0 ? Math.pow(driveIn, 1.15) : 0
      const waveform = Math.pow(Math.abs(Math.sin(norm20Arr[col] + tWave)), 0.85)
      const ripple = 1 - 0.55 * waveRampArr[col] * (1 - waveform)
      const level = clamp01(drive * taperArr[col] * ripple * sylScale)
      heights[col] = 4.0 * level + idleScale * idleGaussArr[col]
    }

    const invAuraW = 1 / (22 + 6 * env + 4 * energy)
    const invAuraH = 1 / (3.0 + 1.5 * env + 1.0 * energy)
    const auraPower = 0.04 + 0.05 * env + 0.03 * energy + 0.01 * breath
    const invCoreW = 1 / (4.5 + 1.0 * env + 0.5 * centerDrive)
    const invCoreH = 1 / (2.2 + 0.7 * env + 0.4 * centerDrive)
    const corePower = 0.12 + 0.1 * env + 0.05 * energy + 0.03 * syllable + 0.01 * breath + 0.03 * centerDrive
    const baselineScale = 0.075 + 0.025 * breath

    // Factorize 2D Gaussians: exp(-(cx/w)^2 - (cy/h)^2) = expX(col) * expY(row).
    for (let r = 0; r < rows; r++) {
      const cy = rowCy[r]
      const uyA = cy * invAuraH
      const uyC = cy * invCoreH
      rowAuraY[r] = Math.exp(-uyA * uyA) * auraPower
      rowCoreY[r] = Math.exp(-uyC * uyC) * corePower
    }

    for (let col = 0; col < cols; col++) {
      const rowStart = colRowStart[col]
      const rowEnd = colRowEnd[col]
      if (rowStart >= rowEnd) continue

      const cx = colCenter[col]
      const uxA = cx * invAuraW
      const uxC = cx * invCoreW
      const auraX = Math.exp(-uxA * uxA)
      const coreX = Math.exp(-uxC * uxC)
      const height = heights[col]
      const au = Math.abs(colU[col])
      const baselineMid = baselineScale * (0.7 + 0.3 * Math.cos((au < 1 ? au : 1) * (Math.PI * 0.5)))
      const colOffset = col * rows

      for (let row = rowStart; row < rowEnd; row++) {
        const rowDist = rowDistArr[row]
        const barEdge = smooth01((height - rowDist - 0.25) * inv065)
        const bar = barEdge * BLOOM_VERTICAL_TAPER[row] * 0.62
        const aura = auraX * rowAuraY[row]
        const core = coreX * rowCoreY[row]
        let p = bar
        const a5 = aura * 0.5
        if (a5 > p) p = a5
        const c75 = core * 0.75
        if (c75 > p) p = c75
        if (rowDist < 0.5 && baselineMid > p) p = baselineMid
        field[colOffset + row] = clamp01(p + aura * 0.06 + core * 0.08 + 0.012)
      }
    }
    return
  }

  const t = frame.reduced ? 0 : frame.time
  const breath = 0.5 + 0.5 * Math.sin(t * TAU / 5.4)
  const breathScale = 0.94 + 0.06 * breath
  const idleScale = 0.12 + 0.08 * breath
  for (let col = 0; col < cols; col++) {
    const level = clamp01((0.1 + 0.3 * taperArr[col]) * breathScale)
    heights[col] = 3.0 * level + idleScale * idleGaussArr[col]
  }

  const invAuraW = 1 / (24 + 4 * breath)
  const invAuraH = 1 / 5.4
  const auraPower = 0.035 + 0.015 * breath
  const invCoreW = 1 / (7 + 1.5 * breath)
  const invCoreH = 1 / 3.2
  const isSweep = mode === 'sweep'

  for (let r = 0; r < rows; r++) {
    const cy = rowCy[r]
    const uyA = cy * invAuraH
    const uyC = cy * invCoreH
    rowAuraY[r] = Math.exp(-uyA * uyA) * auraPower * 1.8
    rowCoreY[r] = Math.exp(-uyC * uyC) * 0.08
  }

  for (let col = 0; col < cols; col++) {
    const rowStart = colRowStart[col]
    const rowEnd = colRowEnd[col]
    if (rowStart >= rowEnd) continue

    const cx = colCenter[col]
    const uxA = cx * invAuraW
    const uxC = cx * invCoreW
    const auraX = Math.exp(-uxA * uxA)
    const coreX = Math.exp(-uxC * uxC)
    const height = heights[col]
    const glow = frame.patternGlow(mode, cx)
    const mul = isSweep ? 0.34 + 0.62 * glow : 0.82 + 0.55 * glow
    const add = isSweep ? (glow < 1 ? glow : 1) * 0.035 + 0.012 : 0.012
    const colOffset = col * rows

    for (let row = rowStart; row < rowEnd; row++) {
      const barEdge = smooth01((height - rowDistArr[row] - 0.25) * inv065)
      let shape = barEdge * BLOOM_VERTICAL_TAPER[row]
      const aura = auraX * rowAuraY[row]
      if (aura > shape) shape = aura
      const core = coreX * rowCoreY[row]
      if (core > shape) shape = core
      const bed = clamp01(shape * 0.42 + 0.012)
      field[colOffset + row] = clamp01(bed * mul + add)
    }
  }
}

const bloomTheme = {
  id: 'bloom',
  label: 'Bloom',
  description: 'Symmetric center-out energy columns with a soft glowing core.',
  createState: bloomCreateState,
  fillField: bloomFillField
}

export default bloomTheme
