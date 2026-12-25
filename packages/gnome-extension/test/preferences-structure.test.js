// Preferences view-model behavior and GTK/libadwaita structural checks.

import GLib from 'gi://GLib'

import { normalizeProcessingConfig, toCoreConfig } from '../host/config.js'
import { providers } from '../core/providers/registry.js'
import {
  evaluateProcessingState,
  normalizeEndpointOverride,
  panelPositionSubtitle,
  shouldOpenProcessingFirst
} from '../ui/prefs/model.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

const root = GLib.get_current_dir()
const read = path => new TextDecoder().decode(GLib.file_get_contents(`${root}/${path}`)[1])

function evaluate(partial, secrets = {}, envLookup = () => null) {
  const config = normalizeProcessingConfig(partial, providers)
  const coreConfig = toCoreConfig(config, providers)
  return evaluateProcessingState({ config, coreConfig, secrets, providers, envLookup })
}

test('Context description honestly reflects which active stages receive it', () => {
  const qwenOnly = evaluate({ transcription: { provider: 'qwen' }, refine: { enabled: false } }, { 'providers/qwen/key': 'k' })
  expectEqual(qwenOnly.context.supported, true)
  expectEqual(qwenOnly.context.description, 'Shared reference text — used by Transcription (Qwen).')

  const qwenAndRefine = evaluate(
    {
      transcription: { provider: 'qwen' },
      refine: { enabled: true, baseUrl: 'https://api.example/v1', model: 'm' }
    },
    { 'providers/qwen/key': 'k', 'providers/openai-compatible/key': 'r' }
  )
  expectEqual(qwenAndRefine.context.supported, true)
  expectEqual(qwenAndRefine.context.description, 'Shared reference text — used by Transcription (Qwen) and Refine.')

  const mimoOnly = evaluate({ transcription: { provider: 'mimo' }, refine: { enabled: false } }, { 'providers/mimo/key': 'k' })
  expectEqual(mimoOnly.context.supported, false)
  expectEqual(mimoOnly.context.description, 'Not used by MiMo transcription.')

  const mimoAndRefine = evaluate(
    {
      transcription: { provider: 'mimo' },
      refine: { enabled: true, baseUrl: 'https://api.example/v1', model: 'm' }
    },
    { 'providers/mimo/key': 'k', 'providers/openai-compatible/key': 'r' }
  )
  expectEqual(mimoAndRefine.context.supported, true)
  expectEqual(mimoAndRefine.context.description, 'Shared reference text — used by Refine (not used by MiMo transcription).')
})

test('readiness banner prioritizes Transcription errors, then Refine by failure policy', () => {
  const missingPrimary = evaluate({ transcription: { provider: 'qwen' }, refine: { enabled: false } }, {})
  expectEqual(missingPrimary.banner, {
    revealed: true,
    style: 'error',
    title: 'Transcription: Qwen API key is required'
  })

  const refineMissingUrl = evaluate(
    { transcription: { provider: 'qwen' }, refine: { enabled: true, baseUrl: '', model: 'gemma4', onError: 'fallback' } },
    { 'providers/qwen/key': 'k', 'providers/openai-compatible/key': 'r' }
  )
  expectEqual(refineMissingUrl.banner, {
    revealed: true,
    style: 'warning',
    title: 'Refine: Base URL is required'
  })

  const refineAbortMissingKey = evaluate(
    { transcription: { provider: 'qwen' }, refine: { enabled: true, baseUrl: 'https://ollama.com/v1', model: 'gemma4', onError: 'abort' } },
    { 'providers/qwen/key': 'k' }
  )
  expectEqual(refineAbortMissingKey.banner, {
    revealed: true,
    style: 'error',
    title: 'Refine: API key is required'
  })

  const refineInvalidUrl = evaluate(
    { transcription: { provider: 'qwen' }, refine: { enabled: true, baseUrl: 'not-a-url', model: 'gemma4', onError: 'fallback' } },
    { 'providers/qwen/key': 'k', 'providers/openai-compatible/key': 'r' }
  )
  expectEqual(refineInvalidUrl.banner, {
    revealed: true,
    style: 'warning',
    title: 'Refine: Base URL must use http or https'
  })

  const ready = evaluate(
    { transcription: { provider: 'qwen' }, refine: { enabled: true, baseUrl: 'http://localhost:11434/v1', model: 'gemma4', onError: 'abort' } },
    { 'providers/qwen/key': 'k', 'providers/openai-compatible/key': 'ollama' }
  )
  expectEqual(ready.banner, { revealed: false, style: null, title: '' })
})

test('Transcription Advanced endpoint status reflects default, custom, and env overrides', () => {
  const defaultState = evaluate({ transcription: { provider: 'qwen' } }, { 'providers/qwen/key': 'k' })
  expectEqual(defaultState.transcriptionAdvanced.subtitle, '')

  const customState = evaluate(
    { transcription: { provider: 'qwen', providers: { qwen: { model: 'qwen-audio-3.1-asr-flash', endpoint: 'https://custom.example/gen' } } } },
    { 'providers/qwen/key': 'k' }
  )
  expectEqual(customState.transcriptionAdvanced.subtitle, 'Custom endpoint')

  const envState = evaluate(
    { transcription: { provider: 'qwen' } },
    { 'providers/qwen/key': 'k' },
    () => ({ name: 'TOAS_QWEN_ENDPOINT', value: 'https://env.example/gen' })
  )
  expectEqual(envState.transcriptionAdvanced.subtitle, 'Using TOAS_QWEN_ENDPOINT')
})

test('endpoint override normalization avoids pinning default URLs', () => {
  const defaultUrl = 'https://api.xiaomimimo.com/v1'
  expectEqual(normalizeEndpointOverride('', defaultUrl), undefined)
  expectEqual(normalizeEndpointOverride('   ', defaultUrl), undefined)
  expectEqual(normalizeEndpointOverride(defaultUrl, defaultUrl), undefined)
  expectEqual(normalizeEndpointOverride(' https://token-plan-cn.xiaomimimo.com/v1 ', defaultUrl), 'https://token-plan-cn.xiaomimimo.com/v1')
})

test('panel position subtitle explains center clock shift only when centered', () => {
  expectEqual(panelPositionSubtitle('left'), '')
  expectEqual(panelPositionSubtitle('right'), '')
  expectTruthy(panelPositionSubtitle('center').includes('clock') || panelPositionSubtitle('center').includes('Clock'))
})

test('unconfigured state opens Processing page first', () => {
  const unconfiguredSettings = {
    get_string: key => (key === 'processing-config' ? '{}' : ''),
    get_value: () => ({ deep_unpack: () => ({}) })
  }
  const configuredSettings = {
    get_string: key => (key === 'processing-config' ? '{}' : ''),
    get_value: () => ({ deep_unpack: () => ({ 'providers/qwen/key': 'k' }) })
  }
  expectEqual(shouldOpenProcessingFirst(unconfiguredSettings, providers), true)
  expectEqual(shouldOpenProcessingFirst(configuredSettings, providers), false)
})

test('Preferences mounts three native Adw pages and routes first-run to Processing', () => {
  const prefs = read('prefs.js')
  const pages = read('ui/prefs/pages.js')
  const widgets = read('ui/prefs/widgets.js')
  const indicator = read('ui/indicator.js')

  expectTruthy(prefs.includes('window.set_default_size(780, 760)'))
  expectTruthy(prefs.includes('window.add(generalPage)'))
  expectTruthy(prefs.includes('window.add(processingPage)'))
  expectTruthy(prefs.includes('window.add(recordingPage)'))
  expectTruthy(prefs.includes('window.set_visible_page(processingPage)'))

  expectTruthy(pages.includes("title: 'General'"))
  expectTruthy(pages.includes("title: 'Processing'"))
  expectTruthy(pages.includes("title: 'Recording & Privacy'"))
  expectTruthy(pages.includes('page.add(contextGroup)'))
  expectTruthy(pages.includes('page.add(transcriptionGroup)'))
  expectTruthy(pages.includes('page.add(refineGroup)'))
  expectTruthy(pages.includes("title: 'Top bar area'"))
  expectTruthy(pages.includes("title: 'Slot index'"))
  expectTruthy(pages.includes("title: 'Reasoning'"))
  expectTruthy(pages.includes("settings.bind('private-mode', privateModeRow, 'active'"))
  expectEqual(indicator.includes('toas-private-mode'), false)

  // Markup-sensitive dynamic controls keep use_markup disabled.
  expectTruthy(pages.includes("new Adw.Banner({ title: '', revealed: false, use_markup: false })"))
  expectTruthy(widgets.includes("new Adw.ActionRow({ title, subtitle: '', use_markup: false })"))
  expectTruthy(widgets.includes('new Adw.PasswordEntryRow({ title, use_markup: false })'))
  expectTruthy(widgets.includes('new Adw.EntryRow({ title, use_markup: false })'))

  // No unescaped '&' in PreferencesGroup titles (which parse Pango markup).
  const groupTitles = [...pages.matchAll(/new Adw\.PreferencesGroup\(\{[^}]*title:\s*'([^']*)'/g)].map(m => m[1])
  expectTruthy(groupTitles.length >= 6)
  for (const title of groupTitles) {
    expectEqual(/(?<!&amp)&(?!amp;)/.test(title), false, `unescaped & in group title: ${title}`)
  }
})

await run()
