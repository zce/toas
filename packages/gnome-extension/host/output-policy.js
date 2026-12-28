// Pure text-delivery policy and state machine (no GNOME Shell imports so all
// safety checks run headless in CI).

// EVDEV hardware keycodes from <linux/input-event-codes.h>.
export const KEY_LEFTCTRL = 29
export const KEY_LEFTSHIFT = 42
export const KEY_V = 47
export const KEY_INSERT = 110

// Window classes of standalone terminals, matched case-insensitively against
// WM identifiers. IDE-embedded terminals do not honor these hints.
const TERMINAL_PATTERN = /ptyxis|ghostty|gnome-terminal|kgx|console|konsole|alacritty|kitty|wezterm|foot|tilix/i

export function isTerminalWindow(window) {
  if (!window) return false
  const wmClass = window.get_wm_class?.()
  if (wmClass && TERMINAL_PATTERN.test(wmClass)) return true
  const wmInstance = window.get_wm_class_instance?.()
  if (wmInstance && TERMINAL_PATTERN.test(wmInstance)) return true
  const appId = window.get_gtk_application_id?.()
  if (appId && TERMINAL_PATTERN.test(appId)) return true
  const sandboxId = window.get_sandboxed_app_id?.()
  return Boolean(sandboxId && TERMINAL_PATTERN.test(sandboxId))
}

// Multiline terminal output stays on the paste path to preserve terminal paste semantics.
export function selectOutputMethod({ text, autoPaste, directInputAvailable, terminal = false }) {
  const multilineTerminal = terminal && (text.includes('\n') || text.includes('\r'))
  return autoPaste && directInputAvailable && !multilineTerminal ? 'direct' : 'clipboard'
}

export function pasteKeysFor(terminal) {
  return terminal ? [KEY_LEFTCTRL, KEY_LEFTSHIFT, KEY_V] : [KEY_LEFTSHIFT, KEY_INSERT]
}

// Presses every key in order and always releases every pressed key in reverse
// order, even if an intermediate press throws.
export function pressAndReleaseKeys(keyboard, keys, now, pressedState, releasedState) {
  const held = []
  let failure = null
  try {
    for (const key of keys) {
      held.push(key)
      keyboard.notify_key(now(), key, pressedState)
    }
  } catch (error) {
    failure = error
  }
  for (let i = held.length - 1; i >= 0; i--) {
    try {
      keyboard.notify_key(now(), held[i], releasedState)
    } catch (error) {
      failure ??= error
    }
  }
  if (failure) throw failure
}

// Delivers text via direct input when available, or clipboard + paste shortcut,
// redirecting to clipboard-only if focus leaves the captured target window.
export async function deliverText({
  text,
  autoPaste,
  restoreClipboard,
  directInputAvailable,
  terminal,
  targetMatches,
  hasClipboard,
  isCancelled,
  commitDirect,
  getClipboardText,
  setClipboardText,
  pasteShortcut,
  clearTarget,
  delay
}) {
  if (!text?.trim()) return { mode: 'none' }

  if (autoPaste && targetMatches()) {
    const method = selectOutputMethod({ text, autoPaste, directInputAvailable, terminal })
    if (method === 'direct' && commitDirect(text)) {
      clearTarget()
      return { mode: 'inserted' }
    }
  }

  if (isCancelled() || !hasClipboard()) return { mode: 'cancelled' }

  if (!autoPaste || !targetMatches()) {
    setClipboardText(text)
    clearTarget()
    return autoPaste ? { mode: 'copied', reason: 'focus-mismatch' } : { mode: 'copied' }
  }

  const originalText = restoreClipboard ? await getClipboardText() : null
  if (isCancelled() || !hasClipboard()) return { mode: 'cancelled' }

  setClipboardText(text)
  if (isCancelled() || !hasClipboard()) return { mode: 'cancelled' }

  if (!targetMatches()) {
    clearTarget()
    return { mode: 'copied', reason: 'focus-mismatch' }
  }

  if (await getClipboardText() !== text) {
    clearTarget()
    throw new Error('Clipboard update could not be confirmed')
  }
  if (isCancelled() || !hasClipboard()) return { mode: 'cancelled' }
  if (!targetMatches()) {
    clearTarget()
    return { mode: 'copied', reason: 'focus-mismatch' }
  }

  try {
    pasteShortcut()
  } catch (error) {
    console.warn(`[toas] Could not paste automatically: ${error.message}`)
    clearTarget()
    return { mode: 'copied', reason: 'paste-unavailable' }
  }
  clearTarget()

  if (restoreClipboard && originalText !== null && originalText !== text) {
    await delay(1000)
    if (isCancelled() || !hasClipboard()) return { mode: 'cancelled' }
    if (await getClipboardText() === text) {
      setClipboardText(originalText)
    }
  }

  return { mode: 'inserted' }
}
