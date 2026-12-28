// Overlay presenter state machine against a fake view.

import { ToasOverlayPresenter } from '../ui/overlay-presenter.js'
import { expectEqual, run, test } from './harness.js'

class FakeOverlayView {
  constructor() {
    this.renders = []
    this.modes = []
    this.privateFlags = []
    this.monitors = []
    this.hideCalls = 0
    this.showCalls = 0
    this.resetCalls = 0
    this.destroyed = 0
    this.themes = []
  }
  render(state, message) { this.renders.push({ state, message }) }
  setMode(mode) { this.modes.push(mode) }
  show() { this.showCalls++ }
  hide() { this.hideCalls++ }
  setLevel(level) { this.level = level }
  resetLevels() { this.resetCalls++ }
  setPrivate(enabled) { this.privateFlags.push(enabled) }
  setMonitor(index) { this.monitors.push(index) }
  setHudTheme(id) { this.themes.push(id) }
  setOnCancelRequested(handler) { this.onCancelRequested = handler }
  destroy() { this.destroyed++ }
}

const flushAsync = ms => new Promise(resolve => setTimeout(resolve, ms))

test('idle hides the overlay, preserves mode for fade-out, and clears pending error timers', () => {
  const view = new FakeOverlayView()
  const presenter = new ToasOverlayPresenter({ view })
  presenter.render('transcribing')
  presenter.render('idle')
  expectEqual(view.modes, ['busy'])
  expectEqual(view.hideCalls, 1)

  presenter.render('error', 'boom')
  presenter.render('idle')
  expectEqual(presenter._timer, null)
  presenter.destroy()
})

test('unknown states hide instead of showing an empty overlay', () => {
  const view = new FakeOverlayView()
  const presenter = new ToasOverlayPresenter({ view })

  presenter.render('unknown')
  expectEqual(view.renders, [])
  expectEqual(view.modes, [])
  expectEqual(view.showCalls, 0)
  expectEqual(view.hideCalls, 1)
  presenter.destroy()
})

test('error schedules one auto-hide unless superseded by a newer state or destroy', async () => {
  const view = new FakeOverlayView()
  const presenter = new ToasOverlayPresenter({ view, hideDelay: 25 })

  presenter.render('error', 'broken')
  expectEqual(view.hideCalls, 0)
  await flushAsync(50)
  expectEqual(view.hideCalls, 1)

  presenter.render('error', 'broken')
  presenter.render('transcribing')
  await flushAsync(50)
  expectEqual(view.hideCalls, 1)

  presenter.render('error', 'broken')
  presenter.destroy()
  expectEqual(view.destroyed, 1)
  await flushAsync(50)
  expectEqual(view.hideCalls, 1)
})

test('busy states emit truthful stage labels and private mode delegates cleanly', () => {
  const view = new FakeOverlayView()
  const presenter = new ToasOverlayPresenter({ view })

  for (const state of ['transcribing', 'refining', 'outputting', 'copying']) {
    presenter.render(state)
  }
  expectEqual(view.renders, [
    { state: 'transcribing', message: 'Transcribing…' },
    { state: 'refining', message: 'Refining…' },
    { state: 'outputting', message: 'Inserting…' },
    { state: 'copying', message: 'Copying…' }
  ])
  expectEqual(view.modes, ['busy', 'busy', 'busy', 'busy'])

  presenter.setPrivate(true)
  presenter.setPrivate(false)
  expectEqual(view.privateFlags, [true, false])

  presenter.setMonitor(2)
  expectEqual(view.monitors, [2])
  presenter.setHudTheme('ribbon')
  presenter.setHudTheme('unknown')
  expectEqual(view.themes, ['ribbon', 'unknown'])
  presenter.destroy()
})

await run()
