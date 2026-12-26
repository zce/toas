// Extension metadata and schema ID consistency check.

import GLib from 'gi://GLib'

import { expectEqual, expectTruthy, run, test } from './harness.js'

const read = path => new TextDecoder().decode(GLib.file_get_contents(`${GLib.get_current_dir()}/${path}`)[1])

test('metadata.json declares valid identity and matching settings schema', () => {
  const meta = JSON.parse(read('metadata.json'))
  const schema = read('schemas/org.gnome.shell.extensions.toas.gschema.xml')

  expectTruthy(typeof meta.uuid === 'string' && meta.uuid.includes('@'))
  expectTruthy(Array.isArray(meta['shell-version']) && meta['shell-version'].length > 0)
  expectEqual(schema.includes(`schema id="${meta['settings-schema']}"`), true)
})

await run()
