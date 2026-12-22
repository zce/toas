// Qwen's one synchronous Audio-ASR protocol accepts user-provided model IDs.

import { qwenProvider } from '../kernel/providers/qwen.js'
import { expectEqual, run, test } from './harness.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const AUDIO = { kind: 'audio', mimeType: 'audio/wav', sampleRate: 16000, base64: 'UklGRg==', durationMs: 1000 }
const CONTEXT = '  Names: MagicDoor, Payabli.  '
const ENDPOINT = 'https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation'

function resolve(model = 'qwen-audio-3.1-asr-flash') {
  return qwenProvider.resolve({
    providerValues: { endpoint: '' },
    values: { model },
    secretPresence: { key: true }
  })
}

async function send({
  model,
  context = CONTEXT,
  input = AUDIO,
  response = { output: { text: 'ok' }, usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
  status = 200
}) {
  const resolved = resolve(model)
  expectEqual(resolved.issues, [])
  let request
  const processor = qwenProvider.create(resolved.config, { key: 'secret' }, {
    transport: {
      async send(value) {
        request = { ...value, body: JSON.parse(decoder.decode(value.body)) }
        return { status, headers: {}, body: encoder.encode(JSON.stringify(response)) }
      }
    }
  })
  let result = null, error = null
  try { result = await processor.process({ input, context: { text: context }, signal: null }) }
  catch (caught) { error = caught }
  return { request, result, error }
}

test('Qwen has one Audio-ASR endpoint and input_audio envelope', async () => {
  const { request, result } = await send({})
  expectEqual(request.url, ENDPOINT)
  expectEqual(request.body.model, 'qwen-audio-3.1-asr-flash')
  expectEqual(request.headers['X-DashScope-SSE'], 'disable')
  expectEqual(request.body.parameters, { format: 'wav', sample_rate: '16000' })
  expectEqual(request.body.input.messages, [
    { role: 'user', content: [{ type: 'input_text', text: CONTEXT }] },
    { role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,UklGRg==' } }] }
  ])
  expectEqual(result.text, 'ok')
  expectEqual(result.usage, { inputTokens: 10, outputTokens: 2, totalTokens: 12 })
})

test('Qwen accepts unlisted model IDs without guessing another protocol', async () => {
  const { request, result } = await send({ model: 'future-synchronous-asr', context: '' })
  expectEqual(request.body.model, 'future-synchronous-asr')
  expectEqual(request.body.input.messages.length, 1)
  expectEqual(request.body.input.messages[0].content[0].type, 'input_audio')
  expectEqual(request.body.parameters, { format: 'wav', sample_rate: '16000' })
  expectEqual(result.text, 'ok')
})

test('Qwen sends protocol-wide format and sample rate without 3.1-only fields', async () => {
  const hi = await send({ input: { ...AUDIO, mimeType: 'audio/wav; codecs=1', sampleRate: 24000 } })
  expectEqual(hi.request.body.parameters, { format: 'wav', sample_rate: '24000' })
  expectEqual(Object.hasOwn(hi.request.body.parameters, 'speaker_diarization_enabled'), false)
  expectEqual(Object.hasOwn(hi.request.body.parameters, 'keep_dialect'), false)

  const mp3 = await send({ input: { ...AUDIO, mimeType: 'audio/mpeg', sampleRate: undefined } })
  expectEqual(mp3.request.body.parameters, { format: 'mp3' })

  const invalid = await send({ input: { ...AUDIO, sampleRate: 'not-a-rate' } })
  expectEqual(invalid.request.body.parameters, { format: 'wav' })
})

test('Qwen spreads long Context across documented context turns', async () => {
  const long = 'TermOne, TermTwo, '.repeat(30)
  const { request } = await send({ context: long })
  const messages = request.body.input.messages
  const contextMessages = messages.slice(0, -1)
  const chunks = contextMessages.map(message => message.content[0].text)

  expectEqual(messages[messages.length - 1].content[0].type, 'input_audio')
  expectEqual(contextMessages.length > 1, true)
  expectEqual(contextMessages.length <= 5, true)
  expectEqual(contextMessages.every(message => message.role === 'user' && message.content[0].type === 'input_text'), true)
  expectEqual(chunks.every(chunk => Array.from(chunk).length <= 400), true)
  expectEqual(chunks.join(''), long)
})

test('Qwen caps long Context at five turns and truncates trailing text', async () => {
  const long = 'word '.repeat(1000)
  const { request } = await send({ context: long })
  const contextMessages = request.body.input.messages.slice(0, -1)
  const chunks = contextMessages.map(message => message.content[0].text)
  const joined = chunks.join('')

  expectEqual(contextMessages.length, 5)
  expectEqual(chunks.every(chunk => Array.from(chunk).length <= 400), true)
  expectEqual(Array.from(joined).length <= 2000, true)
  expectEqual(long.startsWith(joined), true)
})

test('Qwen native output shapes are accepted and empty output.text falls back', async () => {
  expectEqual((await send({ response: { output: { sentence: { text: 'sentence' } } } })).result.text, 'sentence')
  expectEqual((await send({ response: { output: { text: 'full text' } } })).result.text, 'full text')
  expectEqual((await send({ response: { output: { sentences: [{ text: 'one' }, { text: 'two' }] } } })).result.text, 'onetwo')
  expectEqual((await send({ response: { output: { output: { sentences: [{ text: 'nested' }] } } } })).result.text, 'nested')
  expectEqual((await send({ response: { output: { text: '', sentence: { text: 'fallback' } } } })).result.text, 'fallback')
})

test('Qwen treats documented silence as no-text but preserves other service errors', async () => {
  const silence = await send({
    status: 400,
    response: { code: 'CLIENT_ERROR', message: 'ASR_RESPONSE_HAVE_NO_WORDS' }
  })
  expectEqual(silence.error?.category, 'no-text')
  const quota = await send({
    status: 403,
    response: { code: 'AllocationQuota.FreeTierOnly', message: 'Free quota exhausted' }
  })
  expectEqual(quota.error?.status, 403)
  expectEqual(quota.error?.category, 'quota')
  expectEqual(quota.error?.message.includes('Free Quota Only'), true)
  const forbidden = await send({ status: 403, response: { code: 'PermissionDenied', message: 'Access denied' } })
  expectEqual(forbidden.error?.category, 'authentication')
})

test('Qwen classifies documented quota and rate-limit errors', async () => {
  const allocated = await send({
    status: 429,
    response: { code: 'Throttling.AllocationQuota', message: 'Allocated quota exceeded' }
  })
  expectEqual(allocated.error?.category, 'quota')
  expectEqual(allocated.error?.status, 429)

  const arrearage = await send({
    status: 403,
    response: { code: 'Arrearage', message: 'Access denied, please make sure your account is in good standing.' }
  })
  expectEqual(arrearage.error?.category, 'quota')
  expectEqual(arrearage.error?.status, 403)

  const rate = await send({
    status: 429,
    response: { code: 'Throttling.RateQuota', message: 'Requests throttling triggered' }
  })
  expectEqual(rate.error?.category, 'rate-limited')
})

await run()
