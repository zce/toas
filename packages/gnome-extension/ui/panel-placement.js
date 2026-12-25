export const PANEL_POSITION_VALUES = ['left', 'center', 'right']
export const CLOCK_SIDE_VALUES = ['left', 'right']
export const DEFAULT_PANEL_POSITION = 'right'
export const DEFAULT_CLOCK_SIDE = 'right'

// Resolves persisted values into a concrete panel target. Unknown values fall
// back to the defaults so stale or hand-edited settings cannot break placement.
export function resolvePanelPlacement(position, clockSide) {
  const normalizedPosition = PANEL_POSITION_VALUES.includes(position)
    ? position
    : DEFAULT_PANEL_POSITION

  if (normalizedPosition !== 'center') {
    return { box: normalizedPosition, clockSide: null }
  }

  return {
    box: 'center',
    clockSide: CLOCK_SIDE_VALUES.includes(clockSide) ? clockSide : DEFAULT_CLOCK_SIDE
  }
}
