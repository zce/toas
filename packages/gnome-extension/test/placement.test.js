// Overlay monitor placement and top-bar panel placement rules.

import { PANEL_POSITION_VALUES, resolvePanelPlacement } from '../ui/panel-placement.js'
import { calculateOverlayPosition, selectMonitor } from '../ui/placement.js'
import { expectEqual, run, test } from './harness.js'

const primary = { x: 0, y: 0, width: 1920, height: 1080 }
const secondary = { x: 1920, y: -120, width: 2560, height: 1440, geometry_scale: 1 }

test('target monitor selection prefers requested index and falls back to primary', () => {
  expectEqual(selectMonitor([primary, secondary], primary, 1), secondary)
  expectEqual(selectMonitor([primary], primary, 4), primary)
  expectEqual(selectMonitor([primary], primary, null), primary)
})

test('overlay position respects monitor origin and fractional device-pixel snapping', () => {
  expectEqual(calculateOverlayPosition(secondary, 400, 48, 112), { x: 3000, y: 1160 })

  const scale = 1.3333333730697632
  const monitor = { x: 2580, y: 0, width: 2580, height: 1080, geometry_scale: scale }
  const { x, y } = calculateOverlayPosition(monitor, 148, 36, 112)
  const device = [(x - monitor.x) * scale, (y - monitor.y) * scale]
  expectEqual(device.map(value => Math.round(value * 1e6) / 1e6), [1621, 1243])
})

test('panel placement normalizes box area and raw insertion indices', () => {
  expectEqual(PANEL_POSITION_VALUES, ['left', 'center', 'right'])
  expectEqual(resolvePanelPlacement(undefined, undefined), { box: 'right', index: 0 })
  expectEqual(resolvePanelPlacement('bogus', 12), { box: 'right', index: 12 })
  expectEqual(resolvePanelPlacement('left', 2), { box: 'left', index: 2 })
  expectEqual(resolvePanelPlacement('center', 1), { box: 'center', index: 1 })
  expectEqual(resolvePanelPlacement('center', -9), { box: 'center', index: -1 })
  expectEqual(resolvePanelPlacement('right', '2'), { box: 'right', index: 0 })
})

await run()
