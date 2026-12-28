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

// --- ui/hud/theme-ribbon.js ---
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

// --- ui/hud/theme-bloom.js ---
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
  for (let i = 0; i < HUD_THEMES.length; i++) {
    if (HUD_THEMES[i].id === id) return HUD_THEMES[i]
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
const INV_SIM_STEP = 240
const HISTORY = 512
const HISTORY_MASK = HISTORY - 1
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
const HALF_FLOW_SPACING_PX = FLOW_SPACING_PX * 0.5
const FLOW_SPEED = FLOW_SPACING_PX / WORK_PERIOD
const FLOW_TURN_HZ = FLOW_SPEED * 1.6 / Math.max(1, PROCESS_WIDTH)
const PULSE_SPEED = (PROCESS_WIDTH / 2 + 12) / (1.4 * WORK_PERIOD)
const REDUCED_PATTERN_TIME = 0.3
const INV_7_SQ = 1 / 49
const INV_6_SQ = 1 / 36

// Precomputed exact exponential step factors for fixed SIM_STEP = 1/240.
const simAlpha = time => 1 - Math.exp(-SIM_STEP / time)
const ALPHA_ROOM_DOWN = simAlpha(0.3)
const ALPHA_ROOM_UP = simAlpha(6.0)
const ALPHA_PEAK_UP = simAlpha(0.04)
const ALPHA_PEAK_DOWN = simAlpha(AUTO_RELEASE)
const ALPHA_VOICE_UP = simAlpha(0.035)
const ALPHA_VOICE_DOWN = simAlpha(0.095)
const ALPHA_BAND_UP = simAlpha(0.025)
const ALPHA_BAND_DOWN = simAlpha(0.14)
const ALPHA_ENV_UP = simAlpha(0.022)
const ALPHA_ENV_DOWN = simAlpha(RELEASE)
const ALPHA_LIVE = simAlpha(0.55)
const ALPHA_COOL = simAlpha(0.18)
const ALPHA_FLOW_TURN = simAlpha(0.25)

const TRACE_W = TAU * RESPONSE
const TRACE_NEG_W2_H = -TRACE_W * TRACE_W * SIM_STEP
const TRACE_DAMP_H = 2 * 0.52 * TRACE_W * SIM_STEP
const TRACE_PHASE_0 = SIM_STEP * TAU * SPEEDS[0]
const TRACE_PHASE_1 = SIM_STEP * TAU * SPEEDS[1]
const TRACE_PHASE_2 = SIM_STEP * TAU * SPEEDS[2]
const TRACE_PHASE_3 = SIM_STEP * TAU * SPEEDS[3]
const BASE_0 = BASE[0]
const BASE_1 = BASE[1]
const BASE_2 = BASE[2]
const BASE_3 = BASE[3]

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

const clamp = (x, a = 0, b = 1) => {
  if (!Number.isFinite(x)) return a > 0 ? a : b < 0 ? b : 0
  return x < a ? a : x > b ? b : x
}
const clamp01 = x => (x <= 0 ? 0 : x >= 1 ? 1 : x)
const mix = (a, b, t) => a + (b - a) * t
const follow = (value, target, time, h) => value + (target - value) * (1 - Math.exp(-h / Math.max(1e-3, time)))
const smooth = x => {
  const t = clamp(x)
  return t * t * (3 - 2 * t)
}
const smooth01 = x => {
  const t = x <= 0 ? 0 : x >= 1 ? 1 : x
  return t * t * (3 - 2 * t)
}
const smoothstep = (a, b, x) => smooth((x - a) / (b - a))
const bump = (d, w) => {
  const u = d / w
  return Math.exp(-u * u)
}
const passPosition = p => 0.5 - 0.5 * Math.cos(Math.PI * clamp(p))
const triangleWave = phase => {
  const f = phase - Math.floor(phase)
  return 1 - 4 * Math.abs(f - 0.5)
}

// 1024-step LUTs for Math.pow(p, 0.6) and Math.pow(p, 0.9) on [0, 1].
// Exact fallback below 1/1024 keeps peak error < 2e-6 across all inputs.
const POW_LUT_SIZE = 1024
const POW_LUT_MIN = 1 / POW_LUT_SIZE
const POW_06_LUT = new Float32Array(POW_LUT_SIZE + 1)
const POW_09_LUT = new Float32Array(POW_LUT_SIZE + 1)
for (let i = 0; i <= POW_LUT_SIZE; i++) {
  const p = i / POW_LUT_SIZE
  POW_06_LUT[i] = Math.pow(p, 0.6)
  POW_09_LUT[i] = Math.pow(p, 0.9)
}

function fastPow06(p) {
  if (p <= POW_LUT_MIN) return p <= 0 ? 0 : Math.pow(p, 0.6)
  const scaled = p * POW_LUT_SIZE
  const idx = scaled | 0
  if (idx >= POW_LUT_SIZE) return 1
  const frac = scaled - idx
  const a = POW_06_LUT[idx]
  return a + (POW_06_LUT[idx + 1] - a) * frac
}

function fastPow09(p) {
  if (p <= POW_LUT_MIN) return p <= 0 ? 0 : Math.pow(p, 0.9)
  const scaled = p * POW_LUT_SIZE
  const idx = scaled | 0
  if (idx >= POW_LUT_SIZE) return 1
  const frac = scaled - idx
  const a = POW_09_LUT[idx]
  return a + (POW_09_LUT[idx + 1] - a) * frac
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
  let d = (x - flowOffset + HALF_FLOW_SPACING_PX) % FLOW_SPACING_PX
  if (d < 0) d += FLOW_SPACING_PX
  d -= HALF_FLOW_SPACING_PX
  return Math.exp(-d * d * INV_7_SQ)
}

function pulseLight(x, elapsed, width) {
  const halfWidth = width * 0.5
  const d = Math.abs(x)
  let light = 0
  let age = elapsed % WORK_PERIOD
  const limit = halfWidth + 12
  const maxAge = elapsed + 1e-4
  while (age * PULSE_SPEED < limit && age <= maxAge) {
    const radius = age * PULSE_SPEED
    const fade = smoothstep(0, RING_BIRTH, age) * (1 - 0.6 * smoothstep(0.3 * halfWidth, halfWidth, radius))
    const dr = d - radius
    light += Math.exp(-dr * dr * INV_6_SQ) * fade
    age += WORK_PERIOD
  }
  return light > 1 ? 1 : light
}

const FRAME_MATH = Object.freeze({
  clamp,
  clamp01,
  mix,
  follow,
  smooth,
  smooth01,
  smoothstep,
  bump,
  passPosition,
  triangleWave
})

const FRAME_CONSTANTS = Object.freeze({
  TAU,
  SIM_STEP,
  INV_SIM_STEP,
  HISTORY,
  HISTORY_MASK,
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
    if (db < -120) db = -120
    if (h === SIM_STEP && release === AUTO_RELEASE) {
      const roomAlpha = db < this.room ? ALPHA_ROOM_DOWN : ALPHA_ROOM_UP
      this.room += (db - this.room) * roomAlpha
      const lowest = (this.room > noiseFloor ? this.room : noiseFloor) + 16
      if (db > this.peak) {
        this.peak += (db - this.peak) * ALPHA_PEAK_UP
      } else {
        this.peak += (lowest - this.peak) * ALPHA_PEAK_DOWN
      }
      if (this.peak < lowest) this.peak = lowest
      return this.level(db)
    }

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
    const a = this.room + 5
    const b = this.peak - 24
    const low = a > b ? a : b
    const span = this.peak - low
    return clamp01((db - low) / (span > 1 ? span : 1))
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
    if (h === SIM_STEP) {
      this.level += (raw - this.level) * (raw > this.level ? ALPHA_VOICE_UP : ALPHA_VOICE_DOWN)
      this.reservoir += (1.75 * this.level * this.level - this.reservoir * (1 / 1.8)) * SIM_STEP
      this.energy = 1 - Math.exp(-this.reservoir * 1.45)
      this.band += (raw - this.band) * (raw > this.band ? ALPHA_BAND_UP : ALPHA_BAND_DOWN)
      return
    }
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

  tick(voice, live, speed) {
    const vLevel = voice.level
    this.envelope += (vLevel - this.envelope) * (this.envelope < vLevel ? ALPHA_ENV_UP : ALPHA_ENV_DOWN)
    this.amplitudeVelocity += TRACE_NEG_W2_H * (this.amplitude - this.envelope) - TRACE_DAMP_H * this.amplitudeVelocity
    this.amplitude += this.amplitudeVelocity * SIM_STEP

    if (speed !== 0) {
      const envScaled = this.envelope * 1.6
      const go = (0.6 + 1.1 * (envScaled > 1 ? 1 : envScaled)) * speed
      const phases = this.phases
      let p0 = phases[0] + TRACE_PHASE_0 * go
      if (p0 >= TAU) p0 %= TAU
      phases[0] = p0
      let p1 = phases[1] + TRACE_PHASE_1 * go
      if (p1 >= TAU) p1 %= TAU
      phases[1] = p1
      let p2 = phases[2] + TRACE_PHASE_2 * go
      if (p2 >= TAU) p2 %= TAU
      phases[2] = p2
      let p3 = phases[3] + TRACE_PHASE_3 * go
      if (p3 >= TAU) p3 %= TAU
      phases[3] = p3
    }

    const vBand = voice.band
    const ratio = vBand / (vBand + 0.06)
    const emphasis = 0.35 + 0.65 * (ratio > 2 ? 2 : ratio)
    const amplitude = (this.amplitude > 0 ? this.amplitude : 0) * live
    const scaled = amplitude * emphasis
    const offset = this.head * 5
    const history = this.history
    history[offset] = amplitude
    history[offset + 1] = scaled * BASE_0
    history[offset + 2] = scaled * BASE_1
    history[offset + 3] = scaled * BASE_2
    history[offset + 4] = scaled * BASE_3
    this.head = (this.head + 1) & HISTORY_MASK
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
    this.voices[0].reset()
    this.voices[1].reset()
    this.traces[0].reset()
    this.traces[1].reset()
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
    const count = this.historyCount
    if (count === 0) return 0
    const target = delay > 0 ? delay : 0
    const maxIndex = count - 1
    const d = target * INV_SIM_STEP
    const clampedD = d < maxIndex ? d : maxIndex
    const i = clampedD | 0
    const k = clampedD - i
    const a = (this.historyHead - 1 - i) & HISTORY_MASK
    if (k <= 0) return this.history[a]
    const b = (a - 1) & HISTORY_MASK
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
    this.pending += dt < 0.25 ? dt : 0.25
    let steps = 0
    while (this.pending >= SIM_STEP && steps < 64) {
      this.pending -= SIM_STEP
      this._step()
      steps++
    }
    if (steps === 64) this.pending = 0
  }

  _step() {
    const recording = this.stage === 'recording'
    const working = this.stage === 'busy'
    let raw = 0
    if (recording) {
      this.level = this.auto.step(this._loudness, SIM_STEP, AUTO_RELEASE, NOISE_FLOOR)
      raw = clamp01(this.level)
    } else {
      this.level = 0
    }
    const v0 = this.voices[0]
    const v1 = this.voices[1]
    v0.step(raw, SIM_STEP)
    v1.step(raw * 0.85, SIM_STEP)
    this.env = clamp01(v0.level)
    this.syllable = clamp01(v0.band)
    const maxEnergy = v0.energy > v1.energy ? v0.energy : v1.energy
    this.energy = clamp01(maxEnergy)
    this.history[this.historyHead] = clamp01(v0.level * 0.7 + v0.band * 0.3)
    this.historyHead = (this.historyHead + 1) & HISTORY_MASK
    if (this.historyCount < HISTORY) this.historyCount++

    this.live += ((recording ? 1 : 0) - this.live) * ALPHA_LIVE
    this.cool += ((working ? 1 : 0) - this.cool) * ALPHA_COOL

    const speed = this.reduced ? 0 : 1
    this.traces[0].tick(v0, this.live, speed)
    this.traces[1].tick(v1, this.live, speed)

    const flowing = working && this.processingPattern === 'flow'
    this.flowTurn += ((flowing ? 1 : 0) - this.flowTurn) * ALPHA_FLOW_TURN
    if (working && speed !== 0) this.flowOffset += FLOW_SPEED * SIM_STEP

    if (speed !== 0) {
      const rest = CARRIER_REST + 0.22 * this.energy
      const turn = rest + (FLOW_TURN_HZ - rest) * this.flowTurn
      let carrier = this.carrier + SIM_STEP * TAU * turn
      if (carrier >= TAU) carrier %= TAU
      this.carrier = carrier
    }

    this.elapsed += SIM_STEP
    this.time += SIM_STEP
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
    } else {
      const dx = x - this.x
      const dy = y - this.y
      if (dx * dx + dy * dy >= 9) {
        this.active = true
      }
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
const ROW_CY = new Float32Array(ROWS)
const ROW_V = new Float32Array(ROWS)
const ROW_DIST = new Float32Array(ROWS)
const ROW_IDLE_ALPHA = new Float32Array(ROWS)
{
  const oy = HUD_DESIGN_HEIGHT / 2 - (ROWS - 1) * HUD_DOT_PITCH / 2
  const halfH = HUD_DESIGN_HEIGHT / 2
  const mid = (ROWS - 1) / 2
  for (let row = 0; row < ROWS; row++) {
    const py = oy + row * HUD_DOT_PITCH
    const cy = py - halfH
    ROW_Y[row] = py
    ROW_CY[row] = cy
    ROW_V[row] = cy / halfH
    ROW_DIST[row] = Math.abs(row - mid)
    ROW_IDLE_ALPHA[row] = 0.077 * (1 - 0.65 * smooth(Math.abs(cy) / halfH))
  }
}

function buildLazyDots(grid) {
  const { width, cols, colX, colCenter, colU, colXNorm, edge } = grid
  const dots = new Array(cols * ROWS)
  for (let col = 0; col < cols; col++) {
    const px = colX[col]
    const cx = colCenter[col]
    const u = colU[col]
    const xNorm = colXNorm[col]
    const base = col * ROWS
    for (let row = 0; row < ROWS; row++) {
      const n = base + row
      dots[n] = {
        x: px,
        y: ROW_Y[row],
        cx,
        cy: ROW_CY[row],
        u,
        v: ROW_V[row],
        xNorm,
        row,
        col,
        mask: edge[n]
      }
    }
  }
  return dots
}

function populateGeometry(grid, width) {
  const cols = Math.max(2, Math.floor(width / HUD_DOT_PITCH))
  const size = cols * ROWS
  if (grid.capacityCols < cols) {
    let capCols = Math.max(64, grid.capacityCols || 64)
    while (capCols < cols) capCols *= 2
    const capSize = capCols * ROWS
    grid.capacityCols = capCols
    grid._colXBuf = new Float32Array(capCols)
    grid._colCenterBuf = new Float32Array(capCols)
    grid._colUBuf = new Float32Array(capCols)
    grid._colXNormBuf = new Float32Array(capCols)
    grid._colRowStartBuf = new Uint8Array(capCols)
    grid._colRowEndBuf = new Uint8Array(capCols)
    grid._edgeBuf = new Float32Array(capSize)
    grid._glyphBuf = new Uint8Array(capSize)
    grid._headBuf = [new Float32Array(capSize), new Float32Array(capSize)]
    grid._tailBuf = [new Float32Array(capSize), new Float32Array(capSize)]
    grid._powerBuf = new Float32Array(capSize)
    grid._freshBuf = new Float32Array(capSize)
  }

  grid.width = width
  grid.cols = cols
  grid.size = size
  grid.colX = grid._colXBuf.subarray(0, cols)
  grid.colCenter = grid._colCenterBuf.subarray(0, cols)
  grid.colU = grid._colUBuf.subarray(0, cols)
  grid.colXNorm = grid._colXNormBuf.subarray(0, cols)
  grid.colRowStart = grid._colRowStartBuf.subarray(0, cols)
  grid.colRowEnd = grid._colRowEndBuf.subarray(0, cols)
  grid.edge = grid._edgeBuf.subarray(0, size)
  grid.glyph = grid._glyphBuf.subarray(0, size)
  grid.head = [grid._headBuf[0].subarray(0, size), grid._headBuf[1].subarray(0, size)]
  grid.tail = [grid._tailBuf[0].subarray(0, size), grid._tailBuf[1].subarray(0, size)]
  grid.power = grid._powerBuf.subarray(0, size)
  grid.fresh = grid._freshBuf.subarray(0, size)
  grid.glyph.fill(0)
  grid.head[0].fill(0)
  grid.head[1].fill(0)
  grid.tail[0].fill(0)
  grid.tail[1].fill(0)
  grid.power.fill(0)
  grid.fresh.fill(1)
  grid.lastTime = null
  grid._dots = null

  const colX = grid.colX
  const colCenter = grid.colCenter
  const colU = grid.colU
  const colXNorm = grid.colXNorm
  const colRowStart = grid.colRowStart
  const colRowEnd = grid.colRowEnd
  const edge = grid.edge
  const glyph = grid.glyph

  const ox = width / 2 - (cols - 1) * HUD_DOT_PITCH / 2
  const halfH = HUD_DESIGN_HEIGHT / 2
  const halfW = Math.max(1, width / 2)
  const capRadius = (width - HUD_DESIGN_HEIGHT) / 2
  const invW = 1 / width

  for (let col = 0; col < cols; col++) {
    const px = ox + col * HUD_DOT_PITCH
    const cx = px - width / 2
    const dx = Math.max(0, Math.abs(cx) - capRadius)
    colX[col] = px
    colCenter[col] = cx
    colU[col] = cx / halfW
    colXNorm[col] = px * invW

    let rowStart = ROWS
    let rowEnd = 0
    const colOffset = col * ROWS
    for (let row = 0; row < ROWS; row++) {
      const n = colOffset + row
      const cy = ROW_CY[row]
      const signed = halfH - Math.hypot(dx, cy)
      const mask = smooth01((signed - 1.1) / 4.8) * (1 - 0.55 * smooth01((Math.abs(cy) / halfH - 0.37) / 0.63))
      edge[n] = mask
      if (mask > 0.015) {
        if (row < rowStart) rowStart = row
        rowEnd = row + 1
      }
    }
    colRowStart[col] = rowStart
    colRowEnd[col] = rowEnd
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

  return grid
}

function createGridShell() {
  return {
    capacityCols: 0,
    width: 0,
    cols: 0,
    size: 0,
    colX: null,
    colCenter: null,
    colU: null,
    colXNorm: null,
    colRowStart: null,
    colRowEnd: null,
    edge: null,
    glyph: null,
    head: null,
    tail: null,
    power: null,
    fresh: null,
    lastTime: null,
    _dots: null,
    _braid: null,
    get dots() {
      if (!this._dots) this._dots = buildLazyDots(this)
      return this._dots
    }
  }
}

function geometry(width) {
  return populateGeometry(createGridShell(), width)
}

function transplant(from, to) {
  to.head[0].fill(0)
  to.head[1].fill(0)
  to.tail[0].fill(0)
  to.tail[1].fill(0)
  to.power.fill(0)
  const across = Math.floor((to.cols - from.cols) / 2)
  const startCol = across > 0 ? across : 0
  const endCol = Math.min(to.cols, from.cols + across)
  if (endCol > startCol) {
    const fromStart = (startCol - across) * ROWS
    const fromEnd = (endCol - across) * ROWS
    const toOffset = startCol * ROWS
    to.head[0].set(from.head[0].subarray(fromStart, fromEnd), toOffset)
    to.head[1].set(from.head[1].subarray(fromStart, fromEnd), toOffset)
    to.tail[0].set(from.tail[0].subarray(fromStart, fromEnd), toOffset)
    to.tail[1].set(from.tail[1].subarray(fromStart, fromEnd), toOffset)
  }
  to.lastTime = from.lastTime
}

const MAX_PULSE_RINGS = 8

class HudRenderer {
  constructor(themeId = DEFAULT_HUD_THEME) {
    this.cache = new Map()
    this.temporary = null
    this._tempPool = [createGridShell(), createGridShell()]
    this._tempIndex = 0
    this._activeGrid = null
    this._lastTime = null
    this._model = null
    this._palette = {
      base: new Float32Array(3),
      core: new Float32Array(3),
      amber: AMBER,
      amberCore: AMBER_CORE
    }

    // Flat typed output buffers for prepareDots() -> shared by Cairo and RGBA rasterizer.
    this._dotCap = 0
    this._dotCount = 0
    this._dotX = null
    this._dotY = null
    this._dotR = null
    this._dotCr = null
    this._dotCg = null
    this._dotCb = null
    this._dotCa = null
    this._dotHa = null

    // Frame-level precomputed processing pattern state (computed once per frame, not per dot).
    const pulseRadii = new Float32Array(MAX_PULSE_RINGS)
    const pulseFades = new Float32Array(MAX_PULSE_RINGS)
    this._pulseRadii = pulseRadii
    this._pulseFades = pulseFades

    this._frame = {
      mode: 'recording',
      stage: 'recording',
      width: RECORD_WIDTH,
      height: HUD_DESIGN_HEIGHT,
      rows: ROWS,
      cols: 0,
      pitch: HUD_DOT_PITCH,
      grid: null,
      colX: null,
      colCenter: null,
      colU: null,
      colXNorm: null,
      colRowStart: null,
      colRowEnd: null,
      rowY: ROW_Y,
      rowCy: ROW_CY,
      rowDist: ROW_DIST,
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
      hasFresh: false,
      palette: this._palette,
      signal: null,
      head: null,
      tail: null,
      fresh: null,
      math: FRAME_MATH,
      constants: FRAME_CONSTANTS,
      _sweepFront: 0,
      _sweepHead: 0,
      _flowHead: 0,
      _pulseCount: 0,
      _pulseRadii: pulseRadii,
      _pulseFades: pulseFades,
      get dots() {
        return this.grid ? this.grid.dots : null
      },
      historyAt(delay) {
        return this.signal?.historyAt ? this.signal.historyAt(delay) : 0
      },
      flowLight(x) {
        return flowLight(x, this.flowOffset)
      },
      pulseLight(x) {
        const count = this._pulseCount
        if (count === 0) return 0
        const d = x < 0 ? -x : x
        const radii = this._pulseRadii
        const fades = this._pulseFades
        let light = 0
        for (let i = 0; i < count; i++) {
          const dr = d - radii[i]
          light += Math.exp(-dr * dr * INV_6_SQ) * fades[i]
        }
        return light > 1 ? 1 : light
      },
      sweepFront() {
        return this._sweepFront
      },
      sweepHead() {
        return this._sweepHead
      },
      patternLight(pattern, x) {
        if (pattern === 'flow') return flowLight(x, this.flowOffset)
        if (pattern === 'pulse') return this.pulseLight(x)
        if (pattern === 'sweep') {
          const d = x - this._sweepFront
          return Math.exp(-d * d * INV_7_SQ)
        }
        return 0
      },
      patternEnter(pattern) {
        if (pattern === 'flow' || pattern === 'pulse') return smooth01(this.patternTime / 0.35)
        if (pattern === 'sweep') return smooth01(this.patternTime / 0.28)
        return 0
      },
      patternHead(pattern) {
        if (pattern === 'flow' || pattern === 'pulse') return this._flowHead
        if (pattern === 'sweep') return this._sweepHead
        return 0
      },
      patternGlow(pattern, x) {
        if (pattern === 'flow') return flowLight(x, this.flowOffset) * this._flowHead
        if (pattern === 'pulse') return this.pulseLight(x) * this._flowHead
        if (pattern === 'sweep') {
          const d = x - this._sweepFront
          return Math.exp(-d * d * INV_7_SQ) * this._sweepHead
        }
        return 0
      }
    }
    this.theme = DEFAULT_THEME
    this._themeState = null
    this.setTheme(themeId)
  }

  _ensureDotBuffers(size) {
    if (this._dotCap >= size) return
    let cap = Math.max(512, this._dotCap || 512)
    while (cap < size) cap *= 2
    this._dotCap = cap
    this._dotX = new Float32Array(cap)
    this._dotY = new Float32Array(cap)
    this._dotR = new Float32Array(cap)
    this._dotCr = new Float32Array(cap)
    this._dotCg = new Float32Array(cap)
    this._dotCb = new Float32Array(cap)
    this._dotCa = new Float32Array(cap)
    this._dotHa = new Float32Array(cap)
  }

  _resetVisual() {
    for (const grid of this.cache.values()) {
      grid.head[0].fill(0)
      grid.head[1].fill(0)
      grid.tail[0].fill(0)
      grid.tail[1].fill(0)
      grid.power.fill(0)
      grid.lastTime = null
    }
    if (this.temporary) {
      this.temporary.head[0].fill(0)
      this.temporary.head[1].fill(0)
      this.temporary.tail[0].fill(0)
      this.temporary.tail[1].fill(0)
      this.temporary.power.fill(0)
      this.temporary.lastTime = null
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
      // Ping-pong between two pooled shells so activeGrid never aliases target during transplant.
      let slot = this._tempPool[this._tempIndex]
      if (slot === this._activeGrid) {
        this._tempIndex ^= 1
        slot = this._tempPool[this._tempIndex]
      }
      this._tempIndex ^= 1
      grid = populateGeometry(slot, width)
      this.temporary = grid
    }
    if (activate) {
      if (this._activeGrid && this._activeGrid !== grid) transplant(this._activeGrid, grid)
      this._activeGrid = grid
    }
    return grid
  }

  // Computes all visible dots for one frame into flat typed arrays (zero allocation).
  // Both paint() (Cairo/Canvas2D) and the Shell RGBA rasterizer consume these arrays.
  prepareDots(width, height, model, hover = 0, exit = 0, options = null) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      this._dotCount = 0
      return 0
    }

    const grid = this._grid(width, true)
    width = grid.width
    const { cols, size, colX, colCenter, colRowStart, colRowEnd, edge, glyph } = grid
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
    const exitEase = smooth01(exitAmount)

    const hb = grid.lastTime != null && time > grid.lastTime ? Math.min(10, time - grid.lastTime) : 0
    grid.lastTime = time
    const dt = this._lastTime != null && time > this._lastTime ? Math.min(0.25, time - this._lastTime) : 0
    this._lastTime = time

    const recordBase = isPrivate ? PRIVATE_RECORD_BASE : RECORD_BASE
    const recordCore = isPrivate ? PRIVATE_RECORD_CORE : RECORD_CORE
    const workBase = isPrivate ? PRIVATE_WORK_BASE : WORK_BASE
    const workCore = isPrivate ? PRIVATE_WORK_CORE : WORK_CORE
    const palette = this._palette
    const baseR = mix(recordBase[0], workBase[0], cool)
    const baseG = mix(recordBase[1], workBase[1], cool)
    const baseB = mix(recordBase[2], workBase[2], cool)
    const coreR = mix(recordCore[0], workCore[0], cool)
    const coreG = mix(recordCore[1], workCore[1], cool)
    const coreB = mix(recordCore[2], workCore[2], cool)
    palette.base[0] = baseR
    palette.base[1] = baseG
    palette.base[2] = baseB
    palette.core[0] = coreR
    palette.core[1] = coreG
    palette.core[2] = coreB

    const pattern = model.processingPattern === 'pulse' || model.processingPattern === 'sweep' ? model.processingPattern : 'flow'
    const mode = recording ? 'recording' : working ? pattern : 'recording'
    const patternTime = reduced ? REDUCED_PATTERN_TIME : elapsed

    const frame = this._frame
    frame.mode = mode
    frame.stage = stage
    frame.width = width
    frame.height = HUD_DESIGN_HEIGHT
    frame.rows = ROWS
    frame.cols = cols
    frame.pitch = pitch
    frame.grid = grid
    frame.colX = colX
    frame.colCenter = colCenter
    frame.colU = grid.colU
    frame.colXNorm = grid.colXNorm
    frame.colRowStart = colRowStart
    frame.colRowEnd = colRowEnd
    frame.edge = edge
    frame.glyph = glyph
    frame.time = time
    frame.dt = dt
    frame.timeDelta = hb
    frame.elapsed = elapsed
    frame.patternTime = patternTime
    frame.flowOffset = Number.isFinite(model.flowOffset) ? model.flowOffset : -PROCESS_WIDTH / 2 - 4
    frame.reduced = reduced
    frame.live = live
    frame.cool = cool
    frame.env = clamp(model.env ?? (recording ? live : 0))
    frame.energy = clamp(model.energy ?? 0)
    frame.syllable = clamp(model.syllable ?? 0)
    frame.private = isPrivate
    frame.hasFresh = false
    frame.signal = model
    frame.head = grid.head
    frame.tail = grid.tail
    frame.fresh = grid.fresh

    // Precompute frame-constant processing pattern scalars once per frame.
    if (working) {
      frame._flowHead = 2.5 * smooth01((patternTime - 0.05) / 0.25)
      if (pattern === 'sweep') {
        frame._sweepFront = sweepFront(patternTime, width)
        frame._sweepHead = sweepHead(patternTime)
        frame._pulseCount = 0
      } else if (pattern === 'pulse') {
        const halfWidth = width * 0.5
        const limit = halfWidth + 12
        const maxAge = patternTime + 1e-4
        const invBirth = 1 / RING_BIRTH
        const invHalfSpan = 1 / (0.7 * halfWidth)
        const radii = this._pulseRadii
        const fades = this._pulseFades
        let age = patternTime % WORK_PERIOD
        let pCount = 0
        while (age * PULSE_SPEED < limit && age <= maxAge && pCount < MAX_PULSE_RINGS) {
          const radius = age * PULSE_SPEED
          radii[pCount] = radius
          fades[pCount] = smooth01(age * invBirth) * (1 - 0.6 * smooth01((radius - 0.3 * halfWidth) * invHalfSpan))
          pCount++
          age += WORK_PERIOD
        }
        frame._pulseCount = pCount
      } else {
        frame._pulseCount = 0
      }
    } else {
      frame._pulseCount = 0
    }

    const powerArr = grid.power
    powerArr.fill(0)
    this.theme.fillField(mode, frame, this._themeState, powerArr)

    this._ensureDotBuffers(size)
    const dotX = this._dotX
    const dotY = this._dotY
    const dotR = this._dotR
    const dotCr = this._dotCr
    const dotCg = this._dotCg
    const dotCb = this._dotCb
    const dotCa = this._dotCa
    const dotHa = this._dotHa

    const presence = 0.5 + 0.5 * (live > cool ? live : cool)
    const gridReveal = recording && !reduced ? Math.min(1, elapsed / 0.3) : 1
    const floorScale = presence * gridReveal
    const full = 0.98
    const hasFresh = frame.hasFresh
    const freshArr = grid.fresh
    const dR = coreR - baseR
    const dG = coreG - baseG
    const dB = coreB - baseB
    const amberR0 = AMBER[0]
    const amberG0 = AMBER[1]
    const amberB0 = AMBER[2]
    const amberDR = AMBER_CORE[0] - amberR0
    const amberDG = AMBER_CORE[1] - amberG0
    const amberDB = AMBER_CORE[2] - amberB0
    const exitScale = exitAmount > 0 ? (cancel ? 1 - 0.78 * exitEase : 1 - 0.58 * exitEase) : 1
    const cancelWarningBase = cancel ? 0.32 + 0.5 * exitEase : 0
    const hasHover = hoverAmount > 0
    const hasExit = exitAmount > 0
    const invHalfW = 2 / width
    const idleRadius = pitch * 0.24
    const radiusGain = pitch * 0.18
    let count = 0

    // Fast steady-state path: no hover, no exit, no cancel, no per-dot phosphor freshness.
    if (!hasHover && !hasExit && !cancel && !hasFresh) {
      for (let col = 0; col < cols; col++) {
        const rowStart = colRowStart[col]
        const rowEnd = colRowEnd[col]
        if (rowStart >= rowEnd) continue
        const colOffset = col * ROWS
        const x = colX[col]
        for (let row = rowStart; row < rowEnd; row++) {
          const n = colOffset + row
          const mask = edge[n]
          let power = powerArr[n]
          if (!(power > 0)) power = 0
          else if (power > 1) power = 1
          powerArr[n] = power

          const floor = ROW_IDLE_ALPHA[row] * floorScale
          if (power === 0) {
            const alpha = floor * mask
            if (alpha < 0.009) continue
            dotX[count] = x
            dotY[count] = ROW_Y[row]
            dotR[count] = idleRadius
            dotCr[count] = baseR
            dotCg[count] = baseG
            dotCb[count] = baseB
            dotCa[count] = alpha
            dotHa[count] = 0
            count++
            continue
          }

          const alpha = (floor + (full - floor) * fastPow09(power)) * mask
          if (alpha < 0.009) continue

          const p2 = power * power
          const bright = p2 * 1.15 < 0.97 ? p2 * 1.15 : 0.97
          const haloAlpha = 0.11 * p2 * mask
          dotX[count] = x
          dotY[count] = ROW_Y[row]
          dotR[count] = idleRadius + radiusGain * fastPow06(power)
          dotCr[count] = baseR + dR * bright
          dotCg[count] = baseG + dG * bright
          dotCb[count] = baseB + dB * bright
          dotCa[count] = alpha
          dotHa[count] = haloAlpha >= 0.002 ? haloAlpha : 0
          count++
        }
      }
      this._dotCount = count
      return count
    }

    // General path (handles Braid phosphor freshness, hover CANCEL morph, press, and exit).
    for (let col = 0; col < cols; col++) {
      const rowStart = colRowStart[col]
      const rowEnd = colRowEnd[col]
      if (rowStart >= rowEnd) continue
      const colOffset = col * ROWS
      const x = colX[col]
      let localMorph = 0
      let focus = 0
      let cursor = 0
      if (hasHover) {
        const dp = colCenter[col] - pointerX
        const adp = dp < 0 ? -dp : dp
        const pointerDistance = adp * invHalfW < 1 ? adp * invHalfW : 1
        localMorph = smooth01(hoverAmount * 1.8 - pointerDistance * 0.8)
        const d2 = dp * dp
        focus = Math.exp(-d2 * 0.01) * hoverAmount
        cursor = Math.exp(-d2 * (1 / 20.25)) * hoverAmount
      }
      const pressMorph = press * localMorph
      const pressRadiusScale = 1 + 0.08 * pressMorph
      const brightHoverBoost = 1 + 0.35 * focus + 0.45 * cursor
      const haloHoverBoost = 1 + 0.5 * focus
      const nonGlyphCursorBoost = focus * localMorph * 0.04 + cursor * 0.12

      for (let row = rowStart; row < rowEnd; row++) {
        const n = colOffset + row
        const mask = edge[n]
        let power = powerArr[n]
        if (!(power > 0)) power = 0
        else if (power > 1) power = 1

        if (hasExit) power *= exitScale

        let isGlyph = 0
        if (localMorph > 0) {
          isGlyph = glyph[n]
          const glyphPower = isGlyph ? 0.98 : 0.015
          power = power * (1 - localMorph) + glyphPower * localMorph
          if (press > 0) {
            power += (isGlyph ? 0.35 : 0.05) * pressMorph
            if (power > 1) power = 1
          }
          if (!isGlyph) {
            power += nonGlyphCursorBoost
            if (power > 1) power = 1
          }
        }
        power = clamp01(power)
        powerArr[n] = power

        const floor = ROW_IDLE_ALPHA[row] * floorScale
        const fresh = hasFresh ? clamp01(freshArr[n]) : 1
        let alpha
        if (power === 0) {
          alpha = floor * mask
        } else if (fresh >= 0.9999) {
          alpha = (floor + (full - floor) * fastPow09(power)) * mask
        } else {
          const curve = 0.9 * (1.4 - 0.4 * fresh)
          alpha = (floor + (full - floor) * Math.pow(power, curve)) * mask
        }
        if (alpha < 0.009) continue

        const radiusBase = power === 0 ? idleRadius : idleRadius + radiusGain * fastPow06(power)
        const freshScale = hasFresh && power > 0.03 && fresh < 0.9999
          ? 1 + ((0.82 + 0.18 * fresh) - 1) * smooth01((power - 0.03) / 0.17)
          : 1
        const radius = radiusBase * freshScale * pressRadiusScale
        const p2 = power * power
        const rawBright = p2 * 1.15 * brightHoverBoost
        const bright = (rawBright < 0.97 ? rawBright : 0.97) * (hasFresh ? (0.34 + 0.66 * fresh) : 1)
        let warning = localMorph * (isGlyph ? 0.88 : 0.10) + cursor * 0.22 + cancelWarningBase
        if (warning > 0.92) warning = 0.92

        let r = baseR + dR * bright
        let g = baseG + dG * bright
        let b = baseB + dB * bright
        if (warning > 0) {
          r += ((amberR0 + amberDR * bright) - r) * warning
          g += ((amberG0 + amberDG * bright) - g) * warning
          b += ((amberB0 + amberDB * bright) - b) * warning
        }

        const haloAlpha = 0.11 * p2 * mask * haloHoverBoost
        dotX[count] = x
        dotY[count] = ROW_Y[row]
        dotR[count] = radius
        dotCr[count] = r
        dotCg[count] = g
        dotCb[count] = b
        dotCa[count] = alpha
        dotHa[count] = haloAlpha >= 0.002 ? haloAlpha : 0
        count++
      }
    }

    this._dotCount = count
    return count
  }

  paint(cr, width, height, model, hover = 0, exit = 0, options = null) {
    const count = this.prepareDots(width, height, model, hover, exit, options)
    if (count === 0) return 0

    const dotX = this._dotX
    const dotY = this._dotY
    const dotR = this._dotR
    const dotCr = this._dotCr
    const dotCg = this._dotCg
    const dotCb = this._dotCb
    const dotCa = this._dotCa
    const dotHa = this._dotHa

    for (let i = 0; i < count; i++) {
      const x = dotX[i]
      const y = dotY[i]
      const radius = dotR[i]
      const r = dotCr[i]
      const g = dotCg[i]
      const b = dotCb[i]
      const haloAlpha = dotHa[i]
      if (haloAlpha > 0) {
        cr.setSourceRGBA(r, g, b, haloAlpha)
        cr.arc(x, y, radius * 1.7, 0, TAU)
        cr.fill()
      }
      cr.setSourceRGBA(r, g, b, dotCa[i])
      cr.arc(x, y, radius, 0, TAU)
      cr.fill()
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
    this._tempPool = [createGridShell(), createGridShell()]
    this._tempIndex = 0
    this._activeGrid = null
    this._lastTime = null
    this._dotCap = 0
    this._dotCount = 0
    this._dotX = this._dotY = this._dotR = null
    this._dotCr = this._dotCg = this._dotCb = this._dotCa = this._dotHa = null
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
