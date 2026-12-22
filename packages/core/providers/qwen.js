// Qwen Provider: one synchronous DashScope Audio-ASR HTTP protocol.
// Model is a free-text identifier; unsupported protocol families fail upstream.

import { cancelledError, processingError, serviceErrorFromHttpStatus } from '../error.js'
import { Provider } from './provider.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const DEFAULT_ENDPOINT = 'https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation'
// Documented Audio-ASR context capacity: up to five input_text turns of
// 400 characters each, with excess text truncated from the end.
const CONTEXT_MESSAGE_LIMIT = 400
const CONTEXT_MESSAGE_COUNT = 5
const CONTEXT_BREAK_CHARS = /[\s,.;:!?，。；：！？、]/

// Audio recording MIME types mapped to the documented Audio-ASR format values.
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
          {
            key: 'endpoint', type: 'url', label: 'Endpoint', default: DEFAULT_ENDPOINT,
            env: ['TOAS_QWEN_ENDPOINT', 'DASHSCOPE_ENDPOINT']
          },
          {
            key: 'key', type: 'secret', label: 'API key', required: true,
            env: ['TOAS_QWEN_API_KEY', 'QWEN_API_KEY', 'DASHSCOPE_API_KEY']
          }
        ],
        selectionFields: [{ key: 'model', type: 'string', label: 'Model', required: true }],
        support: { inputs: ['audio'], instructions: false },
        defaults: { audio: { model: 'qwen-audio-3.1-asr-flash' } }
      }
    })
  }

  resolveSelection({ providerValues, values }) {
    const endpoint = providerValues.endpoint?.trim() || DEFAULT_ENDPOINT
    const issues = []
    if (!endpoint.startsWith('https://')) {
      issues.push({
        path: 'providers.qwen.endpoint', code: 'invalid',
        message: 'Qwen endpoint must use https'
      })
    }
    return {
      input: 'audio',
      config: { endpoint, model: values.model?.trim() || '' },
      capabilities: { inputs: ['audio'], instructions: false, context: true },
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
    if (contextText.trim()) {
      messages.push(...contextMessages(contextText))
    }
    messages.push({
      role: 'user',
      content: [{ type: 'input_audio', input_audio: { data: `data:${input.mimeType};base64,${input.base64}` } }]
    })

    // Send only protocol-wide options; model-specific features stay at their
    // service defaults so other synchronous Audio-ASR models keep working.
    const parameters = { format: audioFormat(input.mimeType) }
    const sampleRate = normalizeSampleRate(input.sampleRate)
    if (sampleRate) {
      parameters.sample_rate = String(sampleRate)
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
        body: encoder.encode(JSON.stringify({
          model: this._config.model,
          input: { messages },
          parameters
        }))
      },
      signal
    )

    if (signal?.aborted) throw cancelledError()
    if (response.status < 200 || response.status >= 300) {
      const detail = errorDetail(response.body)
      if (detail.includes('ASR_RESPONSE_HAVE_NO_WORDS')) {
        throw processingError('no-text', 'No speech was recognized')
      }
      if (detail.includes('AllocationQuota.FreeTierOnly')) {
        throw processingError('quota', 'Qwen free-tier-only limit reached. Disable Free Quota Only in Model Studio to use paid calls.', response.status)
      }
      if (/Arrearage|in good standing/i.test(detail)) {
        throw processingError('quota', 'Qwen account is not in good standing. Check billing and account balance.', response.status)
      }
      if (/AllocationQuota|insufficient_quota/i.test(detail)) {
        throw processingError('quota', `Qwen quota limit reached: ${detail.slice(0, 200)}`, response.status)
      }
      throw serviceErrorFromHttpStatus(response.status, 'Qwen', detail)
    }

    const data = decodeBody(response.body)
    const text = recognizedText(data?.output)
    if (!text.trim()) {
      throw processingError('no-text', 'No speech was recognized')
    }
    return {
      text: text.trim(),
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

// Prefer the complete output.text, then fall back to sentence shapes used by
// other synchronous Audio-ASR models so model-specific responses stay readable.
function recognizedText(output) {
  if (!output || typeof output !== 'object') {
    return ''
  }

  const direct = [
    output.text,
    output.sentence?.text,
    output.output?.text,
    output.output?.sentence?.text
  ].find(value => typeof value === 'string' && value.trim())
  if (direct) {
    return direct
  }

  const sentences = Array.isArray(output.sentences)
    ? output.sentences
    : Array.isArray(output.output?.sentences) ? output.output.sentences : []
  return sentences
    .map(sentence => (typeof sentence?.text === 'string' ? sentence.text : ''))
    .join('')
}

// Spread a long Context across the documented context turns instead of
// letting the service truncate everything after the first 400 characters.
function contextMessages(text) {
  const chars = Array.from(text)
  const messages = []
  let offset = 0

  while (offset < chars.length && messages.length < CONTEXT_MESSAGE_COUNT) {
    const remaining = chars.length - offset
    let end
    if (remaining <= CONTEXT_MESSAGE_LIMIT) {
      end = chars.length
    } else if (messages.length === CONTEXT_MESSAGE_COUNT - 1) {
      // Keep the full prefix capacity on the final allowed turn.
      end = offset + CONTEXT_MESSAGE_LIMIT
    } else {
      end = preferredBreak(chars, offset, offset + CONTEXT_MESSAGE_LIMIT)
    }

    messages.push({
      role: 'user',
      content: [{ type: 'input_text', text: chars.slice(offset, end).join('') }]
    })
    offset = end
  }

  return messages
}

function preferredBreak(chars, start, end) {
  const minimum = start + Math.floor((end - start) * 0.75)
  for (let index = end; index > minimum; index--) {
    if (CONTEXT_BREAK_CHARS.test(chars[index - 1])) {
      return index
    }
  }
  return end
}

function audioFormat(mimeType) {
  const normalized = String(mimeType ?? '').split(';')[0].trim().toLowerCase()
  return AUDIO_FORMATS[normalized] ?? 'wav'
}

function normalizeSampleRate(value) {
  const rate = typeof value === 'string' ? Number(value) : value
  return Number.isFinite(rate) && rate > 0 ? Math.round(rate) : null
}

function decodeBody(bytes) {
  if (!bytes?.length) throw processingError('invalid-response', 'The service returned an empty body')
  try {
    return JSON.parse(decoder.decode(bytes))
  } catch {
    throw processingError('invalid-response', 'The service returned invalid JSON')
  }
}

function errorDetail(bytes) {
  try {
    const response = JSON.parse(decoder.decode(bytes))
    const code = response?.code ?? response?.error?.code ?? ''
    const message = response?.message ?? response?.error?.message ??
      (typeof response?.error === 'string' ? response.error : '')
    return [code, message].filter(Boolean).join(' ').slice(0, 500)
  } catch {
    return ''
  }
}
