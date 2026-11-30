#!/usr/bin/env node
// Offline tests for the query deadline. Run: node --test deadline.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { QueryTimeoutError, withDeadline } from './deadline.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A request that never completes on its own, only when cancelled. */
function hangingRequest() {
  const request = { cancelled: 0 }
  request.done = new Promise((_resolve, reject) => {
    request.cancel = () => {
      request.cancelled++
      reject(new Error('Canceled.'))
    }
  })
  return request
}

test('work finishing before the deadline returns its result', async () => {
  const result = await withDeadline(1000, async () => 'rows')
  assert.equal(result, 'rows')
})

test('errors raised by the work are passed through untouched', async () => {
  await assert.rejects(
    withDeadline(1000, async () => {
      throw new Error('Invalid object name')
    }),
    /Invalid object name/,
  )
})

test('an overrunning request is cancelled and reported as a timeout', async () => {
  const request = hangingRequest()
  const started = Date.now()
  await assert.rejects(
    withDeadline(50, (deadline) => deadline.track(request).done, 'Narrow it.'),
    (err) => {
      assert.ok(err instanceof QueryTimeoutError)
      assert.equal(err.message, 'Query timed out after 0.1 s and was cancelled. Narrow it.')
      return true
    },
  )
  assert.equal(request.cancelled, 1)
  assert.ok(Date.now() - started < 500, 'caller must not wait for the request')
})

test('the caller is released even if the request ignores the cancellation', async () => {
  const stuck = { cancel() {}, done: new Promise(() => {}) }
  await assert.rejects(
    withDeadline(30, (deadline) => deadline.track(stuck).done),
    QueryTimeoutError,
  )
})

test('a request issued after expiry is cancelled as soon as it is tracked', async () => {
  const request = hangingRequest()
  let sawExpired
  let cleanedUp = false
  await assert.rejects(
    withDeadline(30, async (deadline) => {
      try {
        await sleep(80) // e.g. waiting for a pooled connection
        sawExpired = deadline.expired
        assert.throws(() => deadline.assertActive(), QueryTimeoutError)
        await deadline.track(request).done
      } finally {
        cleanedUp = true
      }
    }),
    QueryTimeoutError,
  )
  await sleep(120)
  assert.equal(sawExpired, true)
  assert.equal(request.cancelled, 1)
  assert.equal(cleanedUp, true, 'background cleanup must still run')
})

test('no cancellation is sent once the work has completed', async () => {
  const request = { cancelled: 0, cancel() { this.cancelled++ } }
  await withDeadline(30, async (deadline) => {
    deadline.track(request)
    return 'done'
  })
  await sleep(80)
  assert.equal(request.cancelled, 0)
})
