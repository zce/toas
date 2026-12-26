// Cross-provider Processor behavior: shared status classification,
// cancellation handling, malformed-response errors, and wire contracts.

import { doubaoProvider } from '../core/providers/doubao.js'
import { mimoProvider } from '../core/providers/mimo.js'
import { openaiCompatibleProvider } from '../core/providers/openai-compatible.js'
import { qwenProvider } from '../core/providers/qwen.js'
import { expectEqual, run, test } from './harness.js'

const encoder = new TextEncoder()
const AUDIO = {
  kind: 'audio',
  base64: 'UklGRg==',
  mimeType: 'audio/wav',
  durationMs: 1000
}

function encodeBody(value) {
  return encoder.encode(JSON.stringify(value))
}

function createProcessor({ provider, providerValues, values, transport, role = 'primary' }) {
  const resolved = provider.resolve({
    providerValues,
    values,
    secretPresence: { key: true },
    role
  })
  expectEqual(resolved.issues, [])
  return provider.create(resolved.config, { key: 'secret' }, { transport })
}

function processorCases(transport) {
  return [
    {
      label: 'Qwen',
      processor: createProcessor({
        provider: qwenProvider,
        providerValues: {},
        values: { model: 'qwen-audio-3.1-asr-flash' },
        transport
      }),
      input: AUDIO
    },
    {
      label: 'Doubao',
      processor: createProcessor({
        provider: doubaoProvider,
        providerValues: { endpoint: 'https://example.test' },
        values: { model: 'volc.bigasr.auc_turbo' },
        transport
      }),
      input: AUDIO
    },
    {
      label: 'MiMo',
      processor: createProcessor({
        provider: mimoProvider,
        providerValues: { endpoint: 'https://example.test/v1' },
        values: { model: 'mimo-v2.5-asr' },
        transport
      }),
      input: AUDIO
    },
    {
      label: 'OpenAI-compatible',
      processor: createProcessor({
        provider: openaiCompatibleProvider,
        providerValues: { baseUrl: 'https://example.test/v1' },
        values: { model: 'custom-model' },
        role: 'refine',
        transport
      }),
      input: { kind: 'text', text: 'hello' }
    }
  ]
}

async function processError(processor, input, signal = null) {
  try {
    await processor.process({
      input,
      context: { text: '' },
      instructions: '',
      signal
    })
  } catch (error) {
    return error
  }
  return null
}

test('remote processors share standard HTTP status classification', async () => {
  const transport = {
    async send() {
      return {
        status: 429,
        headers: {},
        body: encodeBody({ error: { message: 'slow down' } })
      }
    }
  }

  for (const { label, processor, input } of processorCases(transport)) {
    const error = await processError(processor, input)
    expectEqual(error?.category, 'rate-limited', `${label} category`)
    expectEqual(error?.status, 429, `${label} status`)
    expectEqual(error?.message.includes('slow down'), true, `${label} detail`)
  }
})

test('remote processors preserve cancellation after transport returns', async () => {
  const transport = {
    async send(_request, signal) {
      signal.aborted = true
      return { status: 500, headers: {}, body: encodeBody({}) }
    }
  }

  for (const { label, processor, input } of processorCases(transport)) {
    const signal = { aborted: false }
    const error = await processError(processor, input, signal)
    expectEqual(error?.category, 'cancelled', `${label} category`)
  }
})

test('remote processors reject malformed JSON responses consistently', async () => {
  const transport = {
    async send() {
      return {
        status: 200,
        headers: { 'x-api-status-code': '20000000' },
        body: encoder.encode('{not-json')
      }
    }
  }

  for (const { label, processor, input } of processorCases(transport)) {
    const error = await processError(processor, input)
    expectEqual(error?.category, 'invalid-response', `${label} category`)
  }
})

test('MiMo transcription sends audio with asr_options and no vendor thinking flag', async () => {
  let requestBody = null
  const transport = {
    async send(request) {
      requestBody = JSON.parse(new TextDecoder().decode(request.body))
      return {
        status: 200,
        headers: {},
        body: encodeBody({ choices: [{ message: { content: 'recognized' } }] })
      }
    }
  }
  const processor = createProcessor({
    provider: mimoProvider,
    providerValues: { endpoint: 'https://example.test/v1' },
    values: { model: 'mimo-v2.5-asr', language: 'zh' },
    transport
  })
  await processor.process({
    input: AUDIO,
    context: { text: '' },
    instructions: '',
    signal: null
  })
  expectEqual(requestBody.asr_options, { language: 'zh' })
  expectEqual(Object.hasOwn(requestBody, 'thinking'), false)
})

test('OpenAI-compatible Refine omits reasoning_effort by default and sends reasoning_effort none when Off', async () => {
  async function requestFor(reasoningEffort) {
    let requestBody = null
    const transport = {
      async send(request) {
        requestBody = JSON.parse(new TextDecoder().decode(request.body))
        return {
          status: 200,
          headers: {},
          body: encodeBody({ choices: [{ message: { content: 'refined' } }] })
        }
      }
    }
    const processor = createProcessor({
      provider: openaiCompatibleProvider,
      providerValues: { baseUrl: 'https://example.test/v1' },
      values: { model: 'gemma4', ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
      role: 'refine',
      transport
    })
    await processor.process({
      input: { kind: 'text', text: 'hello' },
      context: { text: '' },
      instructions: '',
      signal: null
    })
    return requestBody
  }

  const defaultBody = await requestFor()
  expectEqual(defaultBody.model, 'gemma4')
  expectEqual(defaultBody.stream, false)
  expectEqual(Object.hasOwn(defaultBody, 'reasoning_effort'), false)
  expectEqual(Object.hasOwn(defaultBody, 'thinking'), false)

  const offBody = await requestFor('none')
  expectEqual(offBody.reasoning_effort, 'none')
  expectEqual(Object.hasOwn(offBody, 'thinking'), false)

  const explicitDefaultBody = await requestFor('default')
  expectEqual(Object.hasOwn(explicitDefaultBody, 'reasoning_effort'), false)
})

await run()
