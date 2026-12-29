import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import { presentFailure } from './feedback.js'

// One JSONL line per logical voice input under ${XDG_STATE_HOME}/toas/history.jsonl,
// plus optional retained WAV recordings under recordings/. All writes use PRIVATE
// (0600) permissions and atomic replacement on prune/update/clear.

const DEFAULT_PAGE_SIZE = 30
const PREVIEW_MAX = 60
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function historyFilePath() {
  return GLib.build_filenamev([GLib.get_user_state_dir(), 'toas', 'history.jsonl'])
}

export function readHistoryFile(path = historyFilePath()) {
  if (!GLib.file_test(path, GLib.FileTest.EXISTS)) return []
  const [, bytes] = GLib.file_get_contents(path)
  if (!bytes || bytes.length === 0) return []
  const text = decoder.decode(bytes)
  const result = []
  let start = 0
  const len = text.length
  while (start < len) {
    let end = text.indexOf('\n', start)
    if (end < 0) end = len
    if (end > start) {
      try {
        result.push(JSON.parse(text.slice(start, end)))
      } catch {
        // Skip malformed lines cleanly.
      }
    }
    start = end + 1
  }
  return result
}

// Read-only helper for Preferences (e.g., building an AI optimization prompt)
// without instantiating HistoryStore or touching retention state.
// Reads from the tail of the file in growing windows so large history files
// never require reading or decoding the whole file just to fetch recent items.
export function readRecentHistory(limit = DEFAULT_PAGE_SIZE, path = historyFilePath()) {
  if (limit <= 0) return []
  const file = Gio.File.new_for_path(path)
  let fileSize
  try {
    fileSize = file.query_info(Gio.FILE_ATTRIBUTE_STANDARD_SIZE, Gio.FileQueryInfoFlags.NONE, null).get_size()
  } catch {
    return []
  }
  if (fileSize <= 0) return []

  // Start with a compact tail window (4 KB for limit=1, 64 KB otherwise) and
  // double only if needed to collect `limit` valid lines.
  let windowSize = limit === 1 ? 4096 : 65536
  while (true) {
    const startOffset = Math.max(0, fileSize - windowSize)
    const readLen = fileSize - startOffset
    const stream = file.read(null)
    let bytes
    try {
      if (startOffset > 0) stream.seek(startOffset, GLib.SeekType.SET, null)
      bytes = stream.read_bytes(readLen, null).get_data()
    } finally {
      stream.close(null)
    }

    let text = decoder.decode(bytes)
    if (startOffset > 0) {
      // Drop the possibly truncated leading line; ASCII 0x0A never appears
      // inside a multi-byte UTF-8 sequence, so the remainder is UTF-8 aligned.
      const firstNl = text.indexOf('\n')
      text = firstNl >= 0 ? text.slice(firstNl + 1) : ''
    }

    const result = []
    let end = text.length
    while (end > 0 && result.length < limit) {
      while (end > 0 && text.charCodeAt(end - 1) === 10) end--
      if (end <= 0) break
      const nl = text.lastIndexOf('\n', end - 1)
      const start = nl < 0 ? 0 : nl + 1
      if (end > start) {
        try {
          result.push(JSON.parse(text.slice(start, end)))
        } catch {
          // Skip malformed lines cleanly.
        }
      }
      end = nl
    }

    if (result.length >= limit || startOffset === 0) return result
    windowSize *= 2
  }
}

export class HistoryStore {
  constructor(settings, { deferStartupMaintenance = false } = {}) {
    this._settings = settings
    this._entries = null
    this._version = 0
    this._dirEnsured = false
    this._startupDone = false
    this._startupIdleId = 0
    this._signalIds = []
    this.stateDirectory = GLib.build_filenamev([GLib.get_user_state_dir(), 'toas'])
    this.recordingsDirectory = GLib.build_filenamev([this.stateDirectory, 'recordings'])
    this._historyPath = GLib.build_filenamev([this.stateDirectory, 'history.jsonl'])

    const onLimitChanged = () => {
      this._ensureStartupMaintenance()
      this._pruneSafely()
    }
    this._signalIds.push(
      this._settings.connect('changed::history-limit', onLimitChanged),
      this._settings.connect('changed::recording-limit', onLimitChanged)
    )

    if (deferStartupMaintenance) {
      this._startupIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
        this._startupIdleId = 0
        this._ensureStartupMaintenance()
        return GLib.SOURCE_REMOVE
      })
    } else {
      this._ensureStartupMaintenance()
    }
  }

  get version() {
    return this._version
  }

  ensureReady() {
    this._ensureStartupMaintenance()
  }

  // Lightweight read-only existence check for first-run onboarding migration:
  // avoids triggering startup directory creation, full JSONL parsing, pruning,
  // or recordings/ orphan scans during extension enable().
  hasAnyEntry() {
    if (this._entries) return this._entries.length > 0
    return readRecentHistory(1, this._historyPath).length > 0
  }

  _ensureDir() {
    if (this._dirEnsured) return
    GLib.mkdir_with_parents(this.recordingsDirectory, 0o700)
    this._dirEnsured = true
  }

  _ensureStartupMaintenance() {
    if (this._startupDone || !this._settings) return
    this._startupDone = true
    if (this._startupIdleId) {
      GLib.source_remove(this._startupIdleId)
      this._startupIdleId = 0
    }
    this._ensureDir()
    const entries = this._pruneSafely()
    this._removeOrphanedRecordings(entries)
  }

  append(entry) {
    this._ensureStartupMaintenance()
    let retainedEntry = entry
    if (entry.audio?.file && this._settings.get_uint('recording-limit') === 0) {
      this._discardEntryRecording(entry)
      retainedEntry = withoutAudioFile(entry)
    }

    const entries = this._entries ?? this.readEntries()
    entries.push(retainedEntry)

    const { retained, changed } = this._applyLimits(entries)
    this._entries = retained
    this._version++

    if (changed) {
      this._writeEntries(retained)
    } else {
      const stream = Gio.File.new_for_path(this._historyPath).append_to(Gio.FileCreateFlags.PRIVATE, null)
      try {
        stream.write_all(encoder.encode(`${JSON.stringify(retainedEntry)}\n`), null)
      } finally {
        stream.close(null)
      }
    }

    return retainedEntry
  }

  // Updates an existing voice input in place after a retry while preserving
  // its id and audio metadata.
  update(id, fields) {
    this._ensureStartupMaintenance()
    const entries = this._entries ?? this.readEntries()
    const index = entries.findIndex(entry => entry.id === id)
    if (index < 0) return null

    const current = entries[index]
    const updated = {
      ...current,
      time: fields.time ?? current.time,
      status: fields.status,
      transcribe: fields.transcribe
    }
    if (typeof fields.text === 'string' && fields.text) updated.text = fields.text
    else delete updated.text
    if (fields.refine) updated.refine = fields.refine
    else delete updated.refine

    entries[index] = updated
    this._entries = entries
    this._version++
    this._writeEntries(entries)
    return updated
  }

  // Newest-first voice inputs served directly from the in-memory cache.
  list({ limit = DEFAULT_PAGE_SIZE } = {}) {
    this._ensureStartupMaintenance()
    const entries = this._entries ?? this.readEntries()
    const start = Math.max(0, entries.length - limit)
    const out = new Array(entries.length - start)
    for (let i = entries.length - 1, j = 0; i >= start; i--, j++) {
      out[j] = entries[i]
    }
    return out
  }

  resolveAudio(entry) {
    const file = entry?.audio?.file
    if (!file) return { available: false, path: null }
    const path = GLib.build_filenamev([this.recordingsDirectory, file])
    const exists = GLib.file_test(path, GLib.FileTest.IS_REGULAR)
    return { available: exists, path: exists ? path : null }
  }

  clear() {
    this._ensureStartupMaintenance()
    const entries = this._entries ?? this.readEntries()
    const count = entries.length
    if (GLib.file_test(this._historyPath, GLib.FileTest.EXISTS)) {
      this._writeEntries([])
    }
    this._entries = []
    this._version++
    this._forEachRecording(name => this.discardRecording({ path: GLib.build_filenamev([this.recordingsDirectory, name]) }))
    return count
  }

  discardRecording(recording) {
    if (!recording?.path) return true
    try {
      Gio.File.new_for_path(recording.path).delete(null)
      return true
    } catch (error) {
      if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) return true
      console.warn(`[toas] Could not remove recording: ${error.message}`)
      return false
    }
  }

  readEntries() {
    return readHistoryFile(this._historyPath)
  }

  _pruneSafely() {
    try {
      const entries = this._entries ?? this.readEntries()
      const { retained, changed } = this._applyLimits(entries)
      if (changed) {
        this._writeEntries(retained)
        this._version++
      }
      this._entries = retained
      return retained
    } catch (error) {
      this._entries = null
      console.error(`[toas] Could not prune history: ${error.message}`)
      return null
    }
  }

  _applyLimits(entries) {
    const historyLimit = this._settings.get_uint('history-limit')
    const dropEntries = Math.max(0, entries.length - historyLimit)
    for (let i = 0; i < dropEntries; i++) {
      this._discardEntryRecording(entries[i])
    }

    const retained = dropEntries > 0 ? entries.slice(dropEntries) : entries
    const recordingLimit = this._settings.get_uint('recording-limit')
    let audioCount = 0
    for (let i = 0; i < retained.length; i++) {
      if (retained[i].audio?.file) audioCount++
    }

    let dropAudio = Math.max(0, audioCount - recordingLimit)
    const droppedAnyAudio = dropAudio > 0
    for (let i = 0; i < retained.length && dropAudio > 0; i++) {
      if (!retained[i].audio?.file) continue
      this._discardEntryRecording(retained[i])
      retained[i] = withoutAudioFile(retained[i])
      dropAudio--
    }

    return { retained, changed: dropEntries > 0 || droppedAnyAudio }
  }

  // Atomic replacement preserving owner-only (0600) permissions.
  _writeEntries(entries) {
    this._ensureDir()
    const file = Gio.File.new_for_path(this._historyPath)
    if (entries.length === 0) {
      // GJS marshals an empty Uint8Array as NULL, which g_file_replace_contents rejects.
      file.replace(null, false, Gio.FileCreateFlags.PRIVATE, null).close(null)
      return
    }
    const lines = new Array(entries.length)
    for (let i = 0; i < entries.length; i++) lines[i] = JSON.stringify(entries[i])
    file.replace_contents(encoder.encode(`${lines.join('\n')}\n`), null, false, Gio.FileCreateFlags.PRIVATE, null)
  }

  _discardEntryRecording(entry) {
    if (entry.audio?.file) {
      this.discardRecording({ path: GLib.build_filenamev([this.recordingsDirectory, entry.audio.file]) })
    }
  }

  _removeOrphanedRecordings(entries = null) {
    const list = entries ?? this.readEntries()
    const referenced = new Set()
    for (let i = 0; i < list.length; i++) {
      const file = list[i].audio?.file
      if (file) referenced.add(file)
    }
    this._forEachRecording(name => {
      if (!referenced.has(name)) {
        this.discardRecording({ path: GLib.build_filenamev([this.recordingsDirectory, name]) })
      }
    })
  }

  _forEachRecording(callback) {
    if (!GLib.file_test(this.recordingsDirectory, GLib.FileTest.IS_DIR)) return
    const children = Gio.File.new_for_path(this.recordingsDirectory)
      .enumerate_children(Gio.FILE_ATTRIBUTE_STANDARD_NAME, Gio.FileQueryInfoFlags.NONE, null)
    try {
      let info
      while ((info = children.next_file(null))) {
        callback(info.get_name())
      }
    } finally {
      children.close(null)
    }
  }

  destroy() {
    if (this._startupIdleId) {
      GLib.source_remove(this._startupIdleId)
      this._startupIdleId = 0
    }
    if (this._settings && this._signalIds.length > 0) {
      for (const id of this._signalIds) this._settings.disconnect(id)
    }
    this._signalIds = []
    this._entries = null
    this._settings = null
  }
}

export function formatRelativeTime(isoString, nowMs = Date.now()) {
  const then = Date.parse(isoString)
  if (Number.isNaN(then)) return ''
  const sec = Math.max(0, Math.round((nowMs - then) / 1000))
  if (sec < 60) return 'just now'
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`
  if (sec < 86400) return `${Math.floor(sec / 3600)} h ago`
  return `${Math.floor(sec / 86400)} d ago`
}

export function formatDuration(ms) {
  const seconds = Math.round((ms ?? 0) / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function extractText(entry) {
  return String(entry?.text ?? '')
}

export function previewText(entry) {
  const text = extractText(entry).replace(/\s+/g, ' ').trim()
  if (!text && entry?.status === 'error') {
    const error = entry.refine?.error ?? entry.transcribe?.error
    if (error) return presentFailure({ category: error.code, message: error.message })?.summary ?? '(no text)'
  }
  if (!text) return '(no text)'
  return text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX - 1)}…` : text
}

// Case-insensitive, whitespace-tolerant search used by the history menu.
export function matchesHistoryQuery(entry, query) {
  const needle = String(query ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  if (!needle) return true
  const text = extractText(entry).replace(/\s+/g, ' ').trim()
  const haystack = (text || previewText(entry)).toLowerCase()
  return haystack.includes(needle)
}

function withoutAudioFile(entry) {
  const audio = { ...(entry.audio ?? {}) }
  delete audio.file
  return { ...entry, audio }
}
