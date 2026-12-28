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

export default bloomTheme
