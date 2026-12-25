import GLib from 'gi://GLib'

import { expectTruthy, run, test } from './harness.js'

const root = GLib.get_current_dir()
const [, bytes] = GLib.file_get_contents(`${root}/prefs.js`)
const prefs = new TextDecoder().decode(bytes)

test('Context group is mounted beside Processing', () => {
  expectTruthy(prefs.includes('const { processingGroup, contextGroup } = buildProcessingGroups(settings, configurationBanner)'))
  expectTruthy(prefs.includes('page.add(processingGroup)'))
  expectTruthy(prefs.includes('page.add(contextGroup)'))
  expectTruthy(prefs.includes('return { processingGroup, contextGroup }'))
})

test('top bar placement controls are available in Voice Input', () => {
  expectTruthy(prefs.includes("title: 'Top bar position'"))
  expectTruthy(prefs.includes("title: 'Clock side'"))
  expectTruthy(prefs.includes("model: Gtk.StringList.new(['Left', 'Center', 'Right'])"))
  expectTruthy(prefs.includes("model: Gtk.StringList.new(['Left of clock', 'Right of clock'])"))
})

test('preferences markup-sensitive text stays safe', () => {
  expectTruthy(prefs.includes("title: 'Recording &amp; History'"))
  expectTruthy(prefs.includes("new Adw.Banner({ title: '', revealed: false, use_markup: false })"))
  expectTruthy(/new Adw\.ActionRow\(\{[^}]*title:\s*'Connection'[^}]*use_markup:\s*false[^}]*\}\)/.test(prefs))
})

await run()
