// Provider contract and selection-resolved capability checks.

import { Provider } from '../core/providers/provider.js'
import { providers } from '../core/providers/registry.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

const PRESENT = { key: true }

test('every registered Provider extends the shared template', () => {
  for (const [id, provider] of providers) {
    expectTruthy(provider instanceof Provider)
    expectEqual(provider.id, id)
  }
  expectEqual([...providers.keys()].sort(), ['doubao', 'mimo', 'openai-compatible', 'qwen'])
})

test('manifest required fields are validated once by the Provider template', () => {
  const resolved = providers.get('mimo').resolve({
    providerValues: {},
    values: {},
    secretPresence: {}
  })
  expectEqual(
    resolved.issues
      .filter(issue => issue.code === 'required')
      .map(issue => issue.path)
      .sort(),
    ['providers.mimo.endpoint', 'providers.mimo.key', 'values.model']
  )
})

test('MiMo defaults to the API endpoint, is audio-only, and preserves explicit overrides', () => {
  const mimo = providers.get('mimo')
  expectEqual(mimo.manifest.support, { inputs: ['audio'], instructions: false })
  expectEqual(mimo.manifest.fields.find(field => field.key === 'endpoint').default, 'https://api.xiaomimimo.com/v1')

  const resolved = mimo.resolve({
    providerValues: { endpoint: 'https://token-plan-cn.xiaomimimo.com/v1' },
    values: { model: 'mimo-v2.5-asr' },
    secretPresence: PRESENT
  })
  expectEqual(resolved.issues, [])
  expectEqual(resolved.config.endpoint, 'https://token-plan-cn.xiaomimimo.com/v1')
  expectEqual(resolved.capabilities, { inputs: ['audio'], instructions: false, context: false })

  const invalidScheme = mimo.resolve({
    providerValues: { endpoint: 'http://insecure.example/v1' },
    values: { model: 'mimo-v2.5-asr' },
    secretPresence: PRESENT
  })
  expectEqual(invalidScheme.issues[0]?.code, 'invalid')
})

test('Doubao presents Model while forwarding it as the Speech API resource ID', () => {
  const doubao = providers.get('doubao')
  expectEqual(doubao.manifest.selectionFields.find(field => field.key === 'model').label, 'Model')
  const resolved = doubao.resolve({
    providerValues: { endpoint: 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash' },
    values: { model: 'volc.bigasr.auc_turbo' },
    secretPresence: PRESENT
  })
  expectEqual(resolved.config.resourceId, 'volc.bigasr.auc_turbo')
})

test('manifest support is discovery only and resolved capabilities are explicit', () => {
  const qwen = providers.get('qwen')
  expectEqual(qwen.manifest.support.inputs, ['audio'])
  expectEqual(
    qwen.manifest.fields.find(field => field.key === 'endpoint').default,
    'https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation'
  )
  const resolved = qwen.resolve({
    providerValues: { endpoint: '' },
    values: { model: 'qwen-audio-3.1-asr-flash' },
    secretPresence: PRESENT
  })
  expectEqual(resolved.capabilities, {
    inputs: ['audio'],
    instructions: false,
    context: true,
    contextMaxChars: 2000
  })
})

test('OpenAI-compatible accepts http/https base URLs, arbitrary models, and standard reasoningEffort', () => {
  const provider = providers.get('openai-compatible')
  for (const baseUrl of ['https://api.openai.com/v1', 'http://localhost:11434/v1']) {
    const resolved = provider.resolve({
      providerValues: { baseUrl },
      values: { model: 'custom-model-id' },
      secretPresence: PRESENT
    })
    expectEqual(resolved.issues, [], baseUrl)
    expectEqual(resolved.config.reasoningEffort, 'default')
    expectEqual(resolved.capabilities, { inputs: ['text'], instructions: true, context: true })
  }

  const off = provider.resolve({
    providerValues: { baseUrl: 'https://api.openai.com/v1' },
    values: { model: 'gpt-5.4-mini', reasoningEffort: 'none' },
    secretPresence: PRESENT
  })
  expectEqual(off.issues, [])
  expectEqual(off.config.reasoningEffort, 'none')

  const invalid = provider.resolve({
    providerValues: { baseUrl: 'ftp://example.test/v1' },
    values: { model: 'custom-model-id' },
    secretPresence: PRESENT
  })
  expectEqual(invalid.issues[0]?.code, 'invalid')
})

await run()
