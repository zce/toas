// OpenAI-compatible text Provider for Refine over standard Chat Completions.
// This module must not import GNOME/GI libraries.

import { processingError } from '../error.js'
import { ChatCompletionsProcessor, extractContent, normalizeUsage } from './chat-completions.js'
import { Provider } from './provider.js'

const HTTP_URL_PATTERN = /^https?:\/\/.+/i

class OpenAICompatibleProvider extends Provider {
  constructor() {
    super({
      id: 'openai-compatible',
      manifest: {
        label: 'OpenAI-compatible',
        fields: [
          {
            key: 'baseUrl',
            type: 'url',
            label: 'Base URL',
            required: true,
            env: ['TOAS_REFINE_BASE_URL', 'TOAS_OPENAI_COMPATIBLE_ENDPOINT']
          },
          {
            key: 'key',
            type: 'secret',
            label: 'API key',
            required: true,
            env: ['TOAS_REFINE_API_KEY', 'TOAS_OPENAI_COMPATIBLE_API_KEY']
          }
        ],
        selectionFields: [
          { key: 'model', type: 'string', label: 'Model', required: true },
          {
            key: 'reasoningEffort',
            type: 'string',
            label: 'Reasoning',
            choices: [
              { value: 'default', label: 'Provider default' },
              { value: 'none', label: 'Off' }
            ]
          }
        ],
        support: { inputs: ['text'], instructions: true },
        defaults: { text: { reasoningEffort: 'default' } }
      }
    })
  }

  resolveSelection({ providerValues, values }) {
    const endpoint = providerValues.baseUrl?.trim() || ''
    const model = values.model?.trim() || ''
    const reasoningEffort = values.reasoningEffort === 'none' ? 'none' : 'default'
    const issues = []

    if (endpoint && !HTTP_URL_PATTERN.test(endpoint)) {
      issues.push({
        path: 'providers.openai-compatible.baseUrl',
        code: 'invalid',
        message: 'Base URL must use http or https'
      })
    }

    return {
      input: 'text',
      config: { endpoint, model, reasoningEffort },
      capabilities: { inputs: ['text'], instructions: true, context: true },
      issues
    }
  }

  createProcessor(config, secrets, runtime) {
    return new OpenAICompatibleProcessor(this, config, secrets.key, runtime)
  }
}

export const openaiCompatibleProvider = new OpenAICompatibleProvider()

class OpenAICompatibleProcessor extends ChatCompletionsProcessor {
  async process({ input, context, instructions, signal }) {
    if (input.kind !== 'text') {
      throw processingError('configuration', `${this._label} processing requires text input`)
    }

    const data = await this._send(
      {
        model: this._config.model,
        messages: this._refineMessages({
          transcript: input.text,
          context,
          instructions
        }),
        ...(this._config.reasoningEffort === 'none' ? { reasoning_effort: 'none' } : {}),
        stream: false
      },
      signal
    )

    const text = extractContent(data)
    if (!text.trim()) {
      throw processingError('no-text', `${this._label} text processing returned no text`)
    }

    return {
      text: text.trim(),
      model: data.model || this._config.model,
      usage: normalizeUsage(data.usage),
      requestId: null,
      responseId: data.id ?? null
    }
  }
}
