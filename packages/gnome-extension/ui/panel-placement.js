export const PANEL_POSITION_VALUES = ['left', 'center', 'right']
export const DEFAULT_PANEL_POSITION = 'right'
export const DEFAULT_PANEL_INDEX = 0

// Resolves persisted values into a panel target and its raw insertion index.
// Unknown position values fall back to the default; negative indices mean
// "append", matching Clutter's insert_child_at_index semantics.
export function resolvePanelPlacement(position, index) {
  const box = PANEL_POSITION_VALUES.includes(position) ? position : DEFAULT_PANEL_POSITION
  const normalizedIndex = Number.isInteger(index)
    ? (index < 0 ? -1 : index)
    : DEFAULT_PANEL_INDEX

  return { box, index: normalizedIndex }
}
