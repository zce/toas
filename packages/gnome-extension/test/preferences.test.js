// Preferences view-model, Context/Banner state evaluation, AI optimization
// prompt builder, and Pango markup safety checks.
import GLib from 'gi://GLib'

import { providers as registry } from '../core/providers/registry.js'
import { secretKey } from '../core/process.js'
import { normalizeProcessingConfig, toCoreConfig } from '../host/config.js'
import { HUD_THEMES, getHudTheme } from '../ui/hud/engine.js'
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
  expectEqual(qwenOnly.context.description, 'Reference text used by Transcription.')

  const bothConfig = normalizeProcessingConfig({}, providers)
  bothConfig.refine.enabled = true
  bothConfig.refine.baseUrl = 'https://api.example.com/v1'
  bothConfig.refine.model = 'gpt-4o-mini'
  const both = evaluate({ config: bothConfig, secrets: { ...qwenKey, ...refineKey } })
  expectEqual(both.context.supported, true)
  expectEqual(both.context.description, 'Reference text used by Transcription and Refine.')

  const mimoOnlyConfig = normalizeProcessingConfig({ transcription: { provider: 'mimo' } }, providers)
  const mimoOnly = evaluate({ config: mimoOnlyConfig, secrets: mimoKey })
  expectEqual(mimoOnly.context.supported, false)
  expectEqual(mimoOnly.context.description, 'Not used by the selected transcription provider.')

  const mimoPlusRefineConfig = normalizeProcessingConfig({ transcription: { provider: 'mimo' } }, providers)
  mimoPlusRefineConfig.refine.enabled = true
  mimoPlusRefineConfig.refine.baseUrl = 'https://api.example.com/v1'
  mimoPlusRefineConfig.refine.model = 'gpt-4o-mini'
  const mimoPlusRefine = evaluate({ config: mimoPlusRefineConfig, secrets: { ...mimoKey, ...refineKey } })
  expectEqual(mimoPlusRefine.context.supported, true)
  expectEqual(mimoPlusRefine.context.description, 'Reference text used by Refine only.')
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
    transcriptionSupportsContext: true,
    transcriptionContextMaxChars: 2000,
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

  // Provider without Context capability or char cap omits limit and Refine sections.
  const noContextPrompt = buildOptimizationPrompt({
    target: 'context',
    context: '',
    refineEnabled: false,
    transcriptionSupportsContext: false,
    transcriptionContextMaxChars: null,
    history: []
  })
  expectEqual(noContextPrompt.includes('2,000 characters'), false)
  expectEqual(noContextPrompt.includes('Current Refine Instructions'), false)
  expectTruthy(noContextPrompt.includes('does not use Context'))
  expectTruthy(noContextPrompt.includes('No local history entries available'))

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

test('hud-theme schema defaults to braid and Preferences derives selector options from all themes', () => {
  const [, schemaBytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/schemas/org.gnome.shell.extensions.toas.gschema.xml`)
  const schema = new TextDecoder().decode(schemaBytes)
  const key = schema.match(/<key name="hud-theme"[^>]*>[\s\S]*?<\/key>/)?.[0] ?? ''
  expectTruthy(key.includes('type="s"'), 'hud-theme must be a plain string key')
  expectTruthy(key.includes("<default>'braid'</default>"))
  expectTruthy(key.includes('<summary>HUD theme</summary>'))
  expectTruthy(key.includes('Visual theme used by the voice HUD across recording, processing and exit states'))

  for (const theme of HUD_THEMES) {
    expectTruthy(typeof theme.id === 'string' && theme.id.length > 0)
    expectTruthy(typeof theme.label === 'string' && theme.label.length > 0)
    expectTruthy(typeof theme.description === 'string' && theme.description.length > 0)
    expectEqual(getHudTheme(theme.id).id, theme.id)
  }
  expectEqual(getHudTheme('ribbon').label, 'Ribbon')
  expectEqual(getHudTheme('removed-theme').id, 'braid')

  const store = { 'hud-theme': 'ribbon' }
  const settings = {
    get_string: key => store[key] ?? '',
    set_string: (key, value) => { store[key] = value }
  }
  expectEqual(getHudTheme(settings.get_string('hud-theme')).label, 'Ribbon')
  settings.set_string('hud-theme', 'reel')
  expectEqual(getHudTheme(settings.get_string('hud-theme')).id, 'reel')
  settings.set_string('hud-theme', 'removed-theme')
  expectEqual(getHudTheme(settings.get_string('hud-theme')).id, 'braid')

  const pagesPath = `${GLib.get_current_dir()}/ui/prefs/pages.js`
  const [, pageBytes] = GLib.file_get_contents(pagesPath)
  const source = new TextDecoder().decode(pageBytes)
  expectTruthy(source.includes("from '../hud/engine.js'"))
  expectTruthy(source.includes("title: 'HUD theme'"))
  expectTruthy(source.includes("new Adw.PreferencesGroup({ title: 'Appearance' })"))
  expectEqual(source.includes("new Adw.PreferencesGroup({ title: 'HUD' })"), false)
  expectTruthy(source.includes('addAll(page, [recordingGroup, outputGroup, historyGroup, topBarGroup, appearanceGroup, feedbackGroup])'))
  expectTruthy(source.includes('options: HUD_THEMES.map(theme => ({ value: theme.id, label: theme.label }))'))
  expectTruthy(source.includes('subtitle: selectedTheme.description'))
  expectTruthy(source.includes("settings.set_string('hud-theme', value)"))
  expectTruthy(source.includes("getHudTheme(settings.get_string('hud-theme'))"))
})

await run()
