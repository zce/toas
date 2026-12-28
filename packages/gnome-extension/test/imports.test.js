// Static import graph and Core/Host isolation checks.

import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import { expectTruthy, run, test } from './harness.js'

const root = GLib.get_current_dir()
const decoder = new TextDecoder()

function listJs(directory) {
  const result = []
  const children = Gio.File.new_for_path(`${root}/${directory}`)
    .enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null)
  try {
    let info
    while ((info = children.next_file(null))) {
      const path = `${directory}/${info.get_name()}`
      if (info.get_file_type() === Gio.FileType.DIRECTORY) result.push(...listJs(path))
      else if (path.endsWith('.js')) result.push(path)
    }
  } finally {
    children.close(null)
  }
  return result
}

test('every relative JavaScript import resolves', () => {
  const files = ['extension.js', 'prefs.js', ...listJs('host'), ...listJs('core'), ...listJs('ui')]
  for (const file of files) {
    const source = decoder.decode(Gio.File.new_for_path(`${root}/${file}`).load_contents(null)[1])
    for (const match of source.matchAll(/from\s+['"](\.\.?\/[^'"]+\.js)['"]/g)) {
      const target = GLib.canonicalize_filename(match[1], GLib.path_get_dirname(`${root}/${file}`))
      expectTruthy(GLib.file_test(target, GLib.FileTest.EXISTS), `${file} imports missing module ${match[1]}`)
    }
  }
})

test('runtime-agnostic core never imports Host, UI, or GI modules', () => {
  for (const file of ['core/process.js', 'core/error.js', 'core/config.js', 'core/signal.js', 'core/wav.js', ...listJs('core/providers')]) {
    const source = decoder.decode(Gio.File.new_for_path(`${root}/${file}`).load_contents(null)[1])
    for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = match[1]
      expectTruthy(!spec.includes('/host/') && !spec.includes('/ui/') && !spec.startsWith('gi://'), `${file} must stay runtime-agnostic: ${spec}`)
    }
  }
})

await run()
