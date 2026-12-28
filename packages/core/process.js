// Runtime-agnostic processing core.
// Runs one primary audio-to-text Step plus an optional Refine text Step.

import { processingError } from './error.js'

export { processingError } from './error.js'

export async function process({ config, audio, context, secrets, runtime, signal, providers, onStage = null }) {
  if (signal?.aborted) throw processingError('cancelled', 'Processing was cancelled')
  if (!config || typeof config !== 'object') throw processingError('configuration', 'Processing configuration is missing')
  if (!config.primary?.provider) throw processingError('configuration', 'A primary provider is required')
  if (config.refine?.enabled && !config.refine.provider) throw processingError('configuration', 'A refine provider is required')
  if (!providers) throw processingError('configuration', 'Provider registry is missing')

  const contextSnapshot = normalizeContext(context)
  const primary = createStep({
    providers,
    selection: config.primary,
    providerValues: config.providers?.[config.primary.provider] || {},
    role: 'primary',
    secrets,
    runtime
  })

  const primaryTrace = createTrace({
    role: 'primary',
    provider: primary.providerId,
    model: primary.config?.model ?? null,
    context: contextSnapshot,
    capabilities: primary.capabilities
  })

  const primaryText = await executeStep({
    step: primary,
    trace: primaryTrace,
    input: audio,
    context: contextSnapshot,
    instructions: null,
    runtime,
    signal
  })

  if (!config.refine?.enabled) {
    return { text: primaryText, trace: [primaryTrace], warning: null }
  }

  if (signal?.aborted) throw processingError('cancelled', 'Processing was cancelled')
  onStage?.('refine')

  const startedAt = runtime.clock.now()
  let refineTrace = createTrace({
    role: 'refine',
    provider: config.refine.provider,
    model: config.refine.values?.model ?? null
  })

  try {
    const refine = createStep({
      providers,
      selection: { provider: config.refine.provider, values: config.refine.values },
      providerValues: config.providers?.[config.refine.provider] || {},
      role: 'refine',
      secrets,
      runtime
    })
    refineTrace = createTrace({
      role: 'refine',
      provider: refine.providerId,
      model: refine.config?.model ?? null,
      context: contextSnapshot,
      capabilities: refine.capabilities
    })

    const refinedText = await executeStep({
      step: refine,
      trace: refineTrace,
      input: { kind: 'text', text: primaryText },
      context: contextSnapshot,
      instructions: config.refine.instructions || '',
      runtime,
      signal,
      startedAt
    })
    return { text: refinedText, trace: [primaryTrace, refineTrace], warning: null }
  } catch (error) {
    if (signal?.aborted) throw processingError('cancelled', 'Processing was cancelled')

    const failed = error.trace?.[0] ?? failTrace(refineTrace, error, runtime.clock.now() - startedAt)
    if (config.refine.onError === 'abort') {
      error.trace = [primaryTrace, failed]
      throw error
    }
    return {
      text: primaryText,
      trace: [primaryTrace, failed],
      warning: { type: 'refine-failed', provider: config.refine.provider, message: safeMessage(error) }
    }
  }
}

async function executeStep({ step, trace, input, context, instructions, runtime, signal, startedAt = runtime.clock.now() }) {
  if (signal?.aborted) throw processingError('cancelled', 'Processing was cancelled')
  try {
    const result = await step.processor.process({
      input,
      context: filterContext(context, step.capabilities),
      instructions,
      signal
    })
    trace.elapsedMs = runtime.clock.now() - startedAt
    trace.usage = result?.usage ?? null
    trace.requestId = result?.requestId ?? null
    trace.responseId = result?.responseId ?? null

    const text = result?.text?.trim()
    if (!text) {
      throw processingError('no-text', step.role === 'primary' ? 'No speech was recognized' : 'No text returned from refine processing')
    }
    trace.text = text
    return text
  } catch (error) {
    if (signal?.aborted) throw processingError('cancelled', 'Processing was cancelled')
    error.trace = [failTrace(trace, error, runtime.clock.now() - startedAt)]
    throw error
  }
}

function createStep({ providers, selection, providerValues, role, secrets, runtime }) {
  const resolved = resolveSelection({ providers, selection, providerValues, role, secrets })
  const timeoutMs = runtime.timeoutMsByRole?.[role]
  const stepRuntime = timeoutMs == null
    ? runtime
    : { ...runtime, transport: { send: (req, sig) => runtime.transport.send(req, sig, timeoutMs) } }
  return { ...resolved, processor: createProcessor({ resolved, secrets, runtime: stepRuntime }) }
}

// Pure Provider resolution path: Settings uses inspectProcessingSteps() to show
// live issues/capabilities; executable callers use resolveSelection().
export function inspectSelection({ providers, selection, providerValues = {}, role, secrets = {} }) {
  const providerId = selection?.provider
  const provider = providers.get(providerId)
  if (!provider) {
    return {
      provider: null,
      providerId,
      role,
      config: null,
      capabilities: null,
      issues: [{ message: `Unknown provider: ${String(providerId)}` }]
    }
  }

  const effectiveProviderValues = {}
  const secretPresence = {}
  for (const field of provider.manifest.fields || []) {
    if (field.type === 'secret') {
      secretPresence[field.key] = Boolean(secrets[secretKey(providerId, field.key)])
    } else if (providerValues[field.key] != null) {
      effectiveProviderValues[field.key] = providerValues[field.key]
    } else if (field.default !== undefined) {
      effectiveProviderValues[field.key] = field.default
    }
  }

  const resolution = provider.resolve({
    providerValues: effectiveProviderValues,
    values: selection.values || {},
    secretPresence,
    role
  })
  const issues = [...(resolution.issues || [])]

  const inputs = resolution.capabilities?.inputs || []
  const suitable = role === 'primary' ? inputs.includes('audio') : role === 'refine' && inputs.includes('text') && resolution.capabilities?.instructions
  if (resolution.capabilities && !suitable) {
    issues.push({ message: `Provider ${providerId} selection cannot perform ${role === 'primary' ? 'primary audio processing' : 'refine'}` })
  }

  return { provider, providerId, role, config: resolution.config, capabilities: resolution.capabilities, issues }
}

export function inspectProcessingSteps(coreConfig, providers, secrets = {}) {
  const primary = inspectSelection({
    providers,
    selection: coreConfig.primary,
    providerValues: coreConfig.providers?.[coreConfig.primary?.provider] || {},
    role: 'primary',
    secrets
  })
  const refine = inspectSelection({
    providers,
    selection: { provider: coreConfig.refine?.provider, values: coreConfig.refine?.values },
    providerValues: coreConfig.providers?.[coreConfig.refine?.provider] || {},
    role: 'refine',
    secrets
  })
  return { primary, refine }
}

export function resolveSelection(args) {
  const { issues, ...resolved } = inspectSelection(args)
  if (issues.length > 0) {
    const first = issues[0]
    throw processingError('configuration', typeof first === 'string' ? first : first.message)
  }
  return resolved
}

export function createProcessor({ resolved, secrets = {}, runtime }) {
  const collected = {}
  for (const field of resolved.provider.manifest.fields || []) {
    if (field.type !== 'secret') continue
    const value = secrets[secretKey(resolved.providerId, field.key)]
    if (value) collected[field.key] = value
  }
  return resolved.provider.create(resolved.config, collected, runtime)
}

// Runs one configured step once for a Connection test. Silent audio legitimately
// produces no speech for primary; refine must return text.
export async function runConnectionStep({
  role,
  config,
  providers,
  secrets,
  runtime,
  audioInput,
  signal = null
}) {
  if (role !== 'primary' && role !== 'refine') {
    throw processingError('configuration', `Unknown connection test role: ${String(role)}`)
  }
  if (role === 'refine' && !config.refine.enabled) {
    throw processingError('configuration', 'Enable Refine first.')
  }
  const selection = role === 'primary'
    ? config.primary
    : { provider: config.refine.provider, values: config.refine.values }
  const resolved = resolveSelection({
    providers,
    selection,
    providerValues: config.providers?.[selection.provider] || {},
    role,
    secrets
  })
  const processor = createProcessor({ resolved, secrets, runtime })
  const input = role === 'primary' ? audioInput : { kind: 'text', text: 'Reply with OK.' }
  try {
    await processor.process({
      input,
      context: { text: '' },
      instructions: role === 'refine' ? config.refine.instructions || '' : null,
      signal
    })
  } catch (error) {
    if (role === 'primary' && error?.category === 'no-text') return
    throw error
  }
}

export function secretKey(providerId, fieldKey) {
  return `providers/${providerId}/${fieldKey}`
}

export function filterContext(context, capabilities) {
  return capabilities?.context ? context : { text: '' }
}

export function normalizeContext(context) {
  const value = context?.text
  if (value == null) return { text: '' }
  if (typeof value !== 'string') throw processingError('configuration', 'Context text must be a string')
  return { text: value.trim() }
}

function createTrace({ role, provider, model, context = null, capabilities = null }) {
  return {
    role,
    provider,
    model,
    input: role === 'refine' ? 'text' : 'audio',
    status: 'ok',
    elapsedMs: 0,
    context: capabilities?.context && context?.text ? ['text'] : [],
    usage: null,
    requestId: null,
    responseId: null,
    text: null
  }
}

function failTrace(trace, error, elapsedMs) {
  return {
    ...trace,
    status: 'error',
    elapsedMs,
    error: safeMessage(error),
    errorCategory: error?.category ?? null
  }
}

function safeMessage(error) {
  const message = error?.message ?? String(error)
  return message.length > 300 ? `${message.slice(0, 300)}…` : message
}
