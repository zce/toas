// Doubao Provider: BigASR recording-file Flash over the Speech API.
// Model selection maps to X-Api-Resource-Id; request.model_name stays 'bigmodel'.

import { cancelledError, processingError, serviceErrorFromHttpStatus } from '../error.js'
import { decodeJson, encodeJson, Provider, tryDecodeJson } from './provider.js'

const FLASH_ENDPOINT = 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash'

class DoubaoProvider extends Provider {
  constructor() {
    super({
      id: 'doubao',
      manifest: {
        label: 'Doubao',
        fields: [
          { key: 'endpoint', type: 'url', label: 'Endpoint', required: true, default: FLASH_ENDPOINT, env: ['TOAS_DOUBAO_ENDPOINT', 'DOUBAO_ASR_ENDPOINT'] },
          { key: 'key', type: 'secret', label: 'API key', required: true, env: ['TOAS_DOUBAO_API_KEY', 'DOUBAO_ASR_API_KEY'] }
        ],
        selectionFields: [{ key: 'model', type: 'string', label: 'Model', required: true }],
        support: { inputs: ['audio'], instructions: false },
        defaults: { audio: { model: 'volc.bigasr.auc_turbo' } }
      }
    })
  }

  resolveSelection({ providerValues, values }) {
    const endpoint = providerValues.endpoint?.trim()
    const issues = endpoint && !endpoint.startsWith('https://')
      ? [{ path: 'providers.doubao.endpoint', code: 'invalid', message: 'Doubao endpoint must use https' }]
      : []
    const model = values.model?.trim() || ''
    return {
      input: 'audio',
      config: { endpoint, model, resourceId: model },
      capabilities: { inputs: ['audio'], instructions: false, context: true },
      issues
    }
  }

  createProcessor(config, secrets, runtime) {
    return new DoubaoProcessor(this, config, secrets.key, runtime)
  }
}

export const doubaoProvider = new DoubaoProvider()

class DoubaoProcessor {
  constructor(provider, config, apiKey, runtime) {
    this._provider = provider
    this._config = config
    this._apiKey = apiKey
    this._runtime = runtime
  }

  async process({ input, context, signal }) {
    if (input.kind !== 'audio') {
      throw processingError('configuration', 'Doubao processing requires audio input')
    }

    const request = {
      model_name: 'bigmodel',
      enable_itn: true,
      enable_punc: true,
      enable_ddc: false,
      enable_speaker_info: false
    }
    const contextText = this._provider.contextText(context)
    if (contextText.trim()) {
      request.corpus = {
        context: JSON.stringify({ context_type: 'dialog_ctx', context_data: [{ text: contextText }] })
      }
    }

    const clientRequestId = createRequestId()
    const response = await this._runtime.transport.send(
      {
        method: 'POST',
        url: this._config.endpoint,
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': this._apiKey,
          'X-Api-Resource-Id': this._config.resourceId,
          'X-Api-Request-Id': clientRequestId,
          'X-Api-Sequence': '-1'
        },
        body: encodeJson({ user: { uid: 'toas' }, audio: { data: input.base64 }, request })
      },
      signal
    )

    if (signal?.aborted) throw cancelledError()

    const logId = responseHeader(response.headers, 'x-tt-logid')
    if (response.status < 200 || response.status >= 300) {
      const error = serviceErrorFromHttpStatus(response.status, 'Doubao', tryDecodeJson(response.body)?.error?.message ?? '')
      const safeLogId = safeHeader(logId)
      if (safeLogId) error.message = `${error.message} [logid ${safeLogId}]`
      throw error
    }

    const statusCode = responseHeader(response.headers, 'x-api-status-code')
    if (!statusCode) throw processingError('invalid-response', 'Doubao response is missing X-Api-Status-Code')
    if (statusCode === '20000003') throw processingError('no-text', 'No speech was recognized')
    if (statusCode !== '20000000') {
      const message = safeHeader(responseHeader(response.headers, 'x-api-message'))
      const logSuffix = logId ? ` [logid ${safeHeader(logId)}]` : ''
      throw processingError('service', `Doubao service error (${safeHeader(statusCode)})${message ? `: ${message}` : ''}${logSuffix}`)
    }

    const text = decodeJson(response.body)?.result?.text
    if (typeof text !== 'string' || !text.trim()) {
      throw processingError('no-text', 'No speech was recognized')
    }

    return { text: text.trim(), model: this._config.model, usage: null, requestId: logId || clientRequestId, responseId: null }
  }
}

function responseHeader(headers, name) {
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() === target) return String(value)
  }
  return ''
}

function safeHeader(value) {
  return String(value ?? '').replace(/[\p{Cc}]/gu, ' ').trim().slice(0, 120)
}

function createRequestId() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, char => {
    const r = Math.floor(Math.random() * 16)
    return (char === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}
