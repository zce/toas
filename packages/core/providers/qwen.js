// Qwen Provider: synchronous DashScope Audio-ASR HTTP protocol.

import { cancelledError, processingError, serviceErrorFromHttpStatus } from '../error.js'
import { decodeJson, encodeJson, Provider, tryDecodeJson } from './provider.js'

const DEFAULT_ENDPOINT = 'https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation'
const CONTEXT_MESSAGE_LIMIT = 400
const CONTEXT_MESSAGE_COUNT = 5
const CONTEXT_BREAK_CHARS = /[\s,.;:!?，。；：！？、]/

const AUDIO_FORMATS = {
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/mp3': 'mp3',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/wav': 'wav',
  'audio/wave': 'wav',
  'audio/x-wav': 'wav',
  'audio/vnd.wave': 'wav',
  'audio/webm': 'webm',
  'audio/x-ms-wma': 'wma'
}

class QwenProvider extends Provider {
  constructor() {
    super({
      id: 'qwen',
      manifest: {
        label: 'Qwen',
        fields: [
          { key: 'endpoint', type: 'url', label: 'Endpoint', default: DEFAULT_ENDPOINT, env: ['TOAS_QWEN_ENDPOINT', 'DASHSCOPE_ENDPOINT'] },
          { key: 'key', type: 'secret', label: 'API key', required: true, env: ['TOAS_QWEN_API_KEY', 'QWEN_API_KEY', 'DASHSCOPE_API_KEY'] }
        ],
        selectionFields: [{ key: 'model', type: 'string', label: 'Model', required: true }],
        support: { inputs: ['audio'], instructions: false },
        defaults: { audio: { model: 'qwen-audio-3.1-asr-flash' } }
      }
    })
  }

  resolveSelection({ providerValues, values }) {
    const endpoint = providerValues.endpoint?.trim() || DEFAULT_ENDPOINT
    const issues = endpoint.startsWith('https://')
      ? []
      : [{ path: 'providers.qwen.endpoint', code: 'invalid', message: 'Qwen endpoint must use https' }]
    return {
      input: 'audio',
      config: { endpoint, model: values.model?.trim() || '' },
      capabilities: {
        inputs: ['audio'],
        instructions: false,
        context: true,
        contextMaxChars: CONTEXT_MESSAGE_LIMIT * CONTEXT_MESSAGE_COUNT
      },
      issues
    }
  }

  createProcessor(config, secrets, runtime) {
    return new QwenProcessor(this, config, secrets.key, runtime)
  }
}

export const qwenProvider = new QwenProvider()

class QwenProcessor {
  constructor(provider, config, apiKey, runtime) {
    this._provider = provider
    this._config = config
    this._apiKey = apiKey
    this._runtime = runtime
  }

  async process({ input, context, signal }) {
    if (input.kind !== 'audio') {
      throw processingError('configuration', 'Qwen processing requires audio input')
    }

    const messages = []
    const contextText = this._provider.contextText(context)
    if (contextText.trim()) messages.push(...contextMessages(contextText))
    messages.push({
      role: 'user',
      content: [{ type: 'input_audio', input_audio: { data: `data:${input.mimeType};base64,${input.base64}` } }]
    })

    const parameters = { format: AUDIO_FORMATS[String(input.mimeType ?? '').split(';')[0].trim().toLowerCase()] ?? 'wav' }
    const rate = Number(input.sampleRate)
    if (Number.isFinite(rate) && rate > 0) {
      parameters.sample_rate = String(Math.round(rate))
    }

    const response = await this._runtime.transport.send(
      {
        method: 'POST',
        url: this._config.endpoint,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this._apiKey}`,
          'X-DashScope-SSE': 'disable'
        },
        body: encodeJson({ model: this._config.model, input: { messages }, parameters })
      },
      signal
    )

    if (signal?.aborted) throw cancelledError()
    if (response.status < 200 || response.status >= 300) {
      throw classifyQwenError(response.status, response.body)
    }

    const data = decodeJson(response.body)
    const text = recognizedText(data?.output).trim()
    if (!text) throw processingError('no-text', 'No speech was recognized')

    return {
      text,
      model: this._config.model,
      usage: data?.usage
        ? {
            inputTokens: data.usage.input_tokens ?? null,
            outputTokens: data.usage.output_tokens ?? null,
            totalTokens: data.usage.total_tokens ?? null
          }
        : null,
      requestId: data?.request_id ?? null,
      responseId: null
    }
  }
}

function classifyQwenError(status, body) {
  const payload = tryDecodeJson(body)
  const code = payload?.code ?? payload?.error?.code ?? ''
  const message = payload?.message ?? payload?.error?.message ?? (typeof payload?.error === 'string' ? payload.error : '')
  const detail = [code, message].filter(Boolean).join(' ').slice(0, 500)

  if (detail.includes('ASR_RESPONSE_HAVE_NO_WORDS')) return processingError('no-text', 'No speech was recognized')
  if (detail.includes('AllocationQuota.FreeTierOnly')) {
    return processingError('quota', 'Qwen free-tier-only limit reached. Disable Free Quota Only in Model Studio to use paid calls.', status)
  }
  if (/Arrearage|in good standing/i.test(detail)) {
    return processingError('quota', 'Qwen account is not in good standing. Check billing and account balance.', status)
  }
  if (/AllocationQuota|insufficient_quota/i.test(detail)) {
    return processingError('quota', `Qwen quota limit reached: ${detail.slice(0, 200)}`, status)
  }
  return serviceErrorFromHttpStatus(status, 'Qwen', detail)
}

function recognizedText(output) {
  if (!output || typeof output !== 'object') return ''
  const direct = [output.text, output.sentence?.text, output.output?.text, output.output?.sentence?.text]
    .find(value => typeof value === 'string' && value.trim())
  if (direct) return direct

  const sentences = Array.isArray(output.sentences) ? output.sentences
    : Array.isArray(output.output?.sentences) ? output.output.sentences : []
  return sentences.map(s => (typeof s?.text === 'string' ? s.text : '')).join('')
}

// Spread long Context across up to 5 documented 400-char input_text turns.
function contextMessages(text) {
  const chars = Array.from(text)
  const messages = []
  let offset = 0

  while (offset < chars.length && messages.length < CONTEXT_MESSAGE_COUNT) {
    const remaining = chars.length - offset
    let end = remaining <= CONTEXT_MESSAGE_LIMIT
      ? chars.length
      : messages.length === CONTEXT_MESSAGE_COUNT - 1
        ? offset + CONTEXT_MESSAGE_LIMIT
        : preferredBreak(chars, offset, offset + CONTEXT_MESSAGE_LIMIT)

    messages.push({ role: 'user', content: [{ type: 'input_text', text: chars.slice(offset, end).join('') }] })
    offset = end
  }

  return messages
}

function preferredBreak(chars, start, end) {
  const minimum = start + Math.floor((end - start) * 0.75)
  for (let i = end; i > minimum; i--) {
    if (CONTEXT_BREAK_CHARS.test(chars[i - 1])) return i
  }
  return end
}
