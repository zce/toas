// Braid HUD theme: the Version A baseline braided dual-trace oscilloscope.
// Recording keeps the automatic-leveled braid, phosphor persistence, and
// left-to-right brightness travel; processing keeps the V1 Flow, Pulse, and
// Sweep baselines. The shared renderer owns dot painting, palette, CANCEL, and
// exit behavior.

// Precomputed LUTs for onBeam = exp(-4*d2) and instant = min(1.2, onBeam + 0.5*exp(-1.25*sqrt(d2))).
// Exact math for d2 < 0.0625 keeps peak LUT error < 2e-5 while eliminating ~1,800 Math.exp/sqrt calls/frame.
const BRAID_LUT_LO_N = 512
const BRAID_LUT_LO_SCALE = 128 // d2 in [0, 4]
const BRAID_BEAM_LO = new Float32Array(BRAID_LUT_LO_N + 1)
const BRAID_INST_LO = new Float32Array(BRAID_LUT_LO_N + 1)
for (let i = 0; i <= BRAID_LUT_LO_N; i++) {
  const d2 = i / BRAID_LUT_LO_SCALE
  const ob = Math.exp(-d2 * 4)
  BRAID_BEAM_LO[i] = ob
  BRAID_INST_LO[i] = Math.min(1.2, ob + 0.5 * Math.exp(-Math.sqrt(d2) * 1.25))
}
const BRAID_LUT_HI_N = 480
const BRAID_LUT_HI_SCALE = 8 // d2 in [4, 64]
const BRAID_INST_HI = new Float32Array(BRAID_LUT_HI_N + 1)
for (let i = 0; i <= BRAID_LUT_HI_N; i++) {
  const d2 = 4 + i / BRAID_LUT_HI_SCALE
  BRAID_INST_HI[i] = 0.5 * Math.exp(-Math.sqrt(d2) * 1.25)
}

function braidCreateState() {
  const capacity = 256
  const colCap = 64
  return {
    ys: [new Float32Array(capacity), new Float32Array(capacity)],
    sampleBright: [new Float32Array(capacity), new Float32Array(capacity)],
    segDy: [new Float32Array(capacity), new Float32Array(capacity)],
    segInv: [new Float32Array(capacity), new Float32Array(capacity)],
    bandMin: [new Float32Array(colCap), new Float32Array(colCap)],
    bandMax: [new Float32Array(colCap), new Float32Array(colCap)],
    colBest0: new Float64Array(11),
    colNear0: new Int32Array(11),
    colBest1: new Float64Array(11),
    colNear1: new Int32Array(11)
  }
}

function braidEnsureCapacity(state, samples, cols) {
  if (state.ys[0].length < samples) {
    let capacity = state.ys[0].length * 2
    while (capacity < samples) capacity *= 2
    state.ys = [new Float32Array(capacity), new Float32Array(capacity)]
    state.sampleBright = [new Float32Array(capacity), new Float32Array(capacity)]
    state.segDy = [new Float32Array(capacity), new Float32Array(capacity)]
    state.segInv = [new Float32Array(capacity), new Float32Array(capacity)]
  }
  if (state.bandMin[0].length < cols) {
    let colCap = state.bandMin[0].length * 2
    while (colCap < cols) colCap *= 2
    state.bandMin = [new Float32Array(colCap), new Float32Array(colCap)]
    state.bandMax = [new Float32Array(colCap), new Float32Array(colCap)]
  }
}

function braidFillTrigRecurrence(sinOut, cosOut, samples, angle0, angleStep) {
  let s = Math.sin(angle0)
  let c = Math.cos(angle0)
  const sd = Math.sin(angleStep)
  const cd = Math.cos(angleStep)
  for (let i = 0; i < samples; i++) {
    sinOut[i] = s
    cosOut[i] = c
    const ns = s * cd + c * sd
    const nc = c * cd - s * sd
    s = ns
    c = nc
  }
}

// Per-width static lookup tables for sample positions, spatial harmonics,
// carrier trig bases, envelope falloffs, and history ring offsets.
// Reuses existing typed-array buffers across temporary transition widths and
// populates all trig tables via exact Float64 phasor recurrence (10 trig calls
// instead of ~1,360 per width change).
function braidGridCache(grid, frame) {
  const existing = grid._braid
  const cols = frame.cols
  const width = frame.width
  const constants = frame.constants
  const sub = constants.SAMPLES_PER_COLUMN
  const samples = (cols - 1) * sub + 1

  if (existing && existing.width === width && existing.cols === cols) {
    return existing
  }

  let cache = existing
  if (!cache || cache.cap < samples) {
    let cap = Math.max(256, cache?.cap || 256)
    while (cap < samples) cap *= 2
    cache = {
      cap,
      width: -1,
      cols: -1,
      xArr: new Float32Array(cap),
      inBounds: new Uint8Array(cap),
      ends: new Float32Array(cap),
      reach: new Float32Array(cap),
      delayIdx: new Int32Array(cap),
      delayK: new Float32Array(cap),
      delayK1: new Float32Array(cap),
      sinC: new Float32Array(cap),
      cosC: new Float32Array(cap),
      sinH0: new Float32Array(cap), cosH0: new Float32Array(cap),
      sinH1: new Float32Array(cap), cosH1: new Float32Array(cap),
      sinH2: new Float32Array(cap), cosH2: new Float32Array(cap),
      sinH3: new Float32Array(cap), cosH3: new Float32Array(cap)
    }
    grid._braid = cache
  }

  cache.width = width
  cache.cols = cols

  const smoothstep = frame.math.smoothstep
  const TAU = constants.TAU
  const INV_SIM_STEP = constants.INV_SIM_STEP
  const HISTORY = constants.HISTORY
  const HISTORY_SPEED = constants.HISTORY_SPEED
  const SPATIAL = constants.SPATIAL
  const pitch = frame.pitch
  const halfWidth = width * 0.5
  const invWidth = 1 / width
  const invHistSpeed = 1 / HISTORY_SPEED
  const maxDelay = HISTORY - 2

  const x0 = -(cols - 1) * 0.5 * pitch
  const xStep = pitch / sub
  const xn0 = (x0 + halfWidth) * invWidth
  const xnStep = xStep * invWidth

  braidFillTrigRecurrence(cache.sinC, cache.cosC, samples, TAU * 1.6 * xn0, TAU * 1.6 * xnStep)
  braidFillTrigRecurrence(cache.sinH0, cache.cosH0, samples, TAU * SPATIAL[0] * xn0, TAU * SPATIAL[0] * xnStep)
  braidFillTrigRecurrence(cache.sinH1, cache.cosH1, samples, TAU * SPATIAL[1] * xn0, TAU * SPATIAL[1] * xnStep)
  braidFillTrigRecurrence(cache.sinH2, cache.cosH2, samples, TAU * SPATIAL[2] * xn0, TAU * SPATIAL[2] * xnStep)
  braidFillTrigRecurrence(cache.sinH3, cache.cosH3, samples, TAU * SPATIAL[3] * xn0, TAU * SPATIAL[3] * xnStep)

  const xArr = cache.xArr
  const inBounds = cache.inBounds
  const ends = cache.ends
  const reach = cache.reach
  const delayIdx = cache.delayIdx
  const delayK = cache.delayK
  const delayK1 = cache.delayK1

  for (let s = 0; s < samples; s++) {
    const x = x0 + s * xStep
    xArr[s] = x
    const own = x < 0 ? -x : x
    if (own > halfWidth) {
      inBounds[s] = 0
      continue
    }
    inBounds[s] = 1
    ends[s] = Math.min(
      smoothstep(-halfWidth + 3, -halfWidth + 17, x),
      smoothstep(-halfWidth + 3, -halfWidth + 17, -x)
    )
    reach[s] = 1 - 0.8 * smoothstep(14, halfWidth, own)

    const d = Math.min((x + halfWidth) * invHistSpeed * INV_SIM_STEP, maxDelay)
    const i = d | 0
    const k = d - i
    delayIdx[s] = i
    delayK[s] = k
    delayK1[s] = 1 - k
  }

  return cache
}

function braidBuildBands(ys, bandMin, bandMax, cols) {
  const bandCount = cols - 1
  for (let c = 0; c < bandCount; c++) {
    const s = c * 3
    const a = ys[s]
    const b = ys[s + 1]
    const d = ys[s + 2]
    const e = ys[s + 3]
    let lo = a < b ? a : b
    let hi = a > b ? a : b
    if (d < lo) lo = d
    else if (d > hi) hi = d
    if (e < lo) lo = e
    else if (e > hi) hi = e
    bandMin[c] = lo
    bandMax[c] = hi
  }
}

function braidColumnDistances(col, rowStart, rowEnd, maxBand, dx, ys, segDy, segInv, bandMin, bandMax, colBest, colNear) {
  for (let row = rowStart; row < rowEnd; row++) {
    colBest[row] = Infinity
    colNear[row] = col * 3
  }

  // Visit column bands outward so colBest tightens immediately while distant
  // bands prune entire row ranges with exact AABB bounds. Exact `<=` bound
  // check plus explicit `s < colNear[row]` tie-breaking matches the baseline
  // ascending-index segment scan across all shared vertices.
  for (let step = 0; step < 6; step++) {
    let c
    let hd2
    if (step === 0) { c = col - 1; hd2 = 0 }
    else if (step === 1) { c = col; hd2 = 0 }
    else if (step === 2) { c = col - 2; hd2 = 1 }
    else if (step === 3) { c = col + 1; hd2 = 1 }
    else if (step === 4) { c = col - 3; hd2 = 4 }
    else { c = col + 2; hd2 = 4 }
    if (c < 0 || c > maxBand) continue

    const lo = bandMin[c]
    const hi = bandMax[c]
    let rLo = rowEnd
    let rHi = rowStart
    for (let row = rowStart; row < rowEnd; row++) {
      const vd = row < lo ? lo - row : row > hi ? row - hi : 0
      if (hd2 + vd * vd <= colBest[row]) {
        if (row < rLo) rLo = row
        rHi = row + 1
      }
    }
    if (rLo >= rHi) continue

    const sBase = c * 3
    for (let s = sBase; s < sBase + 3; s++) {
      const px = col - s * dx
      const ay = ys[s]
      const dy = segDy[s]
      const inv = segInv[s]
      const pxdx = px * dx
      for (let row = rLo; row < rHi; row++) {
        const py = row - ay
        let t = (pxdx + py * dy) * inv
        if (t < 0) t = 0
        else if (t > 1) t = 1
        const ex = px - t * dx
        const ey = py - t * dy
        const d2 = ex * ex + ey * ey
        const best = colBest[row]
        if (d2 < best || (d2 === best && s < colNear[row])) {
          colBest[row] = d2
          colNear[row] = s
        }
      }
    }
  }
}

function braidFillField(mode, frame, state, field) {
  const constants = frame.constants
  const math = frame.math
  const TAU = constants.TAU
  const HISTORY_MASK = constants.HISTORY_MASK
  const sub = constants.SAMPLES_PER_COLUMN
  const PHOSPHOR_HEAD = constants.PHOSPHOR_HEAD
  const PHOSPHOR = constants.PHOSPHOR
  const BREATH_PERIOD = constants.BREATH_PERIOD
  const WORK_HELIX = constants.WORK_HELIX
  const ENTER = constants.ENTER
  const clamp01 = math.clamp01
  const smooth01 = math.smooth01
  const smoothstep = math.smoothstep
  const passPosition = math.passPosition

  const cols = frame.cols
  const rows = frame.rows
  const width = frame.width
  const halfWidth = width * 0.5
  const samples = (cols - 1) * sub + 1
  braidEnsureCapacity(state, samples, cols)
  frame.hasFresh = true

  const cache = braidGridCache(frame.grid, frame)
  const xArr = cache.xArr
  const inBounds = cache.inBounds
  const endsArr = cache.ends
  const reachArr = cache.reach
  const delayIdx = cache.delayIdx
  const delayK = cache.delayK
  const delayK1 = cache.delayK1
  const sinC = cache.sinC
  const cosC = cache.cosC
  const sinH0 = cache.sinH0, cosH0 = cache.cosH0
  const sinH1 = cache.sinH1, cosH1 = cache.cosH1
  const sinH2 = cache.sinH2, cosH2 = cache.cosH2
  const sinH3 = cache.sinH3, cosH3 = cache.cosH3

  const ys0 = state.ys[0], ys1 = state.ys[1]
  const bright0 = state.sampleBright[0], bright1 = state.sampleBright[1]
  const segDy0 = state.segDy[0], segDy1 = state.segDy[1]
  const segInv0 = state.segInv[0], segInv1 = state.segInv[1]
  const bandMin0 = state.bandMin[0], bandMax0 = state.bandMax[0]
  const bandMin1 = state.bandMin[1], bandMax1 = state.bandMax[1]
  const colBest0 = state.colBest0, colNear0 = state.colNear0
  const colBest1 = state.colBest1, colNear1 = state.colNear1

  const head0 = frame.head[0], head1 = frame.head[1]
  const tail0 = frame.tail[0], tail1 = frame.tail[1]
  const fresh = frame.fresh
  const model = frame.signal
  const t0 = model.traces[0]
  const t1 = model.traces[1]
  const hist0 = t0.history
  const hist1 = t1.history
  const t0Head = t0.head
  const t1Head = t1.head

  const stage = frame.stage
  const recording = stage === 'recording'
  const working = stage === 'busy'
  const reduced = frame.reduced
  const e = frame.elapsed
  const live = frame.live
  const time = frame.time
  const dx = 1 / sub
  const dx2 = dx * dx
  const mid = (rows - 1) * 0.5
  const half = mid - 0.55
  const invHalf = 1 / half

  let helix = 1
  let kind = 0 // 0 still, 1 recording enter, 2 sweep, 3 work
  let enterReach = 0
  let enterHead = 0
  let enterUnfold = 0
  let enterR14 = 0
  let enterR22 = 0
  let enterSpan1 = 1
  let enterSpan2 = 1
  let enterSwellScale = 0
  let sweepIron = 0
  let sweepHeadVal = 0
  let sweepFrontVal = 0
  let workHead = 0
  let workSwell = 0

  if (!reduced) {
    if (recording) {
      kind = 1
      enterReach = (halfWidth + 12) * passPosition(e / ENTER)
      enterHead = 2.8 * (1 - smoothstep(0.08, ENTER, e))
      enterUnfold = smooth01(e * 10)
      enterR14 = enterReach > 14 ? enterReach - 14 : 0
      const enterRMax = enterReach > 0.001 ? enterReach : 0.001
      enterSpan1 = 1 / (enterRMax - enterR14)
      enterR22 = enterReach > 22 ? enterReach - 22 : 0
      const enterR3 = enterReach > 3 ? enterReach - 3 : 0.001
      enterSpan2 = 1 / (enterR3 - enterR22)
      enterSwellScale = 1.8 * enterUnfold * (enterHead / 2.8)
    } else if (working) {
      if (mode === 'sweep') {
        sweepIron = 1 - 0.84 * frame.patternEnter('sweep')
        helix = sweepIron
        sweepHeadVal = frame.patternHead('sweep')
        sweepFrontVal = frame.sweepFront()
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

  const carrierPhase = model.carrier
  const cosCar = Math.cos(carrierPhase)
  const sinCar = Math.sin(carrierPhase)

  const p0 = t0.phases
  const t0c0 = Math.cos(p0[0]), t0s0 = Math.sin(p0[0])
  const t0c1 = Math.cos(p0[1]), t0s1 = Math.sin(p0[1])
  const t0c2 = Math.cos(p0[2]), t0s2 = Math.sin(p0[2])
  const t0c3 = Math.cos(p0[3]), t0s3 = Math.sin(p0[3])

  const p1 = t1.phases
  const t1c0 = Math.cos(p1[0]), t1s0 = Math.sin(p1[0])
  const t1c1 = Math.cos(p1[1]), t1s1 = Math.sin(p1[1])
  const t1c2 = Math.cos(p1[2]), t1s2 = Math.sin(p1[2])
  const t1c3 = Math.cos(p1[3]), t1s3 = Math.sin(p1[3])

  const inv36 = 1 / 36
  const inv196 = 1 / 196
  const inv49 = 1 / 49

  for (let s = 0; s < samples; s++) {
    if (!inBounds[s]) {
      ys0[s] = mid
      ys1[s] = mid
      bright0[s] = 0
      bright1[s] = 0
      continue
    }

    const x = xArr[s]
    let amplitude
    let brightness
    let swell
    if (kind === 0) {
      amplitude = 1
      brightness = 1
      swell = 0
    } else if (kind === 1) {
      const d = x < 0 ? -x : x
      const drawn = enterUnfold * (1 - smooth01((d - enterR14) * enterSpan1))
      amplitude = drawn * (1 - smooth01((d - enterR22) * enterSpan2))
      const dr = d - enterReach
      const beam = enterHead * Math.exp(-dr * dr * inv36)
      brightness = amplitude + beam
      const ds = d - enterR14
      swell = enterSwellScale * Math.exp(-ds * ds * inv196)
    } else if (kind === 2) {
      amplitude = sweepIron
      const df = x - sweepFrontVal
      brightness = sweepIron + sweepHeadVal * Math.exp(-df * df * inv49)
      swell = 0
    } else {
      const light = frame.patternLight(mode, x)
      amplitude = 1
      brightness = 1 + workHead * light
      swell = workSwell * light
    }

    const ends = endsArr[s]
    const reach = reachArr[s]
    const carrier = sinC[s] * cosCar - cosC[s] * sinCar
    const idx = delayIdx[s]
    const k = delayK[s]
    const k1 = delayK1[s]
    const sh0 = sinH0[s], ch0 = cosH0[s]
    const sh1 = sinH1[s], ch1 = cosH1[s]
    const sh2 = sinH2[s], ch2 = cosH2[s]
    const sh3 = sinH3[s], ch3 = cosH3[s]
    const brightBoost = 0.36 * (brightness > amplitude ? brightness - amplitude : 0)
    const endsScale = 0.45 + 0.55 * ends
    const restPlusSwell = rest + swell
    const halfReach055 = half * 0.55 * reach
    const halfReach070 = half * 0.7 * reach
    const endsAmp = ends * amplitude

    {
      const a = (t0Head - 1 - idx) & HISTORY_MASK
      const b = (a - 1) & HISTORY_MASK
      const ha = a * 5
      const hb = b * 5
      const a0 = hist0[ha] * k1 + hist0[hb] * k
      const spread =
        (hist0[ha + 1] * k1 + hist0[hb + 1] * k) * (sh0 * t0c0 - ch0 * t0s0) +
        (hist0[ha + 2] * k1 + hist0[hb + 2] * k) * (sh1 * t0c1 - ch1 * t0s1) +
        (hist0[ha + 3] * k1 + hist0[hb + 3] * k) * (sh2 * t0c2 - ch2 * t0s2) +
        (hist0[ha + 4] * k1 + hist0[hb + 4] * k) * (sh3 * t0c3 - ch3 * t0s3)
      const helixValue = (restPlusSwell + halfReach055 * a0) * carrier
      const y = half * Math.tanh((helixValue + halfReach070 * spread) * invHalf) * endsAmp
      ys0[s] = mid - y
      const a0Scaled = a0 * 1.8
      const spatial = (0.3 + 0.7 * (a0Scaled < 1 ? a0Scaled : 1)) * endsScale
      bright0[s] = spatial * amplitude + brightBoost
    }

    {
      const a = (t1Head - 1 - idx) & HISTORY_MASK
      const b = (a - 1) & HISTORY_MASK
      const ha = a * 5
      const hb = b * 5
      const a0 = hist1[ha] * k1 + hist1[hb] * k
      const spread =
        (hist1[ha + 1] * k1 + hist1[hb + 1] * k) * (sh0 * t1c0 - ch0 * t1s0) +
        (hist1[ha + 2] * k1 + hist1[hb + 2] * k) * (sh1 * t1c1 - ch1 * t1s1) +
        (hist1[ha + 3] * k1 + hist1[hb + 3] * k) * (sh2 * t1c2 - ch2 * t1s2) +
        (hist1[ha + 4] * k1 + hist1[hb + 4] * k) * (sh3 * t1c3 - ch3 * t1s3)
      const helixValue = (restPlusSwell + halfReach055 * a0) * carrier
      const y = half * Math.tanh((helixValue + halfReach070 * spread) * invHalf) * endsAmp
      ys1[s] = mid + y
      const a0Scaled = a0 * 1.8
      const spatial = (0.3 + 0.7 * (a0Scaled < 1 ? a0Scaled : 1)) * endsScale
      bright1[s] = spatial * amplitude + brightBoost
    }
  }

  const slopeScale = sub * 0.5
  const lastSample = samples - 1
  for (let s = 0; s < samples; s++) {
    const prev = s > 0 ? s - 1 : 0
    const next = s < lastSample ? s + 1 : lastSample
    const sl0 = (ys0[next] - ys0[prev]) * slopeScale
    bright0[s] *= 0.45 + 0.55 / Math.sqrt(1 + 0.22 * sl0 * sl0)
    const sl1 = (ys1[next] - ys1[prev]) * slopeScale
    bright1[s] *= 0.45 + 0.55 / Math.sqrt(1 + 0.22 * sl1 * sl1)
  }
  for (let s = 0; s < lastSample; s++) {
    const dy0 = ys0[s + 1] - ys0[s]
    segDy0[s] = dy0
    segInv0[s] = 1 / (dx2 + dy0 * dy0)
    const dy1 = ys1[s + 1] - ys1[s]
    segDy1[s] = dy1
    segInv1[s] = 1 / (dx2 + dy1 * dy1)
  }

  braidBuildBands(ys0, bandMin0, bandMax0, cols)
  braidBuildBands(ys1, bandMin1, bandMax1, cols)

  const hb = frame.timeDelta
  const headKeep = hb > 0 ? Math.exp(-hb / PHOSPHOR_HEAD) : 1
  const tailKeep = hb > 0 ? Math.exp(-hb / PHOSPHOR) : 1
  const colRowStart = frame.colRowStart
  const colRowEnd = frame.colRowEnd
  const maxBand = cols - 2

  for (let col = 0; col < cols; col++) {
    const rowStart = colRowStart[col]
    const rowEnd = colRowEnd[col]
    if (rowStart >= rowEnd) continue

    braidColumnDistances(col, rowStart, rowEnd, maxBand, dx, ys0, segDy0, segInv0, bandMin0, bandMax0, colBest0, colNear0)
    braidColumnDistances(col, rowStart, rowEnd, maxBand, dx, ys1, segDy1, segInv1, bandMin1, bandMax1, colBest1, colNear1)

    const colOffset = col * rows
    for (let row = rowStart; row < rowEnd; row++) {
      const n = colOffset + row

      const best0 = colBest0[row]
      const sb0 = bright0[colNear0[row]]
      let onBeam0
      let rawInst0
      if (best0 < 0.0625) {
        onBeam0 = Math.exp(-best0 * 4)
        rawInst0 = onBeam0 + 0.5 * Math.exp(-Math.sqrt(best0) * 1.25)
        if (rawInst0 > 1.2) rawInst0 = 1.2
      } else if (best0 < 4) {
        const f = best0 * BRAID_LUT_LO_SCALE
        const i = f | 0
        const k = f - i
        const bA = BRAID_BEAM_LO[i]
        onBeam0 = bA + (BRAID_BEAM_LO[i + 1] - bA) * k
        const iA = BRAID_INST_LO[i]
        rawInst0 = iA + (BRAID_INST_LO[i + 1] - iA) * k
      } else if (best0 < 64) {
        onBeam0 = 0
        const f = (best0 - 4) * BRAID_LUT_HI_SCALE
        const i = f | 0
        const iA = BRAID_INST_HI[i]
        rawInst0 = iA + (BRAID_INST_HI[i + 1] - iA) * (f - i)
      } else {
        onBeam0 = 0
        rawInst0 = 0
      }
      const instant0 = rawInst0 * sb0
      const core0 = onBeam0 * sb0
      const h0 = Math.max(head0[n] * headKeep, core0)
      const tl0 = Math.max(tail0[n] * tailKeep, core0)
      head0[n] = h0
      tail0[n] = tl0
      const lit0 = Math.max(instant0, h0, 0.55 * tl0)

      const best1 = colBest1[row]
      const sb1 = bright1[colNear1[row]]
      let onBeam1
      let rawInst1
      if (best1 < 0.0625) {
        onBeam1 = Math.exp(-best1 * 4)
        rawInst1 = onBeam1 + 0.5 * Math.exp(-Math.sqrt(best1) * 1.25)
        if (rawInst1 > 1.2) rawInst1 = 1.2
      } else if (best1 < 4) {
        const f = best1 * BRAID_LUT_LO_SCALE
        const i = f | 0
        const k = f - i
        const bA = BRAID_BEAM_LO[i]
        onBeam1 = bA + (BRAID_BEAM_LO[i + 1] - bA) * k
        const iA = BRAID_INST_LO[i]
        rawInst1 = iA + (BRAID_INST_LO[i + 1] - iA) * k
      } else if (best1 < 64) {
        onBeam1 = 0
        const f = (best1 - 4) * BRAID_LUT_HI_SCALE
        const i = f | 0
        const iA = BRAID_INST_HI[i]
        rawInst1 = iA + (BRAID_INST_HI[i + 1] - iA) * (f - i)
      } else {
        onBeam1 = 0
        rawInst1 = 0
      }
      const instant1 = rawInst1 * sb1
      const core1 = onBeam1 * sb1
      const h1 = Math.max(head1[n] * headKeep, core1)
      const tl1 = Math.max(tail1[n] * tailKeep, core1)
      head1[n] = h1
      tail1[n] = tl1
      const lit1 = Math.max(instant1, h1, 0.55 * tl1)

      const c0 = lit0 < 1 ? lit0 : 1
      const c1 = lit1 < 1 ? lit1 : 1
      field[n] = clamp01(1 - (1 - c0) * (1 - c1))
      if (fresh) {
        const lightSum = lit0 + lit1
        fresh[n] = clamp01((instant0 + instant1) / (lightSum > 1e-4 ? lightSum : 1e-4))
      }
    }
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
