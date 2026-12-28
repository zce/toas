// Shared Chat Completions protocol support (runtime-agnostic).

import { cancelledError, serviceErrorFromHttpStatus } from '../error.js'
import { decodeJson, encodeJson, Processor, tryDecodeJson } from './provider.js'

export class ChatCompletionsProcessor extends Processor {
  constructor(provider, config, apiKey, runtime) {
    super(provider, config, apiKey, runtime)
    this._label = provider.manifest.label
  }

  _refineMessages({ transcript, context, instructions }) {
    const { systemPrompt, userPrompt } = this._provider.composeRefinePrompt({ transcript, context, instructions })
    return [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  }

  async _send(requestBody, signal) {
    const response = await this._runtime.transport.send(
      {
        method: 'POST',
        url: normalizeChatCompletionsUrl(this._config.endpoint),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this._apiKey}`
        },
        body: encodeJson(requestBody)
      },
      signal
    )

    if (signal?.aborted) throw cancelledError()
    if (response.status < 200 || response.status >= 300) {
      const detail = tryDecodeJson(response.body)?.error?.message ?? ''
      throw serviceErrorFromHttpStatus(response.status, this._label, detail)
    }

    return decodeJson(response.body)
  }
}

export function extractContent(data) {
  const content = data?.choices?.[0]?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(part => (typeof part === 'string' ? part : part?.text)).filter(Boolean).join('')
  }
  return ''
}

export function normalizeUsage(usage) {
  if (!usage) return null
  return {
    inputTokens: usage.prompt_tokens ?? usage.input_tokens ?? null,
    outputTokens: usage.completion_tokens ?? usage.output_tokens ?? null,
    totalTokens: usage.total_tokens ?? null
  }
}

export function normalizeChatCompletionsUrl(endpoint) {
  const base = String(endpoint ?? '').replace(/\/+$/, '')
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
}
