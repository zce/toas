import {
  MatrixSignal,
  MatrixRenderer,
  MatrixHoverIntent,
  AutoLevel,
  processingPatternForState,
  loudness,
  HUD_HEIGHT,
  HUD_RECORD_WIDTH,
  HUD_PROCESS_WIDTH,
  HUD_EXIT_WIDTH,
  RECORD_WIDTH,
  PROCESS_WIDTH,
  MATRIX_HEIGHT,
  MATRIX_STEP
} from '../ui/matrix-hud.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

const ctx = () => {
  const dots = []
  let color = []
  let scale = 1
  let tx = 0
  let ty = 0

  return {
    dots,
    setSourceRGBA: (...values) => { color = values },
    arc: (x, y, r) => dots.push({ x: x * scale + tx, y: y * scale + ty, r: r * scale, color }),
    fill() {},
    scale(x, y) {
      expectEqual(x, y, 'dot circles must not be stretched')
      scale *= x
    },
    translate(x, y) {
      tx += x * scale
      ty += y * scale
    }
  }
}

const speech = t => .02 * (.55 + .45 * Math.abs(Math.sin(t * 8)))

function record(s, seconds, rms = speech, mode = 'recording', reduced = false) {
  for (let t = 0; t < seconds - 1e-9; t += .1) {
    s.pushRms(typeof rms === 'function' ? rms(t) : rms)
    s.advance(.1, mode, reduced)
  }
}

function advanceFor(s, seconds, mode, reduced = false) {
  for (let t = 0; t < seconds - 1e-9; t += .1) {
    s.advance(Math.min(.1, seconds - t), mode, reduced)
  }
}

const signal = () => {
  const s = new MatrixSignal()
  record(s, 1.8)
  return s
}

const amber = drawing => drawing.dots.filter(dot => dot.color[0] > dot.color[2] && dot.color[3] > .2)
const powerSum = grid => grid.power.reduce((sum, value) => sum + value, 0)
const powerAt = (grid, col, row) => grid.power[col * 11 + row]
const maxHead = grid => Math.max(...grid.head[0], ...grid.head[1])

test('auto level keeps room noise silent while soft and loud speech light the field', () => {
  const room = new MatrixSignal()
  record(room, 1.8, .0006)
  expectEqual(room.level, 0)

  const soft = new MatrixSignal()
  record(soft, 1.8, .008)
  expectTruthy(soft.level > .2, 'quiet speech must still light the field')

  const normal = new MatrixSignal()
  record(normal, 1.8)
  expectTruthy(normal.level > .6 && normal.level <= 1)

  const loud = new MatrixSignal()
  record(loud, 1.8, .05)
  expectTruthy(loud.level > .6 && loud.level <= 1)

  expectTruthy(loud.traces[0].amplitude >= soft.traces[0].amplitude)

  const meter = new AutoLevel()
  expectEqual(meter.level(loudness(.0006)), 0)
  meter.step(-20, .1)
  expectTruthy(meter.peak > -30, 'meter state must change before reset is checked')
  meter.reset()
  expectEqual(meter.peak, -30)
  expectEqual(meter.room, -55)
})

test('recording draws a bounded braided trace that follows the voice and settles in silence', () => {
  const s = signal()
  const r = new MatrixRenderer()
  const drawing = ctx()
  const painted = r.paint(drawing, RECORD_WIDTH, MATRIX_HEIGHT, s)
  const grid = r._grid(RECORD_WIDTH)

  expectTruthy(painted > 350)
  expectTruthy(drawing.dots.every(dot => dot.r > 0 && dot.color[3] >= 0 && dot.color[3] <= 1))
  expectTruthy(s.traces[0].amplitude > .5)
  expectTruthy(s.traces[1].amplitude > .3 && s.traces[1].amplitude < s.traces[0].amplitude)

  let upper = 0
  let lower = 0
  let maxRow = 0
  for (let col = 0; col < grid.cols; col++) {
    for (let row = 0; row < 11; row++) {
      if (powerAt(grid, col, row) > .35) {
        maxRow = Math.max(maxRow, Math.abs(row - 5))
        if (row < 5) upper++
        if (row > 5) lower++
      }
    }
  }
  expectTruthy(upper > 10 && lower > 10, 'both braided traces must be visible')
  expectTruthy(maxRow >= 2 && maxRow <= 5, 'the trace must use the field without clipping')

  const before = powerSum(grid)
  for (let i = 0; i < 30; i++) {
    s.pushRms(0)
    s.advance(.05, 'recording')
    r.paint(ctx(), RECORD_WIDTH, MATRIX_HEIGHT, s)
  }
  expectTruthy(s.traces[0].amplitude < .03)
  expectTruthy(powerSum(grid) < before * .5, 'silence must fade the trace')
})

test('voice brightness travels left to right with the trace', () => {
  const s = new MatrixSignal()
  const r = new MatrixRenderer()
  for (let i = 0; i < 12; i++) {
    s.pushRms(.0006)
    s.advance(.1, 'recording')
  }
  r.paint(ctx(), RECORD_WIDTH, MATRIX_HEIGHT, s)
  const grid = r._grid(RECORD_WIDTH)
  const zonePowers = () => {
    let left = 0
    let right = 0
    for (let col = 0; col < grid.cols; col++) {
      let sum = 0
      for (let row = 0; row < 11; row++) sum += powerAt(grid, col, row)
      if (grid.colX[col] < RECORD_WIDTH * .33) left += sum
      else if (grid.colX[col] > RECORD_WIDTH * .67) right += sum
    }
    return { left, right }
  }
  const before = zonePowers()
  for (let i = 0; i < 6; i++) {
    s.pushRms(.025)
    s.advance(.03, 'recording')
  }
  r.paint(ctx(), RECORD_WIDTH, MATRIX_HEIGHT, s)
  const after = zonePowers()
  expectTruthy(after.left > after.right * 1.5, 'a voice onset must light the left side before the right')
  expectTruthy(after.left > before.left + 5, 'voice brightness must move with the trace')
  expectTruthy(after.right < before.right + 2, 'the right side must lag behind the onset')
})

test('a new recording unfolds from the middle into the full dot field', () => {
  const s = new MatrixSignal()
  const r = new MatrixRenderer()
  s.advance(.08, 'recording')
  const early = ctx()
  r.paint(early, RECORD_WIDTH, MATRIX_HEIGHT, s)
  const grid = r._grid(RECORD_WIDTH)
  const litColumns = []
  for (let col = 0; col < grid.cols; col++) {
    let max = 0
    for (let row = 0; row < 11; row++) max = Math.max(max, powerAt(grid, col, row))
    if (max > .25) litColumns.push(grid.colX[col])
  }
  expectTruthy(litColumns.length > 0)
  expectTruthy(litColumns.every(x => Math.abs(x - RECORD_WIDTH / 2) < RECORD_WIDTH / 3))

  s.advance(.7, 'recording')
  const settled = ctx()
  r.paint(settled, RECORD_WIDTH, MATRIX_HEIGHT, s)
  expectTruthy(settled.dots.some(dot => dot.x < 15))
  expectTruthy(settled.dots.some(dot => dot.x > RECORD_WIDTH - 15))
})

test('CANCEL uses the same centered glyph cells at both widths', () => {
  const r = new MatrixRenderer()
  let previous

  for (const width of [RECORD_WIDTH, PROCESS_WIDTH]) {
    const s = new MatrixSignal()
    s.advance(.2, 'recording')
    const drawing = ctx()
    r.paint(drawing, width, MATRIX_HEIGHT, s, 1, 0, { pointer: .5 })
    const grid = r._grid(width)

    const lit = amber(drawing).sort((a, b) => a.y - b.y || a.x - b.x)
    expectEqual(lit.length, grid.glyph.reduce((sum, value) => sum + value, 0))
    expectEqual(lit.length, 63)

    const glyphCols = []
    for (let col = 0; col < grid.cols; col++) {
      if (grid.glyph.slice(col * 11, col * 11 + 11).some(Boolean)) glyphCols.push(col)
    }
    expectTruthy(glyphCols[0] > 3)
    expectTruthy(glyphCols.at(-1) < grid.cols - 4)

    const left = Math.min(...lit.map(dot => dot.x))
    const right = Math.max(...lit.map(dot => dot.x))
    const top = Math.min(...lit.map(dot => dot.y))
    const bottom = Math.max(...lit.map(dot => dot.y))
    expectTruthy(Math.abs((left + right) / 2 - width / 2) <= MATRIX_STEP / 2)
    expectEqual((top + bottom) / 2, MATRIX_HEIGHT / 2)

    const centered = lit.map(dot => [dot.x - width / 2, dot.y - MATRIX_HEIGHT / 2])
    if (previous) expectEqual(centered, previous)
    previous = centered
  }
})

test('hover reveals CANCEL outward from the pointer and press boosts the glyph', () => {
  const quiet = new MatrixSignal()
  const r = new MatrixRenderer()

  const partial = ctx()
  r.paint(partial, RECORD_WIDTH, MATRIX_HEIGHT, quiet, .35, 0, { pointer: .1 })
  const grid = r._grid(RECORD_WIDTH)
  let leftGlyph = 0
  let rightGlyph = 0
  let leftCount = 0
  let rightCount = 0
  for (let col = 0; col < grid.cols; col++) {
    for (let row = 0; row < 11; row++) {
      if (!grid.glyph[col * 11 + row]) continue
      const power = powerAt(grid, col, row)
      if (grid.colX[col] < RECORD_WIDTH / 2) {
        leftGlyph += power
        leftCount++
      } else {
        rightGlyph += power
        rightCount++
      }
    }
  }
  expectTruthy(leftGlyph / leftCount > rightGlyph / rightCount + .1, 'the glyph must assemble from the pointer side')

  const center = ctx()
  r.paint(center, RECORD_WIDTH, MATRIX_HEIGHT, quiet, .6, 0, { pointer: .5 })
  const centerCol = Math.floor(grid.cols / 2)
  expectTruthy(powerAt(grid, centerCol, 0) > powerAt(grid, 2, 0) + .05, 'the pointer must carry a visible highlight')

  const full = ctx()
  r.paint(full, RECORD_WIDTH, MATRIX_HEIGHT, quiet, 1, 0, { pointer: .5 })
  let glyphMin = 1
  let nonGlyphMax = 0
  for (let col = 0; col < grid.cols; col++) {
    for (let row = 0; row < 11; row++) {
      const power = powerAt(grid, col, row)
      if (grid.glyph[col * 11 + row]) glyphMin = Math.min(glyphMin, power)
      else nonGlyphMax = Math.max(nonGlyphMax, power)
    }
  }
  expectTruthy(glyphMin > .9, 'every glyph cell must be fully lit at full hover')
  expectTruthy(nonGlyphMax < .5, 'non-glyph cells must stay dim')

  const unpressed = ctx()
  const pressed = ctx()
  r.paint(unpressed, RECORD_WIDTH, MATRIX_HEIGHT, quiet, 1, 0, { pointer: .5 })
  r.paint(pressed, RECORD_WIDTH, MATRIX_HEIGHT, quiet, 1, 0, { pointer: .5, press: 1 })
  const avgRadius = drawing => {
    const dots = amber(drawing)
    return dots.reduce((sum, dot) => sum + dot.r, 0) / dots.length
  }
  expectTruthy(avgRadius(pressed) > avgRadius(unpressed) * 1.03)
  expectTruthy(Math.max(...amber(pressed).map(dot => dot.color[3])) > .95)
})

test('processing stages map to distinct patterns that stay active', () => {
  expectEqual(processingPatternForState('transcribing'), 'flow')
  expectEqual(processingPatternForState('refining'), 'pulse')
  expectEqual(processingPatternForState('outputting'), 'sweep')
  expectEqual(processingPatternForState('copying'), 'sweep')
  expectEqual(processingPatternForState('recording'), null)
  expectEqual(processingPatternForState('error'), null)
  expectEqual(processingPatternForState('idle'), null)

  const maps = {}
  for (const kind of ['flow', 'pulse', 'sweep']) {
    for (const seconds of [.12, .3, .55, .9]) {
      const s = new MatrixSignal()
      record(s, 1)
      s.setProcessingPattern(kind)
      advanceFor(s, seconds, 'busy')
      const r = new MatrixRenderer()
      r.paint(ctx(), PROCESS_WIDTH, MATRIX_HEIGHT, s)
      const grid = r._grid(PROCESS_WIDTH)
      const sum = powerSum(grid)
      if (seconds === .55) maps[kind] = Array.from(grid.power)
      expectTruthy(sum > 10, kind + ' must remain active at ' + seconds + 's')
      expectTruthy(Math.max(...grid.power) > .8, kind + ' must keep a bright accent at ' + seconds + 's')
    }
  }

  const diff = (a, b) => a.reduce((sum, value, index) => sum + Math.abs(value - b[index]), 0)
  expectTruthy(diff(maps.flow, maps.pulse) > 20)
  expectTruthy(diff(maps.flow, maps.sweep) > 20)
  expectTruthy(diff(maps.pulse, maps.sweep) > 20)

  const s = new MatrixSignal()
  record(s, 1)
  s.setProcessingPattern('flow')
  advanceFor(s, .4, 'busy')
  expectTruthy(s.elapsed > .3)
  s.setProcessingPattern('pulse')
  expectTruthy(s.elapsed < .05, 'switching processing pattern restarts its entry')
  s.setProcessingPattern(null)
  s.setProcessingPattern('unknown')
  expectEqual(s.processingPattern, 'pulse')
  expectEqual(s.elapsed, 0)
})

test('completion exit dims uniformly while cancel dims and turns amber', () => {
  const s = new MatrixSignal()
  record(s, 1)
  s.setProcessingPattern('flow')
  advanceFor(s, .6, 'busy')
  const r = new MatrixRenderer()
  r.paint(ctx(), PROCESS_WIDTH, MATRIX_HEIGHT, s)
  const grid = r._grid(PROCESS_WIDTH)
  const basePower = powerSum(grid)

  r.paint(ctx(), PROCESS_WIDTH, MATRIX_HEIGHT, s, 0, .55, { cancel: false })
  let center = 0
  let edge = 0
  for (let col = 0; col < grid.cols; col++) {
    const distance = Math.abs(grid.colX[col] - PROCESS_WIDTH / 2)
    for (let row = 0; row < 11; row++) {
      const power = powerAt(grid, col, row)
      if (distance < 12) center += power
      if (distance > 45) edge += power
    }
  }
  expectTruthy(center > 0, 'completion exit must fade in place instead of clearing from the middle')
  expectTruthy(edge > 0)
  expectTruthy(powerSum(grid) < basePower, 'completion exit must dim')
  expectTruthy(powerSum(grid) > basePower * .25, 'completion exit must keep the uniform fade')

  r.paint(ctx(), PROCESS_WIDTH, MATRIX_HEIGHT, s, 0, 1, { cancel: false })
  expectTruthy(powerSum(grid) < basePower)

  const cancelled = ctx()
  r.paint(cancelled, PROCESS_WIDTH, MATRIX_HEIGHT, s, 0, .5, { cancel: true })
  let cancelledCenter = 0
  for (let col = 0; col < grid.cols; col++) {
    if (Math.abs(grid.colX[col] - PROCESS_WIDTH / 2) >= 12) continue
    for (let row = 0; row < 11; row++) cancelledCenter += powerAt(grid, col, row)
  }
  expectTruthy(cancelledCenter > 0, 'cancel collapses in place instead of wiping')
  expectTruthy(powerSum(grid) < basePower)
  expectTruthy(amber(cancelled).length > 10, 'cancel must visibly shift to amber')
})

test('reduced motion keeps a still field that still follows the voice', () => {
  const s = new MatrixSignal()
  record(s, 1.2, speech, 'recording', true)
  const r = new MatrixRenderer()
  r.paint(ctx(), RECORD_WIDTH, MATRIX_HEIGHT, s)
  const recording = r._grid(RECORD_WIDTH)
  expectTruthy(s.carrier === 0)
  expectTruthy(s.traces[0].amplitude > .5)
  expectTruthy(powerSum(recording) > 50)

  const phases = Array.from(s.traces[0].phases)
  s.pushRms(0)
  s.advance(.6, 'recording', true)
  expectEqual(Array.from(s.traces[0].phases), phases)
  expectTruthy(s.carrier === 0)

  s.setProcessingPattern('pulse')
  advanceFor(s, .5, 'busy', true)
  r.paint(ctx(), PROCESS_WIDTH, MATRIX_HEIGHT, s)
  const working = r._grid(PROCESS_WIDTH)
  expectTruthy(powerSum(working) > 30)
  expectTruthy(powerAt(working, Math.floor(working.cols / 2), 5) > .2)
})

test('simulation is frame-rate independent', () => {
  const a = new MatrixSignal()
  const b = new MatrixSignal()
  a.pushRms(.02)
  b.pushRms(.02)
  for (let i = 0; i < 10; i++) a.advance(.1, 'recording')
  for (let i = 0; i < 100; i++) b.advance(.01, 'recording')

  expectTruthy(Math.abs(a.time - b.time) < 1e-4)
  expectTruthy(Math.abs(a.level - b.level) < 1e-4)
  expectTruthy(Math.abs(a.traces[0].amplitude - b.traces[0].amplitude) < 1e-4)
  expectTruthy(Math.abs(a.cool - b.cool) < 1e-4)
})

test('a new recording clears cached phosphor from the previous voice input', () => {
  const s = signal()
  const r = new MatrixRenderer()
  const quiet = new MatrixSignal()
  const expected = new Map()

  for (const width of [RECORD_WIDTH, PROCESS_WIDTH]) {
    r.paint(ctx(), width, MATRIX_HEIGHT, s)
    const fresh = ctx()
    new MatrixRenderer().paint(fresh, width, MATRIX_HEIGHT, quiet)
    expected.set(width, fresh.dots)

    const stale = ctx()
    r.paint(stale, width, MATRIX_HEIGHT, quiet)
    expectTruthy(JSON.stringify(stale.dots) !== JSON.stringify(fresh.dots), 'the fixture must retain a visible old trace')
  }

  r.reset()
  for (const width of [RECORD_WIDTH, PROCESS_WIDTH]) {
    const drawing = ctx()
    r.paint(drawing, width, MATRIX_HEIGHT, quiet)
    expectEqual(drawing.dots, expected.get(width))
  }

  r.paint(ctx(), 161, MATRIX_HEIGHT, s)
  expectTruthy(r.temporary !== null)
  r.clear()
  expectEqual(r.cache.size, 0)
  expectEqual(r.temporary, null)
  expectEqual(r._activeGrid, null)
})

test('width transitions transplant phosphor from the active frame instead of a stale temporary grid', () => {
  const s = new MatrixSignal()
  const r = new MatrixRenderer()
  record(s, .3)
  r.paint(ctx(), 163, MATRIX_HEIGHT, s)
  expectTruthy(maxHead(r.temporary) > .25, 'the entry beam must leave visible phosphor')

  record(s, 5, .0006)
  r.paint(ctx(), RECORD_WIDTH, MATRIX_HEIGHT, s)
  const settled = r._grid(RECORD_WIDTH)
  const baseline = maxHead(settled)

  r.paint(ctx(), 161, MATRIX_HEIGHT, s)
  expectEqual(r.temporary.width, 161)
  expectTruthy(maxHead(r.temporary) <= baseline + .02, 'narrowing must not revive an old temporary frame')

  const lit = signal()
  const live = new MatrixRenderer()
  live.paint(ctx(), RECORD_WIDTH, MATRIX_HEIGHT, lit)
  const sourceTail = Math.max(...live._grid(RECORD_WIDTH).tail[0])
  const narrowed = live._grid(161, true)
  expectTruthy(Math.max(...narrowed.tail[0]) >= sourceTail - 1e-6, 'transplant must carry the active tail into a narrowed grid')

  lit.pushRms(0)
  lit.advance(.03, 'recording')
  live.paint(ctx(), 161, MATRIX_HEIGHT, lit)
  expectTruthy(Math.max(...live.temporary.tail[0]) > .25, 'narrowing must keep active tail phosphor from the previous frame')
})

test('private mode uses a distinct violet palette while cancel stays amber', () => {
  const s = signal()
  const r = new MatrixRenderer()
  const normal = ctx()
  const privateDrawing = ctx()
  r.paint(normal, RECORD_WIDTH, MATRIX_HEIGHT, s)
  r.paint(privateDrawing, RECORD_WIDTH, MATRIX_HEIGHT, s, 0, 0, { private: true })

  const tint = drawing => {
    let red = 0
    let green = 0
    let blue = 0
    for (const dot of drawing.dots) {
      const alpha = dot.color[3]
      if (alpha < .02) continue
      red += dot.color[0] * alpha
      green += dot.color[1] * alpha
      blue += dot.color[2] * alpha
    }
    return { red: red / blue, green: green / blue }
  }
  const normalTint = tint(normal)
  const privateTint = tint(privateDrawing)
  expectTruthy(privateTint.red > normalTint.red + .08, 'private recording must shift toward violet')
  expectTruthy(privateTint.green < normalTint.green - .02, 'private recording must not stay blue/cyan')

  const busy = signal()
  busy.setProcessingPattern('flow')
  advanceFor(busy, .5, 'busy')
  const busyNormal = ctx()
  const busyPrivate = ctx()
  r.paint(busyNormal, PROCESS_WIDTH, MATRIX_HEIGHT, busy)
  r.paint(busyPrivate, PROCESS_WIDTH, MATRIX_HEIGHT, busy, 0, 0, { private: true })
  const busyNormalTint = tint(busyNormal)
  const busyPrivateTint = tint(busyPrivate)
  expectTruthy(busyPrivateTint.red > busyNormalTint.red + .08, 'private processing must shift toward violet')
  expectTruthy(busyPrivateTint.green < busyNormalTint.green - .02, 'private processing must not stay blue/cyan')

  const hovered = ctx()
  r.paint(hovered, RECORD_WIDTH, MATRIX_HEIGHT, s, 1, 0, { pointer: .5, cancel: false, private: true })
  expectTruthy(amber(hovered).length > 10, 'hover CANCEL must remain amber in private mode')

  const cancelled = ctx()
  r.paint(cancelled, RECORD_WIDTH, MATRIX_HEIGHT, s, 0, .5, { pointer: .5, cancel: true, private: true })
  expectTruthy(amber(cancelled).length > 10, 'cancel exit must remain amber in private mode')
})

test('non-finite rms, zero/negative steps, and empty surfaces stay finite', () => {
  const s = new MatrixSignal()
  for (const value of [NaN, Infinity, -1]) s.pushRms(value)
  for (const dt of [0, -1, NaN]) s.advance(dt, 'recording')
  expectTruthy(Number.isFinite(s.time) && Number.isFinite(s.level) && Number.isFinite(s.pending))

  s.pushRms(.02)
  s.advance(.1, 'recording')
  const r = new MatrixRenderer()
  expectEqual(r.paint(ctx(), 0, MATRIX_HEIGHT, s), 0)
  expectEqual(r.paint(ctx(), RECORD_WIDTH, 0, s), 0)
  expectEqual(r.paint(ctx(), Infinity, MATRIX_HEIGHT, s), 0)
  expectEqual(r.paintSurface(ctx(), 0, HUD_HEIGHT, s), 0)
  expectEqual(r.paintSurface(ctx(), Infinity, HUD_HEIGHT, s), 0)

  const drawing = ctx()
  expectTruthy(r.paint(drawing, RECORD_WIDTH, MATRIX_HEIGHT, s) > 0)
  expectTruthy(drawing.dots.every(dot => Number.isFinite(dot.x) && Number.isFinite(dot.y) && Number.isFinite(dot.r) && dot.color.every(Number.isFinite)))
  expectTruthy(Array.from(r._grid(RECORD_WIDTH).power).every(Number.isFinite))
})

test('compact surfaces preserve integer bounds, dot counts, spacing and centered grid geometry', () => {
  expectEqual(Number.isInteger(HUD_RECORD_WIDTH), true)
  expectEqual(Number.isInteger(HUD_PROCESS_WIDTH), true)
  expectEqual(Number.isInteger(HUD_HEIGHT), true)
  expectEqual(Number.isInteger(HUD_EXIT_WIDTH), true)
  const scale = HUD_HEIGHT / MATRIX_HEIGHT
  expectEqual(Math.round(HUD_RECORD_WIDTH / scale), RECORD_WIDTH)
  expectEqual(Math.round(HUD_PROCESS_WIDTH / scale), PROCESS_WIDTH)
  expectEqual(Math.round(HUD_EXIT_WIDTH / scale), 46)

  const s = signal()
  const oneX = ctx()
  const twoX = ctx()
  expectEqual(
    new MatrixRenderer().paintSurface(oneX, HUD_RECORD_WIDTH, HUD_HEIGHT, s, 1),
    new MatrixRenderer().paintSurface(twoX, HUD_RECORD_WIDTH * 2, HUD_HEIGHT * 2, s, 1)
  )

  for (const [width, designWidth] of [[HUD_RECORD_WIDTH, RECORD_WIDTH], [HUD_PROCESS_WIDTH, PROCESS_WIDTH]]) {
    const r = new MatrixRenderer()
    const original = ctx()
    const compact = ctx()
    r.paint(original, designWidth, MATRIX_HEIGHT, s, 1)
    r.paintSurface(compact, width, HUD_HEIGHT, s, 1)

    expectEqual(compact.dots.length, original.dots.length)
    const offset = (width - designWidth * scale) / 2
    for (let i = 0; i < original.dots.length; i++) {
      expectTruthy(Math.abs(compact.dots[i].x - (original.dots[i].x * scale + offset)) < .00001)
      expectTruthy(Math.abs(compact.dots[i].y - (original.dots[i].y * scale)) < .00001)
      expectTruthy(Math.abs(compact.dots[i].r - (original.dots[i].r * scale)) < .00001)
    }
    const xs = compact.dots.map(dot => dot.x)
    expectTruthy(Math.abs(Math.min(...xs) + Math.max(...xs) - width) < .00001)
  }
})

test('compact transition widths keep the dot field centered and inside the surface', () => {
  const s = signal()
  const r = new MatrixRenderer()

  for (let width = HUD_HEIGHT; width <= HUD_RECORD_WIDTH; width++) {
    const cr = ctx()
    r.paintSurface(cr, width, HUD_HEIGHT, s)
    expectTruthy(cr.dots.every(dot => dot.x >= 0 && dot.x <= width && dot.y >= 0 && dot.y <= HUD_HEIGHT))
    const xs = cr.dots.map(dot => dot.x)
    expectTruthy(Math.abs(Math.min(...xs) + Math.max(...xs) - width) < .00001)
  }
})

test('pointer cancel intent requires movement and reset clears voice state', () => {
  const m = new MatrixHoverIntent()
  m.reset(100, 200)
  m.move(101, 200)
  expectEqual(m.active, false)

  m.move(105, 200)
  expectEqual(m.active, true)

  m.reset(105, 200)
  m.move(105, 200)
  expectEqual(m.active, false)

  m.reset()
  m.move(10, 10)
  expectEqual(m.active, false)

  const initialPhases = Array.from(new MatrixSignal().traces[0].phases)
  const s = signal()
  expectTruthy(s.time > 0)
  expectTruthy(s.traces[0].history.some(value => value > 0))
  s.setProcessingPattern('pulse')
  s.advance(.1, 'busy')
  expectTruthy(s.elapsed > 0)
  s.reset()
  expectEqual(s.time, 0)
  expectEqual(s.elapsed, 0)
  expectEqual(s.level, 0)
  expectEqual(s.live, 0)
  expectEqual(s.cool, 0)
  expectEqual(s.stage, 'recording')
  expectEqual(s.processingPattern, 'flow')
  expectEqual(Array.from(s.traces[0].phases), initialPhases)
  expectTruthy(s.traces[0].history.every(value => value === 0))
})

await run()
