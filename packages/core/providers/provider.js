import { processingError } from '../error.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function encodeJson(value) {
  return encoder.encode(JSON.stringify(value))
}

export function decodeJson(bytes) {
  if (!bytes?.length) {
    throw processingError('invalid-response', 'The service returned an empty body')
  }
  try {
    return JSON.parse(decoder.decode(bytes))
  } catch {
    throw processingError('invalid-response', 'The service returned invalid JSON')
  }
}

export function tryDecodeJson(bytes) {
  try {
    return bytes?.length ? JSON.parse(decoder.decode(bytes)) : null
  } catch {
    return null
  }
}

// The Refine system prompt defines only the shared protocol. User Instructions
// own the transformation itself.
const REFINE_SYSTEM_PROMPT = `Apply the user's instructions to the transcript.
Use context only as reference.
Return only the result, without commentary or placeholders.`

// Shared Processor state and Provider base template: manifest-driven
// required-field validation, discovery checks, secret validation before
// Processor creation, and shared Refine prompt composition.
export class Processor {
  constructor(provider, config, apiKey, runtime) {
    this._provider = provider
    this._config = config
    this._apiKey = apiKey
    this._runtime = runtime
  }
}
export class Provider {
  constructor({ id, manifest }) {
    this.id = id
    this.manifest = manifest
  }

  // Returns capabilities even when issues exist so Preferences can inspect
  // an incomplete selection.
  resolve({ providerValues = {}, values = {}, secretPresence = {}, role = 'primary' } = {}) {
    const resolved = this.resolveSelection({ providerValues, values, role })
    const issues = [
      ...this.requiredIssues({ providerValues, values, secretPresence, input: resolved.input ?? null }),
      ...(resolved.issues || [])
    ]
    return issues.length > 0
      ? { config: null, capabilities: resolved.capabilities ?? null, issues }
      : { config: resolved.config, capabilities: resolved.capabilities, issues: [] }
  }

  requiredIssues({ providerValues = {}, values = {}, secretPresence = {}, input = null } = {}) {
    const issues = []
    const label = this.manifest.label

    for (const field of this.manifest.fields || []) {
      if (!field.required) continue
      const present = field.type === 'secret' ? Boolean(secretPresence[field.key]) : hasValue(providerValues[field.key])
      if (!present) {
        issues.push({ path: `providers.${this.id}.${field.key}`, code: 'required', message: `${label} ${requirementName(field.label)} is required` })
      }
    }

    const requiredByKey = new Map()
    for (const field of this.manifest.selectionFields || []) {
      if (!field.required) continue
      const list = requiredByKey.get(field.key) ?? []
      list.push(field)
      requiredByKey.set(field.key, list)
    }

    const supported = this.manifest.support?.inputs || []
    for (const [key, fields] of requiredByKey) {
      if (requiredForInput(fields, input, supported) && !hasValue(values[key])) {
        issues.push({ path: `values.${key}`, code: 'required', message: `${label} ${requirementName(fields[0].label)} is required` })
      }
    }

    return issues
  }

  supports(input, { instructions = false } = {}) {
    const support = this.manifest.support
    return Boolean(support?.inputs?.includes(input) && (!instructions || support.instructions))
  }

  create(config, secrets = {}, runtime) {
    for (const field of this.manifest.fields || []) {
      if (field.type === 'secret' && field.required && !secrets[field.key]) {
        throw processingError('configuration', `${this.manifest.label} ${requirementName(field.label)} is required to create a processor`)
      }
    }
    return this.createProcessor(config, secrets, runtime)
  }

  contextText(context) {
    return typeof context?.text === 'string' ? context.text : ''
  }

  composeRefinePrompt({ transcript, context = { text: '' }, instructions = '' }) {
    const sections = []
    const contextText = this.contextText(context)

    if (instructions?.trim()) sections.push(`<instructions>\n${instructions}\n</instructions>`)
    if (contextText.trim()) sections.push(`<context>\n${contextText}\n</context>`)
    sections.push(`<transcript>\n${transcript}\n</transcript>`)

    return { systemPrompt: REFINE_SYSTEM_PROMPT, userPrompt: sections.join('\n\n') }
  }

  resolveSelection() {
    throw new Error(`${this.id}.resolveSelection() is not implemented`)
  }

  createProcessor() {
    throw new Error(`${this.id}.createProcessor() is not implemented`)
  }
}

function requiredForInput(fields, input, supportedInputs) {
  if (input) {
    return fields.some(field => !field.inputs || field.inputs.includes(input))
  }
  if (fields.some(field => !field.inputs)) {
    return true
  }
  if (supportedInputs.length === 0) {
    return false
  }
  const covered = new Set(fields.flatMap(field => field.inputs || []))
  return supportedInputs.every(supported => covered.has(supported))
}

function requirementName(label) {
  const value = String(label ?? '')
  if (/^[A-Z]{2,}(?:\s|$)/.test(value)) return value
  return value ? `${value[0].toLowerCase()}${value.slice(1)}` : 'value'
}

function hasValue(value) {
  return typeof value === 'string' ? Boolean(value.trim()) : value != null
}
