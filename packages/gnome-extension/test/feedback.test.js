// Failure presentation contract: cancellation is silent, known categories
// return safe copy without leaking raw provider detail, unknown falls back safely.

import { presentFailure } from '../host/feedback.js'
import { expectEqual, expectTruthy, run, test } from './harness.js'

test('cancellation produces no failure presentation', () => {
  expectEqual(presentFailure({ category: 'cancelled', message: 'aborted' }), null)
})

test('every known category returns safe summary and guidance without leaking raw detail', () => {
  const categories = [
    'no-text', 'configuration', 'authentication', 'not-found',
    'network', 'timeout', 'rate-limited', 'quota', 'service', 'invalid-response', 'recording'
  ]
  for (const category of categories) {
    const res = presentFailure({ category, message: 'SECRET_RAW_PAYLOAD_401' })
    expectTruthy(res?.summary && res?.guidance, category)
    expectEqual(res.summary.includes('SECRET_RAW_PAYLOAD_401'), false)
    expectEqual(res.guidance.includes('SECRET_RAW_PAYLOAD_401'), false)
  }
})

test('stage fallback and unknown failures remain safe without raw detail', () => {
  expectEqual(presentFailure({ stage: 'recording', message: 'pw-record crash' }).summary, 'Recording failed')
  expectEqual(presentFailure({ stage: 'configuration', message: 'missing key' }).summary, 'Provider settings need attention')

  const unknown = presentFailure({ stage: 'processing', message: 'INTERNAL_STACK_TRACE' })
  expectTruthy(unknown.summary && unknown.guidance)
  expectEqual(unknown.summary.includes('INTERNAL_STACK_TRACE'), false)
  expectEqual(unknown.guidance.includes('INTERNAL_STACK_TRACE'), false)
})

await run()
