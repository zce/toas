// Preferences view-model, Context/Banner state evaluation, AI optimization
// prompt builder, and Pango markup safety checks.
import GLib from 'gi://GLib'

import { providers as registry } from '../core/providers/registry.js'
import { secretKey } from '../core/process.js'
import { normalizeProcessingConfig, toCoreConfig } from '../host/config.js'
import {
  buildOptimizationPrompt,
  CONTEXT_PLACEHOLDER,
  describeOptimizationDialog,
  envPlaceholder,
  evaluateProcessingState,
  INSTRUCTIONS_PLACEHOLDER,
  normalizeEndpointOverride,
  panelPositionSubtitle,
  shouldOpenProcessingFirst
} from '../ui/prefs/model.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

const providers = new Map(registry)

function evaluate({ config = normalizeProcessingConfig({}, providers), secrets = {}, envLookup = () => null } = {}) {
  const coreConfig = toCoreConfig(config, providers, { resolveEnv: false })
  return evaluateProcessingState({ config, coreConfig, secrets, providers, envLookup })
}

test('evaluateProcessingState describes Context usage across all provider combinations', () => {
  const qwenKey = { [secretKey('qwen', 'key')]: 'secret' }
  const mimoKey = { [secretKey('mimo', 'key')]: 'secret' }
  const refineKey = { [secretKey('openai-compatible', 'key')]: 'secret' }

  const qwenOnly = evaluate({ secrets: qwenKey })
  expectEqual(qwenOnly.context.supported, true)
  expectEqual(qwenOnly.context.description, 'Shared reference text — used by Transcription (Qwen).')

  const bothConfig = normalizeProcessingConfig({}, providers)
  bothConfig.refine.enabled = true
  bothConfig.refine.baseUrl = 'https://api.example.com/v1'
  bothConfig.refine.model = 'gpt-4o-mini'
  const both = evaluate({ config: bothConfig, secrets: { ...qwenKey, ...refineKey } })
  expectEqual(both.context.supported, true)
  expectEqual(both.context.description, 'Shared reference text — used by Transcription (Qwen) and Refine.')

  const mimoOnlyConfig = normalizeProcessingConfig({ transcription: { provider: 'mimo' } }, providers)
  const mimoOnly = evaluate({ config: mimoOnlyConfig, secrets: mimoKey })
  expectEqual(mimoOnly.context.supported, false)
  expectEqual(mimoOnly.context.description, 'Not used by MiMo transcription.')

  const mimoPlusRefineConfig = normalizeProcessingConfig({ transcription: { provider: 'mimo' } }, providers)
  mimoPlusRefineConfig.refine.enabled = true
  mimoPlusRefineConfig.refine.baseUrl = 'https://api.example.com/v1'
  mimoPlusRefineConfig.refine.model = 'gpt-4o-mini'
  const mimoPlusRefine = evaluate({ config: mimoPlusRefineConfig, secrets: { ...mimoKey, ...refineKey } })
  expectEqual(mimoPlusRefine.context.supported, true)
  expectEqual(mimoPlusRefine.context.description, 'Shared reference text — used by Refine (not used by MiMo transcription).')
})

test('evaluateProcessingState prioritizes Transcription errors and styles Refine issues by onError', () => {
  const missingPrimary = evaluate({ secrets: {} })
  expectEqual(missingPrimary.banner.revealed, true)
  expectEqual(missingPrimary.banner.style, 'error')
  expectEqual(missingPrimary.banner.title.startsWith('Transcription: '), true)

  const refineWarnConfig = normalizeProcessingConfig({}, providers)
  refineWarnConfig.refine.enabled = true
  refineWarnConfig.refine.onError = 'fallback'
  const refineWarn = evaluate({ config: refineWarnConfig, secrets: { [secretKey('qwen', 'key')]: 'secret' } })
  expectEqual(refineWarn.banner.revealed, true)
  expectEqual(refineWarn.banner.style, 'warning')
  expectEqual(refineWarn.banner.title.startsWith('Refine: '), true)
  expectEqual(refineWarn.banner.title.includes('OpenAI-compatible'), false)

  const refineAbortConfig = normalizeProcessingConfig({}, providers)
  refineAbortConfig.refine.enabled = true
  refineAbortConfig.refine.onError = 'abort'
  const refineAbort = evaluate({ config: refineAbortConfig, secrets: { [secretKey('qwen', 'key')]: 'secret' } })
  expectEqual(refineAbort.banner.style, 'error')

  const healthy = evaluate({ secrets: { [secretKey('qwen', 'key')]: 'secret' } })
  expectEqual(healthy.banner, { revealed: false, style: null, title: '' })
})

test('evaluateProcessingState summarizes Transcription and Refine Advanced state', () => {
  const secrets = { [secretKey('qwen', 'key')]: 'secret' }

  const def = evaluate({ secrets })
  expectEqual(def.transcriptionAdvanced.hasEndpoint, true)
  expectEqual(def.transcriptionAdvanced.subtitle, '')
  expectEqual(def.refineAdvanced.subtitle, '')

  const env = evaluate({
    secrets,
    envLookup: () => ({ name: 'TOAS_QWEN_ENDPOINT', value: 'https://env.example.test' })
  })
  expectEqual(env.transcriptionAdvanced.subtitle, 'Using TOAS_QWEN_ENDPOINT')

  const customConfig = normalizeProcessingConfig({}, providers)
  customConfig.transcription.providers.qwen.endpoint = 'https://custom.example.test/gen'
  customConfig.refine.reasoningEffort = 'none'
  customConfig.refine.onError = 'abort'
  const custom = evaluate({ config: customConfig, secrets })
  expectEqual(custom.transcriptionAdvanced.subtitle, 'Custom endpoint')
  expectEqual(custom.refineAdvanced.subtitle, 'Reasoning off · Fail on error')

  const mimoConfig = normalizeProcessingConfig({
    transcription: { provider: 'mimo', providers: { mimo: { model: 'mimo-v2.5-asr', language: 'zh', endpoint: 'https://token-plan-cn.xiaomimimo.com/v1' } } }
  }, providers)
  const mimo = evaluate({ config: mimoConfig, secrets: { [secretKey('mimo', 'key')]: 'secret' } })
  expectEqual(mimo.transcriptionAdvanced.subtitle, 'zh · Custom endpoint')
})

test('describeOptimizationDialog reports history counts and privacy guarantee accurately', () => {
  expectTruthy(describeOptimizationDialog([]).includes('no local history yet'))
  expectTruthy(describeOptimizationDialog([{ status: 'ok', text: 'hello' }]).includes('1 recent local voice input '))
  expectTruthy(describeOptimizationDialog([
    { status: 'ok', text: 'a' },
    { status: 'error', transcribe: { error: { code: 'network' } } },
    { status: 'ok', text: 'b' }
  ]).includes('2 recent local voice inputs'))
})

test('envPlaceholder and multiline placeholders provide actionable examples', () => {
  expectEqual(envPlaceholder({ fallback: 'Paste API key', envNames: ['TOAS_QWEN_API_KEY'], activeEnv: { name: 'TOAS_QWEN_API_KEY' } }), 'Using TOAS_QWEN_API_KEY')
  expectEqual(envPlaceholder({ fallback: 'Paste API key', envNames: ['TOAS_QWEN_API_KEY'] }), 'Paste API key, or set TOAS_QWEN_API_KEY')
  expectEqual(envPlaceholder({ fallback: 'https://api.openai.com/v1', envNames: [] }), 'https://api.openai.com/v1')
  expectTruthy(CONTEXT_PLACEHOLDER.includes('Example:'))
  expectTruthy(INSTRUCTIONS_PLACEHOLDER.includes('Example:'))
})

test('normalizeEndpointOverride, panelPositionSubtitle, and initial page selection', () => {
  expectEqual(normalizeEndpointOverride('  ', 'https://default'), undefined)
  expectEqual(normalizeEndpointOverride('https://default', 'https://default'), undefined)
  expectEqual(normalizeEndpointOverride(' https://custom ', 'https://default'), 'https://custom')

  expectTruthy(panelPositionSubtitle('center').includes('Clock'))
  expectEqual(panelPositionSubtitle('left'), '')
  expectEqual(panelPositionSubtitle('right'), '')

  const makeSettings = (strings = {}, secrets = {}) => ({
    get_string: key => strings[key] ?? '',
    get_value: key => (key === 'provider-secrets' ? GLib.Variant.new('a{ss}', secrets) : null)
  })
  expectEqual(shouldOpenProcessingFirst(makeSettings(), providers), true)
  expectEqual(shouldOpenProcessingFirst(makeSettings({}, { 'providers/qwen/key': 'k' }), providers), false)
})

test('buildOptimizationPrompt builds Context and Refine prompts with recent history and no secrets', () => {
  const history = [
    {
      id: '1',
      status: 'ok',
      text: 'Use Libadwaita PreferencesGroup.',
      transcribe: { text: 'use lib adwaita preferences group', requestId: 'req-1' },
      refine: { text: 'Use Libadwaita PreferencesGroup.' },
      audio: { file: '/secret/path/1.wav' }
    },
    {
      id: '2',
      status: 'error',
      transcribe: { error: { code: 'authentication', message: 'Bearer secret-token' } }
    },
    {
      id: '3',
      status: 'ok',
      text: 'Plain transcript line'
    }
  ]

  const contextPrompt = buildOptimizationPrompt({
    target: 'context',
    context: 'Projects: toas, GNOME Shell',
    instructions: 'Fix punctuation only.',
    refineEnabled: true,
    transcriptionProvider: 'qwen',
    transcriptionLabel: 'Qwen',
    transcriptionSupportsContext: true,
    history
  })

  expectTruthy(contextPrompt.includes('optimize my **Context**'))
  expectTruthy(contextPrompt.includes('2,000 characters'))
  expectTruthy(contextPrompt.includes('Projects: toas, GNOME Shell'))
  expectTruthy(contextPrompt.includes('Fix punctuation only.'))
  expectTruthy(contextPrompt.includes('1. Raw: use lib adwaita preferences group\n   Refined: Use Libadwaita PreferencesGroup.'))
  expectTruthy(contextPrompt.includes('2. Plain transcript line'))
  expectEqual(contextPrompt.includes('Bearer secret-token'), false)
  expectEqual(contextPrompt.includes('/secret/path/1.wav'), false)

  // Non-Qwen provider without Refine omits Qwen limit and Refine sections.
  const mimoPrompt = buildOptimizationPrompt({
    target: 'context',
    context: '',
    refineEnabled: false,
    transcriptionProvider: 'mimo',
    transcriptionLabel: 'MiMo',
    transcriptionSupportsContext: false,
    history: []
  })
  expectEqual(mimoPrompt.includes('2,000 characters'), false)
  expectEqual(mimoPrompt.includes('Current Refine Instructions'), false)
  expectTruthy(mimoPrompt.includes('does not use Context'))
  expectTruthy(mimoPrompt.includes('No local history entries available'))

  // Refine prompt focuses on Instructions and includes Context as reference.
  const refinePrompt = buildOptimizationPrompt({
    target: 'refine',
    context: 'Terms: Wayland, PipeWire',
    instructions: 'Keep technical terms in English.',
    refineEnabled: true,
    history
  })
  expectTruthy(refinePrompt.includes('optimize my **Refine Instructions**'))
  expectTruthy(refinePrompt.includes('Keep technical terms in English.'))
  expectTruthy(refinePrompt.includes('Terms: Wayland, PipeWire'))
  expectTruthy(refinePrompt.includes('Raw: use lib adwaita preferences group'))
})

test('Adw.PreferencesGroup titles avoid unescaped Pango ampersands', () => {
  const pagesPath = `${GLib.get_current_dir()}/ui/prefs/pages.js`
  const [, bytes] = GLib.file_get_contents(pagesPath)
  const source = new TextDecoder().decode(bytes)

  for (const match of source.matchAll(/new Adw\.PreferencesGroup\(\{[^}]*title:\s*'([^']+)'/g)) {
    const title = match[1]
    expectEqual(/&(?!amp;|lt;|gt;|quot;|apos;)/.test(title), false, `Unescaped & in PreferencesGroup title "${title}"`)
  }
})

await run()
