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

export default ribbonTheme
