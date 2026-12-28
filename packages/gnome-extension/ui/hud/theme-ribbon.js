// Ribbon HUD theme: two soft flowing ribbon bands with a brighter core,
// trailing glow, and gentle width modulation. Recording follows the live
// voice envelope, syllable, and slow energy; processing keeps V1 Flow, Pulse,
// and Sweep timing primary over a lower-intensity ribbon bed.

// Precomputed row shimmer trig factors for exact angle-addition:
// sin(phaseX + cy * 0.26) = sin(phaseX)*cos(cy*0.26) + cos(phaseX)*sin(cy*0.26).
const RIBBON_ROWS = 11
const RIBBON_COS_SHIMMER = new Float32Array(RIBBON_ROWS)
const RIBBON_SIN_SHIMMER = new Float32Array(RIBBON_ROWS)
{
  const oy = 40 / 2 - (RIBBON_ROWS - 1) * 3.5 / 2
  for (let r = 0; r < RIBBON_ROWS; r++) {
    const a = (oy + r * 3.5 - 20) * 0.26
    RIBBON_COS_SHIMMER[r] = Math.cos(a)
    RIBBON_SIN_SHIMMER[r] = Math.sin(a)
  }
}

function ribbonCreateState() {
  return { phase: 0 }
}

function ribbonFillField(mode, frame, state, field) {
  const clamp01 = frame.math.clamp01
  const cols = frame.cols
  const rows = frame.rows
  const colX = frame.colX
  const colRowStart = frame.colRowStart
  const colRowEnd = frame.colRowEnd
  const rowCy = frame.rowCy

  if (mode === 'recording') {
    const env = frame.env
    const energy = frame.energy
    const syllable = frame.syllable
    if (!frame.reduced) state.phase += frame.dt * (0.72 + 0.34 * env + 0.14 * energy)
    const t = state.phase
    const amp = 2.9 + 5.4 * env + 1.8 * energy + 0.9 * syllable
    const band = 1.85 + 3.4 * env + 1.1 * energy + 0.9 * syllable
    const intensity = 0.40 + 0.42 * env + 0.16 * energy + 0.11 * syllable

    const t2 = t * 2
    const t12 = -t * 1.2 + 0.4
    const t155 = -t * 1.55 + 1.9
    const t085 = t * 0.85 + 0.7
    const tW = -t * 1.2 + 0.6
    const tShim1 = -t * 3.8
    const tShim2 = t * 2.3
    const tBase = t * 0.8

    for (let col = 0; col < cols; col++) {
      const rowStart = colRowStart[col]
      const rowEnd = colRowEnd[col]
      if (rowStart >= rowEnd) continue

      const x = colX[col]
      const line1 = (Math.sin(x * 0.088 + t2) * 0.76 + Math.sin(x * 0.041 + t12) * 0.34) * amp
      const line2 = (Math.sin(x * 0.072 + t155) * 0.64 + Math.sin(x * 0.033 + t085) * 0.24) * amp
      const width1 = band * (0.86 + 0.14 * Math.sin(x * 0.055 + tW))
      const invW1 = 1 / width1
      const invW2 = invW1 * 1.25
      const invCore = invW1 / 0.34
      const invTrail = invW1 / 1.55
      const trailOff = width1 * 0.95
      const shimPhase = x * 0.18 + tShim1
      const shimSinX = Math.sin(shimPhase) * 0.16
      const shimCosX = Math.cos(shimPhase) * 0.16
      const shimBase = 0.78 + 0.06 * Math.sin(x * 0.31 + tShim2)
      const floorAdd = 0.025 + 0.011 * Math.sin(tBase + x * 0.05)
      const colOffset = col * rows

      for (let row = rowStart; row < rowEnd; row++) {
        const cy = rowCy[row]
        const d1 = cy - line1
        const d2 = cy - line2
        const u1 = d1 * invW1
        const u2 = d2 * invW2
        const uc = d1 * invCore
        const ut = (d1 - trailOff) * invTrail
        const b1 = Math.exp(-u1 * u1)
        const b2 = Math.exp(-u2 * u2) * 0.58
        const core = Math.exp(-uc * uc) * 0.11
        const trail = Math.exp(-ut * ut) * 0.20
        const b1c = b1 + core
        let p = b1c > b2 ? b1c : b2
        if (trail > p) p = trail
        let shimmer = shimBase + shimSinX * RIBBON_COS_SHIMMER[row] + shimCosX * RIBBON_SIN_SHIMMER[row]
        if (shimmer < 0.55) shimmer = 0.55
        else if (shimmer > 1) shimmer = 1
        field[colOffset + row] = clamp01(p * shimmer * intensity + floorAdd)
      }
    }
    return
  }

  const env = frame.env
  const energy = frame.energy
  if (!frame.reduced) state.phase += frame.dt * (0.72 + 0.22 * env + 0.14 * energy)
  const t = state.phase
  const amp = 4.8
  const invB1 = 1 / 2.2
  const invB2 = 1 / (2.2 * 0.82)
  const invCore = 1 / (2.2 * 0.34)
  const invTrail = 1 / (2.2 * 1.4)
  const trailOff = 2.2 * 0.9
  const isSweep = mode === 'sweep'
  const t16 = t * 1.6
  const t095 = -t * 0.95 + 0.4
  const t125 = -t * 1.25 + 1.9
  const t068 = t * 0.68 + 0.7
  const t09 = t * 0.9

  for (let col = 0; col < cols; col++) {
    const rowStart = colRowStart[col]
    const rowEnd = colRowEnd[col]
    if (rowStart >= rowEnd) continue

    const x = colX[col]
    const line1 = (Math.sin(x * 0.088 + t16) * 0.70 + Math.sin(x * 0.041 + t095) * 0.30) * amp
    const line2 = (Math.sin(x * 0.072 + t125) * 0.62 + Math.sin(x * 0.033 + t068) * 0.24) * amp
    const bedScale = 0.43 * (0.92 + 0.08 * Math.sin(t09 + x * 0.02))
    const glow = frame.patternGlow(mode, x)
    const mul = isSweep ? 0.34 + 0.62 * glow : 0.82 + 0.55 * glow
    const add = isSweep ? (glow < 1 ? glow : 1) * 0.035 + 0.012 : 0.012
    const colOffset = col * rows

    for (let row = rowStart; row < rowEnd; row++) {
      const cy = rowCy[row]
      const d1 = cy - line1
      const d2 = cy - line2
      const u1 = d1 * invB1
      const u2 = d2 * invB2
      const uc = d1 * invCore
      const ut = (d1 - trailOff) * invTrail
      const b1 = Math.exp(-u1 * u1)
      const b2 = Math.exp(-u2 * u2) * 0.56
      const core = Math.exp(-uc * uc) * 0.08
      const trail = Math.exp(-ut * ut) * 0.16
      const b1c = b1 + core
      let peak = b1c > b2 ? b1c : b2
      if (trail > peak) peak = trail
      const bed = clamp01(peak * bedScale + 0.012)
      field[colOffset + row] = clamp01(bed * mul + add)
    }
  }
}

const ribbonTheme = {
  id: 'ribbon',
  label: 'Ribbon',
  description: 'Soft twin flowing ribbons with a brighter core.',
  createState: ribbonCreateState,
  fillField: ribbonFillField
}

export default ribbonTheme
