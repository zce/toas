import Gio from 'gi://Gio'
import GLib from 'gi://GLib'

import { presentFailure } from './feedback.js'

// Append-only JSONL history plus retained WAV recordings under the state
// directory. Entries carry one logical voice input per root id; retry
// attempts attach to their root and consume no retention slots.

const DEFAULT_PAGE_SIZE = 30
const PREVIEW_MAX = 60
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export class HistoryStore {
  constructor(settings) {
    this._settings = settings
    this._entries = null
    this._recent = null
    this.stateDirectory = GLib.build_filenamev([GLib.get_user_state_dir(), 'toas'])
    this.recordingsDirectory = GLib.build_filenamev([this.stateDirectory, 'recordings'])
    this._historyPath = GLib.build_filenamev([this.stateDirectory, 'history.jsonl'])

    GLib.mkdir_with_parents(this.recordingsDirectory, 0o700)
    this._settingsChangedId = this._settings.connect('changed', (_settings, key) => {
      if (key === 'history-limit' || key === 'recording-limit') {
        this._pruneSafely()
      }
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
    this._recent = listEntries(retained, { limit: DEFAULT_PAGE_SIZE })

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

  // Newest-first logical voice inputs. Reuses the cached first page so
  // menu opens avoid synchronous disk reads.
  list({ limit = DEFAULT_PAGE_SIZE, beforeId = null } = {}) {
    if (!beforeId && limit <= DEFAULT_PAGE_SIZE && this._recent) {
      return this._recent.slice(0, limit)
    }
    return listEntries(this._entries ?? this.readEntries(), { limit, beforeId })
  }

  appendAttempt(original, entry) {
    const rootId = original?.retryOf ?? original?.id
    const source = this._recent?.find(candidate => candidate.id === rootId)
      ?? (this._entries ?? this.readEntries()).find(candidate => candidate.id === rootId && !candidate.retryOf)
    if (!source) return null

    const attempt = { ...entry, id: entry.id ?? GLib.uuid_string_random(), retryOf: source.id }
    delete attempt.audio
    this.append(attempt)
    return attempt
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
    const count = entries.filter(entry => !entry.retryOf).length

    if (GLib.file_test(this._historyPath, GLib.FileTest.EXISTS)) {
      GLib.file_set_contents(this._historyPath, '')
    }
    this._entries = []
    this._recent = []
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

  // Never throws: a broken history file must not take down the extension.
  _pruneSafely() {
    try {
      const entries = this._entries ?? this.readEntries()
      const { retained, changed } = this._applyLimits(entries)
      if (changed) this._writeEntries(retained)
      this._entries = retained
      this._recent = listEntries(retained, { limit: DEFAULT_PAGE_SIZE })
      return retained
    } catch (error) {
      this._entries = null
      this._recent = null
      console.error(`[toas] Could not prune history: ${error.message}`)
      return null
    }
  }

  _applyLimits(entries) {
    const historyLimit = this._settings.get_uint('history-limit')
    const roots = entries.filter(entry => !entry.retryOf)
    const retainedRootIds = new Set((historyLimit > 0 ? roots.slice(-historyLimit) : []).map(entry => entry.id))

    for (const entry of roots) {
      if (!retainedRootIds.has(entry.id)) {
        this._discardEntryRecording(entry)
      }
    }

    const retained = entries.filter(entry => retainedRootIds.has(entry.retryOf ?? entry.id))
    const recordingLimit = this._settings.get_uint('recording-limit')
    const withAudio = retained.map((entry, index) => ({ entry, index })).filter(({ entry }) => !entry.retryOf && entry.audio?.file)
    const dropCount = Math.max(0, withAudio.length - recordingLimit)

    for (const { entry, index } of withAudio.slice(0, dropCount)) {
      this._discardEntryRecording(entry)
      retained[index] = withoutAudioFile(entry)
    }

    return { retained, changed: retained.length !== entries.length || dropCount > 0 }
  }

  _writeEntries(entries) {
    const contents = entries.length ? `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n` : ''
    GLib.file_set_contents(this._historyPath, contents)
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

  readEntries() {
    if (!GLib.file_test(this._historyPath, GLib.FileTest.EXISTS)) return []
    const [, bytes] = GLib.file_get_contents(this._historyPath)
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

  destroy() {
    if (this._settingsChangedId) this._settings.disconnect(this._settingsChangedId)
    this._settingsChangedId = 0
    this._entries = null
    this._recent = null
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

export function projectLatestAttempt(entry, latest = null) {
  if (!latest) return entry
  const projected = { ...entry, status: latest.status, transcribe: latest.transcribe }
  if (Object.hasOwn(latest, 'text')) projected.text = latest.text
  else delete projected.text
  if (latest.refine) projected.refine = latest.refine
  else delete projected.refine
  return projected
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

function listEntries(entries, { limit, beforeId = null }) {
  const latestRetries = new Map()
  const listed = []
  let collecting = !beforeId
  let foundBefore = !beforeId

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry.retryOf) {
      if (!latestRetries.has(entry.retryOf)) latestRetries.set(entry.retryOf, entry)
      continue
    }

    const latest = latestRetries.get(entry.id) ?? null
    latestRetries.delete(entry.id)

    if (!collecting) {
      if (entry.id === beforeId) {
        collecting = true
        foundBefore = true
      }
      continue
    }

    listed.push(projectLatestAttempt(entry, latest))
    if (listed.length >= limit) break
  }

  return beforeId && !foundBefore ? [] : listed
}

function withoutAudioFile(entry) {
  const audio = { ...(entry.audio ?? {}) }
  delete audio.file
  return { ...entry, audio }
}
