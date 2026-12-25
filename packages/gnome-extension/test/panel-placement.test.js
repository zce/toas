import { expectEqual, run, test } from './harness.js'
import {
  CLOCK_SIDE_VALUES,
  PANEL_POSITION_VALUES,
  resolvePanelPlacement
} from '../ui/panel-placement.js'

test('panel placement defaults to the right status area', () => {
  expectEqual(resolvePanelPlacement(undefined, undefined), { box: 'right', clockSide: null })
  expectEqual(resolvePanelPlacement('bogus', 'bogus'), { box: 'right', clockSide: null })
})

test('left and right placements ignore the clock side', () => {
  expectEqual(resolvePanelPlacement('left', 'left'), { box: 'left', clockSide: null })
  expectEqual(resolvePanelPlacement('right', 'right'), { box: 'right', clockSide: null })
})

test('center placement keeps the configured clock side', () => {
  expectEqual(resolvePanelPlacement('center', 'left'), { box: 'center', clockSide: 'left' })
  expectEqual(resolvePanelPlacement('center', 'right'), { box: 'center', clockSide: 'right' })
  expectEqual(resolvePanelPlacement('center', undefined), { box: 'center', clockSide: 'right' })
})

test('placement values match the persisted setting order', () => {
  expectEqual(PANEL_POSITION_VALUES, ['left', 'center', 'right'])
  expectEqual(CLOCK_SIDE_VALUES, ['left', 'right'])
})

await run()
