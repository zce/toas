import { expectEqual, run, test } from './harness.js'
import {
  PANEL_POSITION_VALUES,
  resolvePanelPlacement
} from '../ui/panel-placement.js'

test('panel placement defaults to the right status area at index 0', () => {
  expectEqual(resolvePanelPlacement(undefined, undefined), { box: 'right', index: 0 })
  expectEqual(resolvePanelPlacement('bogus', 12), { box: 'right', index: 12 })
})

test('all panel areas accept the configured insertion index', () => {
  expectEqual(resolvePanelPlacement('left', 2), { box: 'left', index: 2 })
  expectEqual(resolvePanelPlacement('center', 0), { box: 'center', index: 0 })
  expectEqual(resolvePanelPlacement('center', 1), { box: 'center', index: 1 })
  expectEqual(resolvePanelPlacement('right', 3), { box: 'right', index: 3 })
})

test('negative and invalid indices normalize predictably', () => {
  expectEqual(resolvePanelPlacement('left', -1), { box: 'left', index: -1 })
  expectEqual(resolvePanelPlacement('center', -9), { box: 'center', index: -1 })
  expectEqual(resolvePanelPlacement('right', '2'), { box: 'right', index: 0 })
  expectEqual(PANEL_POSITION_VALUES, ['left', 'center', 'right'])
})

await run()
