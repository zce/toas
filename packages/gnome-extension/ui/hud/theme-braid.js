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

export default braidTheme
