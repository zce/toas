// Headless tests for Wayland text-delivery policy, terminal detection,
// virtual-keyboard key release safety, focus guards, and clipboard restore.
import {
  deliverText,
  isTerminalWindow,
  KEY_INSERT,
  KEY_LEFTCTRL,
  KEY_LEFTSHIFT,
  KEY_V,
  pasteKeysFor,
  pressAndReleaseKeys,
  selectOutputMethod
} from '../host/output-policy.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

function fakeWindow({ wmClass = '', instance = '', appId = '', sandboxId = '', title = '' } = {}) {
  return {
    get_wm_class: () => wmClass,
    get_wm_class_instance: () => instance,
    get_gtk_application_id: () => appId,
    get_sandboxed_app_id: () => sandboxId,
    get_title: () => title
  }
}

test('isTerminalWindow recognizes standalone terminals and ignores titles', () => {
  expectEqual(isTerminalWindow(fakeWindow({ appId: 'org.gnome.Ptyxis' })), true)
  expectEqual(isTerminalWindow(fakeWindow({ wmClass: 'com.mitchellh.ghostty' })), true)
  expectEqual(isTerminalWindow(fakeWindow({ appId: 'org.gnome.Console' })), true)
  expectEqual(isTerminalWindow(fakeWindow({ wmClass: 'Alacritty' })), true)
  expectEqual(isTerminalWindow(fakeWindow({ sandboxId: 'org.wezfurlong.wezterm' })), true)

  // Window title alone must not classify an editor as a standalone terminal.
  expectEqual(isTerminalWindow(fakeWindow({ appId: 'org.gnome.TextEditor', title: 'terminal notes' })), false)
  expectEqual(isTerminalWindow(fakeWindow({ wmClass: 'code', title: 'Terminal — bash' })), false)
  expectEqual(isTerminalWindow(null), false)
})

test('selectOutputMethod keeps multiline terminal output on clipboard paste', () => {
  expectEqual(selectOutputMethod({ text: 'hello', autoPaste: true, directInputAvailable: true, terminal: false }), 'direct')
  expectEqual(selectOutputMethod({ text: 'a\nb', autoPaste: true, directInputAvailable: true, terminal: false }), 'direct')
  expectEqual(selectOutputMethod({ text: 'hello', autoPaste: true, directInputAvailable: true, terminal: true }), 'direct')
  expectEqual(selectOutputMethod({ text: 'a\nb', autoPaste: true, directInputAvailable: true, terminal: true }), 'clipboard')
  expectEqual(selectOutputMethod({ text: 'a\rb', autoPaste: true, directInputAvailable: true, terminal: true }), 'clipboard')
  expectEqual(selectOutputMethod({ text: 'hello', autoPaste: true, directInputAvailable: false, terminal: false }), 'clipboard')
  expectEqual(selectOutputMethod({ text: 'hello', autoPaste: false, directInputAvailable: true, terminal: false }), 'clipboard')
})

test('pasteKeysFor selects Ctrl+Shift+V for terminals and Shift+Insert elsewhere', () => {
  expectEqual(pasteKeysFor(true), [KEY_LEFTCTRL, KEY_LEFTSHIFT, KEY_V])
  expectEqual(pasteKeysFor(false), [KEY_LEFTSHIFT, KEY_INSERT])
})

test('pressAndReleaseKeys releases every pressed key in reverse even when a press throws', () => {
  const events = []
  const keyboard = {
    notify_key: (_time, key, state) => {
      events.push([key, state])
      if (key === KEY_LEFTSHIFT && state === 'down') {
        throw new Error('compositor rejected modifier')
      }
    }
  }

  let caught = null
  try {
    pressAndReleaseKeys(keyboard, [KEY_LEFTCTRL, KEY_LEFTSHIFT, KEY_V], () => 1, 'down', 'up')
  } catch (error) {
    caught = error
  }

  expectTruthy(caught)
  expectEqual(caught.message, 'compositor rejected modifier')
  expectEqual(events, [
    [KEY_LEFTCTRL, 'down'],
    [KEY_LEFTSHIFT, 'down'],
    [KEY_LEFTSHIFT, 'up'],
    [KEY_LEFTCTRL, 'up']
  ])
})

function makeDeliveryHarness(overrides = {}) {
  const log = []
  let clipboard = overrides.initialClipboard ?? 'previous'
  let targetMatches = overrides.targetMatches ?? true
  let cancelled = false

  const ctx = {
    text: 'delivered text',
    autoPaste: true,
    restoreClipboard: true,
    directInputAvailable: false,
    terminal: false,
    targetMatches: () => (typeof targetMatches === 'function' ? targetMatches() : targetMatches),
    hasClipboard: () => true,
    isCancelled: () => cancelled,
    commitDirect: text => {
      log.push(`direct:${text}`)
      return overrides.commitDirectResult ?? true
    },
    getClipboardText: async () => {
      log.push('get-clipboard')
      return overrides.readClipboard ? overrides.readClipboard(clipboard) : clipboard
    },
    setClipboardText: text => {
      log.push(`set-clipboard:${text}`)
      clipboard = text
    },
    pasteShortcut: () => {
      log.push('paste')
      if (overrides.pasteError) throw overrides.pasteError
    },
    clearTarget: () => { log.push('clear-target') },
    delay: async ms => {
      log.push(`delay:${ms}`)
      overrides.onDelay?.(value => { clipboard = value }, () => { cancelled = true })
    },
    ...overrides.raw
  }

  return { ctx, log, getClipboard: () => clipboard, setTargetMatches: value => { targetMatches = value }, cancel: () => { cancelled = true } }
}

test('deliverText skips empty text and uses direct input when available', async () => {
  const empty = makeDeliveryHarness()
  expectEqual(await deliverText({ ...empty.ctx, text: '   ' }), { mode: 'none' })
  expectEqual(empty.log, [])

  const direct = makeDeliveryHarness({ raw: { directInputAvailable: true } })
  expectEqual(await deliverText(direct.ctx), { mode: 'inserted' })
  expectEqual(direct.log, ['direct:delivered text', 'clear-target'])
})

test('deliverText copies without reading or pasting when autoPaste is off', async () => {
  const harness = makeDeliveryHarness({ raw: { autoPaste: false } })
  const result = await deliverText(harness.ctx)
  expectEqual(result, { mode: 'copied' })
  expectEqual(harness.getClipboard(), 'delivered text')
  expectEqual(harness.log, ['set-clipboard:delivered text', 'clear-target'])
})

test('deliverText refuses to paste if focus leaves the captured target window', async () => {
  // Mismatch before reading clipboard
  const before = makeDeliveryHarness({ targetMatches: false })
  expectEqual(await deliverText(before.ctx), { mode: 'copied', reason: 'focus-mismatch' })
  expectEqual(before.log.includes('paste'), false)

  // Mismatch after reading original clipboard and writing text
  let checks = 0
  const during = makeDeliveryHarness({ targetMatches: () => ++checks <= 1 })
  expectEqual(await deliverText(during.ctx), { mode: 'copied', reason: 'focus-mismatch' })
  expectEqual(during.log.includes('paste'), false)

  // Mismatch after clipboard verification
  let verifyChecks = 0
  const afterVerify = makeDeliveryHarness({ targetMatches: () => ++verifyChecks <= 2 })
  expectEqual(await deliverText(afterVerify.ctx), { mode: 'copied', reason: 'focus-mismatch' })
  expectEqual(afterVerify.log.includes('paste'), false)
})

test('deliverText confirms clipboard, handles paste failure, and restores previous text safely', async () => {
  const failedConfirm = makeDeliveryHarness({ readClipboard: () => 'stale-value' })
  let caught = null
  try {
    await deliverText(failedConfirm.ctx)
  } catch (error) {
    caught = error
  }
  expectEqual(caught?.message, 'Clipboard update could not be confirmed')
  expectEqual(failedConfirm.log.includes('paste'), false)

  const pasteFailed = makeDeliveryHarness({ pasteError: new Error('no virtual keyboard') })
  expectEqual(await deliverText(pasteFailed.ctx), { mode: 'copied', reason: 'paste-unavailable' })
  expectEqual(pasteFailed.log.includes('delay:1000'), false)

  const restored = makeDeliveryHarness({ initialClipboard: 'original' })
  expectEqual(await deliverText(restored.ctx), { mode: 'inserted' })
  expectEqual(restored.getClipboard(), 'original')
  expectEqual(restored.log.includes('delay:1000'), true)

  // If the user copies something else during the restore delay, do not clobber it.
  const overwritten = makeDeliveryHarness({
    initialClipboard: 'original',
    onDelay: setClip => setClip('user-copied-elsewhere')
  })
  expectEqual(await deliverText(overwritten.ctx), { mode: 'inserted' })
  expectEqual(overwritten.getClipboard(), 'user-copied-elsewhere')
})

await run()
