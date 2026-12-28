// A fresh GJS process keeps cache writes isolated from the user's XDG paths.
// Verifies lazy on-demand WAV synthesis (zero startup disk I/O when sounds
// are 'none') and corrupt-file refresh on subsequent playback.
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
import System from 'system'

import { EarconPlayer } from '../../host/earcons.js'
import { CUE_STYLES, synthesizeCue } from '../../host/earcon-synthesis.js'
import { expectEqual, expectTruthy } from '../harness.js'

expectEqual(GLib.get_user_cache_dir(), System.programArgs[0], 'the parent must supply an isolated cache directory')

const played = []
globalThis.global = {
  display: {
    get_sound_player: () => ({
      play_from_file(file) { played.push(file.get_basename()) }
    })
  }
}

const directory = Gio.File.new_for_path(GLib.build_filenamev([
  GLib.get_user_cache_dir(), 'toas', 'sounds'
]))
const files = CUE_STYLES.flatMap(style => ['start', 'end'].map(kind => ({
  kind,
  style,
  file: directory.get_child(`${kind}-${style}.wav`),
  expected: synthesizeCue(kind, style)
})))

// Construction alone must not write WAV files synchronously (zero startup I/O).
const noneSettings = { get_string: () => 'none' }
const idlePlayer = new EarconPlayer(noneSettings)
idlePlayer.destroy()
expectEqual(GLib.file_test(directory.get_path(), GLib.FileTest.EXISTS), false, 'startup must not create unused cue cache')

// Playing each style lazily synthesizes and caches only the requested WAV file.
const values = { 'sound-start-style': 'none', 'sound-end-style': 'none' }
const activeSettings = { get_string: key => values[key] ?? 'none' }
const first = new EarconPlayer(activeSettings)
first._soundSettings = { get_boolean: () => true }
for (const { kind, style, file, expected } of files) {
  values[`sound-${kind}-style`] = style
  expectTruthy(first.play(kind) > 0, `play ${kind}-${style}`)
  const [, contents] = file.load_contents(null)
  expectEqual(contents.length, expected.length)
  expectTruthy(contents.every((byte, index) => byte === expected[index]), file.get_basename())
  // Corrupt the cached file to verify refresh on a fresh instance.
  file.replace_contents(new Uint8Array([0]), null, false, Gio.FileCreateFlags.PRIVATE, null)
}
first.destroy()

const second = new EarconPlayer(activeSettings)
second._soundSettings = { get_boolean: () => true }
for (const { kind, style, file, expected } of files) {
  values[`sound-${kind}-style`] = style
  expectTruthy(second.play(kind) > 0, `refresh play ${kind}-${style}`)
  const [, contents] = file.load_contents(null)
  expectEqual(contents.length, expected.length)
  expectTruthy(contents.every((byte, index) => byte === expected[index]), `refresh ${file.get_basename()}`)
}
second.destroy()
