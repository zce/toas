// MiMo Provider: audio transcription over the Chat Completions protocol.
// This module must not import GNOME/GI libraries.

import { processingError } from '../error.js'
import { ChatCompletionsProcessor, extractContent, normalizeUsage } from './chat-completions.js'
import { Provider } from './provider.js'

const DEFAULT_ENDPOINT = 'https://api.xiaomimimo.com/v1'
const AUDIO_CAPABILITIES = { inputs: ['audio'], instructions: false, context: false }

class MimoProvider extends Provider {
  constructor() {
    super({
      id: 'mimo',
      manifest: {
        label: 'MiMo',
        fields: [
          {
            key: 'endpoint',
            type: 'url',
            label: 'Endpoint',
            required: true,
            default: DEFAULT_ENDPOINT,
            env: ['TOAS_MIMO_ENDPOINT', 'MIMO_ENDPOINT']
          },
          {
            key: 'key',
            type: 'secret',
            label: 'API key',
            required: true,
            env: ['TOAS_MIMO_API_KEY', 'MIMO_API_KEY']
          }
        ],
        selectionFields: [
          { key: 'model', type: 'string', label: 'Model', required: true },
          { key: 'language', type: 'string', label: 'Language' }
        ],
        support: { inputs: ['audio'], instructions: false },
        defaults: {
          audio: { model: 'mimo-v2.5-asr', language: 'auto' }
        }
      }
    })
  }

  resolveSelection({ providerValues, values }) {
    const endpoint = providerValues.endpoint?.trim() || ''
    const issues = []
    if (endpoint && !endpoint.startsWith('https://')) {
      issues.push({
        path: 'providers.mimo.endpoint',
        code: 'invalid',
        message: 'MiMo endpoint must use https'
      })
    }

    return {
      input: 'audio',
      config: {
        endpoint,
        model: values.model?.trim() || '',
        language: values.language?.trim() || 'auto'
      },
      capabilities: AUDIO_CAPABILITIES,
      issues
    }
  }

  createProcessor(config, secrets, runtime) {
    return new MimoProcessor(this, config, secrets.key, runtime)
  }
}

export const mimoProvider = new MimoProvider()

class MimoProcessor extends ChatCompletionsProcessor {
  async process({ input, signal }) {
    if (input.kind !== 'audio') {
      throw processingError('configuration', 'MiMo processing requires audio input')
    }

    const requestBody = {
      model: this._config.model,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'input_audio',
              input_audio: { data: `data:${input.mimeType};base64,${input.base64}` }
            }
          ]
        }
      ],
      asr_options: { language: this._config.language ?? 'auto' },
      stream: false
    }

    const data = await this._send(requestBody, signal)
    const text = extractContent(data)
    if (!text.trim()) {
      throw processingError('no-text', 'No speech was recognized')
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
