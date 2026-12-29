// HistoryStore persistence, 0600 permissions, retention pruning, in-place
// retry updates, and formatting helpers.
import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import {
  formatDuration,
  formatRelativeTime,
  HistoryStore,
  matchesHistoryQuery,
  previewText,
  readRecentHistory
} from '../host/history.js'
import { FakeSettings } from './fakes.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

const tmpRoot = GLib.dir_make_tmp('toas-history-test-XXXXXX')
GLib.setenv('XDG_STATE_HOME', tmpRoot, true)

function fileMode(path) {
  const info = Gio.File.new_for_path(path).query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null)
  return info.get_attribute_uint32('unix::mode') & 0o777
}

function makeRecording(store, name) {
  const path = GLib.build_filenamev([store.recordingsDirectory, name])
  GLib.file_set_contents(path, 'wav-bytes')
  return path
}

function entry(id, { status = 'ok', text = `text-${id}`, audioFile = null, refine = null } = {}) {
  const item = {
    id,
    time: '2026-06-01T12:00:00.000Z',
    status,
    transcribe: status === 'ok'
      ? { provider: 'qwen', model: 'qwen-audio-3.1-asr-flash', text }
      : { error: { code: 'network', message: 'raw socket error' } }
  }
  if (audioFile) item.audio = { file: audioFile, durationMs: 2500, sampleRate: 16000 }
  if (text) item.text = text
  if (refine) item.refine = refine
  return item
}

test('formatRelativeTime covers seconds, minutes, hours, days, and invalid dates', () => {
  const now = Date.parse('2026-06-01T12:00:00.000Z')
  expectEqual(formatRelativeTime('2026-06-01T11:59:30.000Z', now), 'just now')
  expectEqual(formatRelativeTime('2026-06-01T11:45:00.000Z', now), '15 min ago')
  expectEqual(formatRelativeTime('2026-06-01T09:00:00.000Z', now), '3 h ago')
  expectEqual(formatRelativeTime('2026-05-30T12:00:00.000Z', now), '2 d ago')
  expectEqual(formatRelativeTime('not-a-date', now), '')
})

test('formatDuration renders seconds and minutes', () => {
  expectEqual(formatDuration(0), '0s')
  expectEqual(formatDuration(4400), '4s')
  expectEqual(formatDuration(65000), '1m 5s')
  expectEqual(formatDuration(undefined), '0s')
})

test('previewText collapses whitespace, truncates long lines, and summarizes failures safely', () => {
  expectEqual(previewText({ text: '  hello\n\tworld  ' }), 'hello world')

  const long = 'a'.repeat(80)
  const truncated = previewText({ text: long })
  expectEqual(truncated.length, 60)
  expectEqual(truncated.endsWith('…'), true)

  expectEqual(previewText({ text: '' }), '(no text)')
  const failed = previewText({
    status: 'error',
    transcribe: { error: { code: 'authentication', message: 'HTTP 401 secret-detail' } }
  })
  expectEqual(failed, 'Provider authentication failed')
  expectEqual(failed.includes('secret-detail'), false)
})

test('matchesHistoryQuery filters case-insensitively across full text and fallbacks', () => {
  const okEntry = { status: 'ok', text: `prefix ${'a'.repeat(70)} needle tail` }
  expectEqual(matchesHistoryQuery(okEntry, ''), true)
  expectEqual(matchesHistoryQuery(okEntry, '   '), true)
  expectEqual(matchesHistoryQuery(okEntry, 'NEEDLE'), true)
  expectEqual(matchesHistoryQuery(okEntry, 'prefix  ' + 'a'.repeat(70)), true)
  expectEqual(matchesHistoryQuery(okEntry, 'missing'), false)

  const multiline = { status: 'ok', text: 'hello\n\tworld' }
  expectEqual(matchesHistoryQuery(multiline, 'hello world'), true)
  expectEqual(matchesHistoryQuery(multiline, '  HELLO   WORLD  '), true)
  expectEqual(matchesHistoryQuery({ status: 'ok', text: '中文语音输入' }, '语音'), true)

  const failed = {
    status: 'error',
    transcribe: { error: { code: 'authentication', message: 'HTTP 401 secret-detail' } }
  }
  expectEqual(matchesHistoryQuery(failed, 'authentication'), true)
  expectEqual(matchesHistoryQuery(failed, 'secret-detail'), false)
})

test('append, list, and update preserve 0600 permissions and update entries in place', () => {
  const settings = new FakeSettings()
  const store = new HistoryStore(settings)
  store.clear()

  const wav1 = makeRecording(store, 'rec-1.wav')
  const wav2 = makeRecording(store, 'rec-2.wav')
  store.append(entry('id-1', { text: 'first', audioFile: 'rec-1.wav' }))
  store.append(entry('id-2', { status: 'error', text: '', audioFile: 'rec-2.wav' }))

  expectEqual(fileMode(store._historyPath), 0o600)
  expectEqual(store.list().map(item => item.id), ['id-2', 'id-1'])
  expectEqual(store.list({ limit: 1 }).map(item => item.id), ['id-2'])

  // In-place retry success keeps id & audio while replacing status/text/refine.
  const updated = store.update('id-2', {
    time: '2026-06-01T12:05:00.000Z',
    status: 'ok',
    text: 'retried result',
    transcribe: { provider: 'qwen', text: 'raw result' },
    refine: { provider: 'openai-compatible', text: 'retried result' }
  })
  expectEqual(fileMode(store._historyPath), 0o600)
  expectEqual(updated.id, 'id-2')
  expectEqual(updated.audio.file, 'rec-2.wav')
  expectEqual(updated.text, 'retried result')
  expectEqual(updated.refine.text, 'retried result')
  expectEqual(store.readEntries().length, 2)

  // In-place retry failure clears stale text & refine while keeping audio.
  const failed = store.update('id-2', {
    time: '2026-06-01T12:06:00.000Z',
    status: 'error',
    transcribe: { error: { code: 'timeout', message: 'timed out' } }
  })
  expectEqual(failed.status, 'error')
  expectEqual(Object.hasOwn(failed, 'text'), false)
  expectEqual(Object.hasOwn(failed, 'refine'), false)
  expectEqual(failed.audio.file, 'rec-2.wav')
  expectEqual(store.update('missing-id', { status: 'ok', transcribe: {} }), null)
  expectEqual(GLib.file_test(wav1, GLib.FileTest.EXISTS), true)
  expectEqual(GLib.file_test(wav2, GLib.FileTest.EXISTS), true)

  store.clear()
  store.destroy()
})

test('history-limit and recording-limit prune entries and WAVs while keeping 0600 permissions', () => {
  const settings = new FakeSettings({ 'history-limit': 3, 'recording-limit': 2 })
  const store = new HistoryStore(settings)
  store.clear()

  const files = ['a.wav', 'b.wav', 'c.wav', 'd.wav'].map(name => makeRecording(store, name))
  store.append(entry('a', { audioFile: 'a.wav' }))
  store.append(entry('b', { audioFile: 'b.wav' }))
  store.append(entry('c', { audioFile: 'c.wav' }))
  store.append(entry('d', { audioFile: 'd.wav' }))

  expectEqual(fileMode(store._historyPath), 0o600)
  const listed = store.list()
  expectEqual(listed.map(item => item.id), ['d', 'c', 'b'])

  // 'a' dropped completely; 'b' keeps text/metadata but loses its WAV file; 'c' and 'd' retain WAVs.
  expectEqual(GLib.file_test(files[0], GLib.FileTest.EXISTS), false)
  expectEqual(GLib.file_test(files[1], GLib.FileTest.EXISTS), false)
  expectEqual(GLib.file_test(files[2], GLib.FileTest.EXISTS), true)
  expectEqual(GLib.file_test(files[3], GLib.FileTest.EXISTS), true)
  expectEqual(Object.hasOwn(listed[2].audio, 'file'), false)
  expectEqual(listed[2].audio.durationMs, 2500)
  expectEqual(store.resolveAudio(listed[2]), { available: false, path: null })
  expectEqual(store.resolveAudio(listed[0]).available, true)

  // Live setting reduction prunes immediately and preserves 0600 mode.
  settings.set_uint('history-limit', 1)
  expectEqual(store.list().map(item => item.id), ['d'])
  expectEqual(GLib.file_test(files[2], GLib.FileTest.EXISTS), false)
  expectEqual(fileMode(store._historyPath), 0o600)

  const removed = store.clear()
  expectEqual(removed, 1)
  expectEqual(store.list(), [])
  expectEqual(store.readEntries(), [])
  expectEqual(fileMode(store._historyPath), 0o600)
  expectEqual(GLib.file_test(files[3], GLib.FileTest.EXISTS), false)
  store.destroy()
})

test('startup skips malformed JSONL lines and removes orphaned recordings', () => {
  const settings = new FakeSettings()
  const setup = new HistoryStore(settings)
  setup.clear()

  const keptWav = makeRecording(setup, 'kept.wav')
  const orphanWav = makeRecording(setup, 'orphan.wav')
  const historyPath = setup._historyPath
  GLib.file_set_contents(
    historyPath,
    `${JSON.stringify(entry('kept', { audioFile: 'kept.wav' }))}\n{corrupt json\n\n`
  )
  setup.destroy()

  const reopened = new HistoryStore(settings)
  expectEqual(reopened.list().map(item => item.id), ['kept'])
  expectEqual(GLib.file_test(keptWav, GLib.FileTest.EXISTS), true)
  expectEqual(GLib.file_test(orphanWav, GLib.FileTest.EXISTS), false)

  // readRecentHistory reads newest-first without creating a HistoryStore.
  expectEqual(readRecentHistory(10, historyPath).map(item => item.id), ['kept'])
  expectEqual(readRecentHistory(10, `${tmpRoot}/does-not-exist.jsonl`), [])

  reopened.clear()
  reopened.destroy()
})

test('deferred startup maintenance avoids eager I/O, executes on first access, and tracks version', () => {
  const settings = new FakeSettings()
  const setup = new HistoryStore(settings)
  setup.clear()
  setup.append(entry('h1', { audioFile: 'h1.wav' }))
  const keptWav = makeRecording(setup, 'h1.wav')
  const orphanWav = makeRecording(setup, 'lazy-orphan.wav')
  setup.destroy()

  const deferred = new HistoryStore(settings, { deferStartupMaintenance: true })
  // Construction and read-only hasAnyEntry() must not trigger startup maintenance or orphan removal.
  expectEqual(deferred.hasAnyEntry(), true)
  expectEqual(GLib.file_test(orphanWav, GLib.FileTest.EXISTS), true)
  const v0 = deferred.version

  // First full access runs maintenance synchronously (removes orphan and loads entries).
  expectEqual(deferred.list().map(item => item.id), ['h1'])
  expectEqual(GLib.file_test(orphanWav, GLib.FileTest.EXISTS), false)
  expectEqual(GLib.file_test(keptWav, GLib.FileTest.EXISTS), true)

  deferred.append(entry('h2'))
  expectTruthy(deferred.version > v0)
  const v1 = deferred.version
  deferred.update('h2', { status: 'ok', text: 'updated', transcribe: { text: 'updated' } })
  expectTruthy(deferred.version > v1)

  deferred.clear()
  expectEqual(deferred.hasAnyEntry(), false)
  deferred.destroy()
})

test('readRecentHistory backwards scanner returns exact newest-first window across malformed lines', () => {
  const path = `${tmpRoot}/recent-scan.jsonl`
  const lines = []
  for (let i = 0; i < 100; i++) {
    lines.push(JSON.stringify(entry(`item-${i}`, { text: `中文消息 ${i} — ${'测试'.repeat(30)}` })))
    if (i === 95) lines.push('{not valid json')
    if (i === 97) lines.push('')
  }
  GLib.file_set_contents(path, `${lines.join('\n')}\n\n`)
  // Tail window crosses multi-byte UTF-8 boundaries and expands cleanly beyond 4 KB.
  const latestOne = readRecentHistory(1, path)
  expectEqual(latestOne.map(item => item.id), ['item-99'])
  const recent = readRecentHistory(5, path)
  expectEqual(recent.map(item => item.id), ['item-99', 'item-98', 'item-97', 'item-96', 'item-95'])
  const expanded = readRecentHistory(80, path)
  expectEqual(expanded.length, 80)
  expectEqual(expanded[0].id, 'item-99')
  expectEqual(expanded[79].id, 'item-20')

  // Empty and whitespace-only files return [] cleanly.
  const emptyPath = `${tmpRoot}/empty.jsonl`
  GLib.file_set_contents(emptyPath, '')
  expectEqual(readRecentHistory(1, emptyPath), [])
  GLib.file_set_contents(emptyPath, '\n\n   \n')
  expectEqual(readRecentHistory(1, emptyPath), [])

  Gio.File.new_for_path(path).delete(null)
  Gio.File.new_for_path(emptyPath).delete(null)
})

await run()
