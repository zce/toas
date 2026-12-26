// Sound cue synthesis, EarconPlayer playback behavior, and isolated cache rebuild.
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import { EarconPlayer } from '../host/earcons.js'
import { CUE_STYLES, DEFAULT_START_CUE, cueDurationMs, synthesizeCue } from '../host/earcon-synthesis.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

const tmpCache = GLib.dir_make_tmp('toas-earcons-test-XXXXXX')
GLib.setenv('XDG_CACHE_HOME', tmpCache, true)

test('four independently selectable start and stop sound styles', () => {
  expectEqual(CUE_STYLES, ['tap', 'crystal', 'pulse', 'halo'])

  for (const style of CUE_STYLES) {
    for (const kind of ['start', 'end']) {
      const data = synthesizeCue(kind, style)
      const view = new DataView(data.buffer)

      expectEqual(String.fromCharCode(...data.slice(0, 4)), 'RIFF')
      expectEqual(String.fromCharCode(...data.slice(8, 12)), 'WAVE')
      expectEqual(view.getUint32(24, true), 16000)
      expectEqual(view.getUint16(22, true), 1)
      expectEqual(view.getUint16(34, true), 16)
      expectEqual(view.getUint32(40, true), data.length - 44)
      expectEqual(data.length, 44 + Math.ceil(16 * cueDurationMs(kind, style)) * 2)

      let max = 0
      for (let i = 44; i < data.length; i += 2) {
        max = Math.max(max, Math.abs(view.getInt16(i, true)))
      }
      expectTruthy(max > 150 && max < 32767, `${kind} ${style}`)
    }
  }
})

test('EarconPlayer honors none, desktop event-sounds, cancellation, and playback errors', () => {
  const played = []
  let shouldThrow = false
  const prevGlobal = globalThis.global
  globalThis.global = {
    display: {
      get_sound_player: () => ({
        play_from_file(file, description, cancellable) {
          if (shouldThrow) throw new Error('sound backend unavailable')
          played.push({ name: file.get_basename(), description, cancellable })
        }
      })
    }
  }

  const values = { 'sound-start-style': 'halo', 'sound-end-style': 'crystal' }
  const settings = { get_string: key => values[key] ?? 'none' }
  let eventSounds = true

  try {
    const player = new EarconPlayer(settings)
    player._soundSettings = { get_boolean: () => eventSounds }

    const startGate = player.play('start')
    expectEqual(startGate, cueDurationMs('start', 'halo') + 100)
    expectEqual(played.at(-1).name, 'start-halo.wav')

    const firstCancellable = played.at(-1).cancellable
    expectEqual(firstCancellable.is_cancelled(), false)

    // Starting another cue cancels the previous one.
    const endGate = player.play('end')
    expectEqual(firstCancellable.is_cancelled(), true)
    expectEqual(endGate, cueDurationMs('end', 'crystal') + 100)
    expectEqual(played.at(-1).name, 'end-crystal.wav')

    // Unknown style falls back to the default cue.
    values['sound-start-style'] = 'nonexistent'
    expectTruthy(player.play('start') > 0)
    expectEqual(played.at(-1).name, `start-${DEFAULT_START_CUE}.wav`)

    // 'none' skips playback completely.
    const countBeforeNone = played.length
    values['sound-start-style'] = 'none'
    expectEqual(player.play('start'), 0)
    expectEqual(played.length, countBeforeNone)

    // GNOME desktop event-sounds off suppresses all cues.
    values['sound-start-style'] = 'pulse'
    eventSounds = false
    expectEqual(player.play('start'), 0)
    expectEqual(played.length, countBeforeNone)

    // Playback failure returns 0 gracefully.
    eventSounds = true
    shouldThrow = true
    expectEqual(player.play('start'), 0)

    player.destroy()
  } finally {
    globalThis.global = prevGlobal
  }
})

test('EarconPlayer creates and refreshes cached WAV files in an isolated XDG cache dir', () => {
  const isolated = GLib.dir_make_tmp('toas-earcon-cache-XXXXXX')
  const launcher = new Gio.SubprocessLauncher({
    flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
  })
  launcher.setenv('XDG_CACHE_HOME', isolated, true)
  launcher.setenv('GSETTINGS_BACKEND', 'memory', true)

  const proc = launcher.spawnv([
    'gjs', '-m', `${GLib.get_current_dir()}/test/fixtures/earcon-cache.js`, isolated
  ])
  const [, stdout, stderr] = proc.communicate_utf8(null, null)
  expectEqual(proc.get_exit_status(), 0, `${stdout}\n${stderr}`)
})

await run()
