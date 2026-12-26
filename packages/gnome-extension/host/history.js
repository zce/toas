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
  return decoder
    .decode(bytes)
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
}

// Read-only helper for Preferences (e.g., building an AI optimization prompt)
// without instantiating HistoryStore or touching retention state.
export function readRecentHistory(limit = DEFAULT_PAGE_SIZE, path = historyFilePath()) {
  const entries = readHistoryFile(path)
  return entries.slice(-limit).reverse()
}

export class HistoryStore {
  constructor(settings) {
    this._settings = settings
    this._entries = null
    this.stateDirectory = GLib.build_filenamev([GLib.get_user_state_dir(), 'toas'])
    this.recordingsDirectory = GLib.build_filenamev([this.stateDirectory, 'recordings'])
    this._historyPath = GLib.build_filenamev([this.stateDirectory, 'history.jsonl'])

    GLib.mkdir_with_parents(this.recordingsDirectory, 0o700)
    this._settingsChangedId = this._settings.connect('changed', (_settings, key) => {
      if (key === 'history-limit' || key === 'recording-limit') this._pruneSafely()
    })
    const entries = this._pruneSafely()
    this._removeOrphanedRecordings(entries)
  }

  append(entry) {
    let retainedEntry = entry
    if (entry.audio?.file && this._settings.get_uint('recording-limit') === 0) {
      this._discardEntryRecording(entry)
      retainedEntry = withoutAudioFile(entry)
    }

    const entries = this._entries ?? this.readEntries()
    entries.push(retainedEntry)

    const { retained, changed } = this._applyLimits(entries)
    this._entries = retained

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
    this._writeEntries(entries)
    return updated
  }

  // Newest-first voice inputs served directly from the in-memory cache.
  list({ limit = DEFAULT_PAGE_SIZE } = {}) {
    const entries = this._entries ?? this.readEntries()
    return entries.slice(-limit).reverse()
  }

  resolveAudio(entry) {
    const file = entry?.audio?.file
    if (!file) return { available: false, path: null }
    const path = GLib.build_filenamev([this.recordingsDirectory, file])
    const exists = GLib.file_test(path, GLib.FileTest.EXISTS) && !GLib.file_test(path, GLib.FileTest.IS_DIR)
    return { available: exists, path: exists ? path : null }
  }

  clear() {
    const entries = this._entries ?? this.readEntries()
    const count = entries.length
    if (GLib.file_test(this._historyPath, GLib.FileTest.EXISTS)) {
      this._writeEntries([])
    }
    this._entries = []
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
      if (changed) this._writeEntries(retained)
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
    for (const entry of entries.slice(0, dropEntries)) {
      this._discardEntryRecording(entry)
    }

    const retained = entries.slice(dropEntries)
    const recordingLimit = this._settings.get_uint('recording-limit')
    const withAudio = retained.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry.audio?.file)
    const dropAudio = Math.max(0, withAudio.length - recordingLimit)

    for (const { entry, index } of withAudio.slice(0, dropAudio)) {
      this._discardEntryRecording(entry)
      retained[index] = withoutAudioFile(entry)
    }

    return { retained, changed: dropEntries > 0 || dropAudio > 0 }
  }

  // Atomic replacement preserving owner-only (0600) permissions.
  _writeEntries(entries) {
    const file = Gio.File.new_for_path(this._historyPath)
    if (entries.length === 0) {
      // GJS marshals an empty Uint8Array as NULL, which g_file_replace_contents rejects.
      file.replace(null, false, Gio.FileCreateFlags.PRIVATE, null).close(null)
      return
    }
    const contents = `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`
    file.replace_contents(encoder.encode(contents), null, false, Gio.FileCreateFlags.PRIVATE, null)
  }

  _discardEntryRecording(entry) {
    if (entry.audio?.file) {
      this.discardRecording({ path: GLib.build_filenamev([this.recordingsDirectory, entry.audio.file]) })
    }
  }

  _removeOrphanedRecordings(entries = null) {
    const referenced = new Set((entries ?? this.readEntries()).map(entry => entry.audio?.file).filter(Boolean))
    this._forEachRecording(name => {
      if (!referenced.has(name)) {
        this.discardRecording({ path: GLib.build_filenamev([this.recordingsDirectory, name]) })
      }
    })
  }

  _forEachRecording(callback) {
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
    if (this._settingsChangedId) this._settings.disconnect(this._settingsChangedId)
    this._settingsChangedId = 0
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

function withoutAudioFile(entry) {
  const audio = { ...(entry.audio ?? {}) }
  delete audio.file
  return { ...entry, audio }
}
